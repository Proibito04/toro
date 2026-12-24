import { occurrences } from "../calendar.js";
import type { Automation } from "../contracts.js";
import { containsTemplate, extractTemplateExpressions, parsePathExpression, resolveTemplates, type ParsedExpression } from "./context.js";
import type { WorkflowEngine } from "./engine.js";
import { evaluateApprovalRequirement, targetsTelegramOwner } from "./policy.js";
import { toAutomationDefinition, validateWorkflowSecurity, workflowDefinitionSchema } from "./schema.js";
import {
  extractStepActionArgs,
  type IntegrationId,
  type ValidationIssue,
  type ValidationResult,
  type WorkflowCapabilities,
  type WorkflowDefinition,
  type WorkflowSimulationReviewSummary,
  type WorkflowSimulationStepResult,
  type WorkflowTemplateContext,
} from "./types.js";

export type StudioOptions = { warning?: (config: Automation) => string | undefined };

export function invalid(issues: ValidationIssue[], securityIssues: ValidationIssue[] = []): ValidationResult {
  return { valid: false, issues, securityIssues, referenceIssues: [], missingCapabilities: [] };
}

function unique<T>(collection: T[], item: T) {
  if (!collection.includes(item)) collection.push(item);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function someReference(value: unknown, matches: (expression: ParsedExpression) => boolean): boolean {
  if (typeof value === "string") {
    return extractTemplateExpressions(value).some((text) => {
      const path = parsePathExpression(text);
      return path === null || matches(path);
    });
  }
  return value !== null && typeof value === "object" && Object.values(value).some((child) => someReference(child, matches));
}

/** A simulated send still depends on live data if its message comes from an AI step. */
export function markLiveDependencies(definition: WorkflowDefinition, steps: WorkflowSimulationStepResult[]) {
  const live = new Set(["trigger", "previous", "run"]);
  for (const step of steps) {
    const source = definition.checklist.find((item) => item.id === step.stepId);
    if (!source) continue;
    step.dependsOnLiveData ||= someReference(source, ({ root, segments }) =>
      root === "steps" ? !segments[1] || live.has(String(segments[1])) : live.has(root));
    if (step.dependsOnLiveData) {
      live.add(source.id);
      if (source.output) live.add(source.output);
    }
  }
}

/** Check the whole plan, including branches that sample data might skip. Only static
 * settings and registered contact lookups may select an integration or destination. */
export function assessWorkflow(
  engine: WorkflowEngine,
  input: Record<string, unknown>,
  capabilities: WorkflowCapabilities,
  options: StudioOptions,
  draft?: { id: string; automationId: string | null; baseRevision: number | null },
) {
  let next: string[] = [];
  const review: WorkflowSimulationReviewSummary = {
    accounts: [], sites: [], dataAccessed: [], expectedFiles: [], recipients: [],
    aiDecisions: [], approvalSteps: [], missingCapabilities: [],
  };
  const security = validateWorkflowSecurity(input);
  if (!security.valid) return { validation: invalid(security.issues, security.issues), next, review };

  // The engine also accepts internal store envelopes. The editor accepts only the public format.
  const parsed = workflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    const validation = invalid(parsed.error.issues.map((issue) => ({
      code: "schema_invalid", severity: "error", path: issue.path.join("."),
      message: `${issue.path.join(".") || "workflow"}: ${issue.message}`,
    })));
    return { validation, next, review };
  }

  const def = parsed.data;
  if (draft) def.mode = "live";
  const validation = engine.validate(def, capabilities);
  review.missingCapabilities = validation.missingCapabilities;
  const stored = toAutomationDefinition(def);
  const storageCheck = validateWorkflowSecurity(stored);
  if (!storageCheck.valid) {
    validation.issues.push(...storageCheck.issues);
    validation.securityIssues.push(...storageCheck.issues);
  }
  try {
    next = occurrences(def.trigger, new Date());
  } catch {
    validation.issues.push({
      code: "invalid_schedule", severity: "error", path: "trigger",
      message: "Use a recurring five-field cron expression and a valid time zone.",
    });
  }
  if (def.trigger.kind === "mail") {
    const account = def.trigger.account;
    review.accounts.push(account);
    review.dataAccessed.push("email");
    if (capabilities.emailAccounts.some((item) => item.slug === account && !item.listening)) {
      validation.issues.push({
        code: "mail_not_listening", severity: "error", path: "trigger.account",
        message: "Enable listening on the selected mailbox before activation.",
      });
    }
  }

  if (options.warning?.({
    ...stored, id: draft?.automationId ?? draft?.id ?? "draft", revision: (draft?.baseRevision ?? 0) + 1,
    enabled: false, retired: false, nextAt: next[0] ?? null,
  })) {
    validation.issues.push({
      code: "activation_blocked", severity: "error",
      message: "This workflow cannot be activated. Check the trigger and configured integrations.",
    });
  }

  for (const rule of def.policy.requireApproval) {
    if (!["*", "all", "send_to_others", "external_write", "browser_submit"].includes(rule) &&
      !engine.catalog.has(rule) && !(rule.endsWith(".*") && engine.catalog.list().some((a) => a.id.startsWith(rule.slice(0, -1))))) {
      validation.issues.push({
        code: "invalid_approval_rule", severity: "error", path: "policy.requireApproval",
        message: `Unknown approval rule "${rule}". Choose a registered action or approval category.`,
      });
    }
  }

  const context: WorkflowTemplateContext = {
    parameters: def.parameters, trigger: { ...def.trigger }, previous: {}, outputs: {}, steps: {},
  };
  def.checklist.forEach((step, stepIndex) => {
    const action = engine.catalog.get(step.action);
    if (!action) return;
    const args = extractStepActionArgs(step, action);
    // Keep condition expressions intact, just as the engine does at execution time.
    const { resolved, missingRefs } = resolveTemplates(args, context);
    if (step.action === "control.condition") resolved.condition = args.condition;
    const problem = (code: string, message: string, field?: string) => {
      validation.issues.push({
        code, message, severity: "error", stepId: step.id, stepIndex,
        path: `checklist[${stepIndex}]${field ? "." + field : ""}`,
      });
    };
    const missing = (id: IntegrationId, message: string) => {
      if (!validation.issues.some((issue) => issue.stepIndex === stepIndex && issue.code === "missing_capability")) {
        problem("missing_capability", message);
      }
      unique(validation.missingCapabilities, id);
    };
    const setting = (field: string, allowContact = false) => {
      const dynamic = someReference(args[field], ({ root, segments }) => {
        if (root === "parameters") return false;
        if (!allowContact) return true;
        const [source, key, ...nested] = root === "steps" ? segments.slice(1) : segments;
        if ((key !== "jid" && key !== "name") || nested.length) return true;
        // A step ID and an output may share a name. Reject ambiguous sources since
        // skipping a conditional producer could change which value the engine resolves.
        const producers = def.checklist.slice(0, stepIndex).filter((item) =>
          item.id === source || (root !== "steps" && item.output === source));
        return producers.length !== 1 || producers[0].action !== "whatsapp.resolve_contact";
      });
      if (dynamic || resolveTemplates(args[field], context).missingRefs.length) {
        problem("dynamic_target", `Choose a fixed ${field} or a workflow parameter. Live data cannot set this field.`, field);
      }
      return asString(resolved[field]);
    };
    if (action.aiAssisted || step.action === "browser.extract") {
      // Instructions, model overrides and prompt guidance must all come from the plan.
      for (const field of ["instruction", "model", "tone", "language", "categories", "fields"]) setting(field);
    }
    if (containsTemplate(args)) {
      const result = action.inputSchema.safeParse(resolved);
      if (!result.success) {
        for (const issue of result.error.issues) {
          // A live input may not be available until a run. Still validate unrelated
          // inputs such as a channel or destination if a condition skips this action.
          const field = issue.path[0];
          if (missingRefs.length && (field === undefined || resolveTemplates(args[field], context).missingRefs.length)) continue;
          problem("invalid_step_input", issue.message, issue.path.join("."));
        }
      }
    }
    for (const id of action.resolveRequiredIntegrations?.(resolved) ?? []) {
      if (!capabilities.integrations[id]?.available) missing(id, `Connect the ${id} integration before activation.`);
    }
    for (const permission of action.permissions) {
      if (permission.startsWith("read_")) unique(review.dataAccessed, permission.slice(5));
      if (permission === "use_browser") unique(review.dataAccessed, "browser");
    }
    if (action.category === "email" && step.action !== "email.filter") {
      setting("mailbox");
      const account = setting("account").toLowerCase() || (def.trigger.kind === "mail" ? def.trigger.account : "");
      if (account) {
        unique(review.accounts, account);
        if (!capabilities.emailAccounts.some((item) => item.slug === account)) {
          problem("unknown_email_account", "Choose an enabled email account.", "account");
        }
      } else {
        if (resolved.sync) problem("missing_email_account", "Select an account to sync.", "account");
        for (const item of capabilities.emailAccounts) unique(review.accounts, item.slug);
      }
    }
    if (action.category === "calendar") setting("calendar");
    if (action.category === "browser") {
      if (!engine.services.browserFactory || !engine.services.sites) missing("browser", "Browser sessions are unavailable.");
      // The engine validates the approved account, browser scope and named routes.
      if (step.action === "browser.open") {
        const siteId = setting("siteId");
        const account = setting("account");
        if (siteId) unique(review.sites, siteId);
        if (account) unique(review.accounts, account);
      }
      if (step.action === "browser.extract" && args.instruction && !capabilities.aiAvailable) {
        missing("ai", "Configure AI to extract data using instructions.");
      }
    }
    if (args.saveToFolder) {
      if (!capabilities.integrations.files.available) missing("files", "Configure private file storage.");
      const directory = asString(resolved.saveToFolder) || asString(args.saveToFolder);
      if (directory && step.action === "email.attachments") unique(review.expectedFiles, directory);
    }
    if (step.action === "whatsapp.resolve_contact") {
      const name = setting("query");
      // Represent the reviewed name, never a sample JID or a recipient taken from message content.
      const contact = { jid: name, name };
      context.steps[step.id] = contact;
      if (step.output) context.outputs[step.output] = contact;
    }
    const approval = evaluateApprovalRequirement(step, action, resolved, def.policy);
    if (approval.required) {
      review.approvalSteps.push(step.id);
      if (!engine.approvals) problem("approvals_unavailable", "Owner approval is required but the approval service is unavailable.");
    }
    if (action.aiAssisted || (step.action === "browser.extract" && args.instruction)) {
      review.aiDecisions.push({ stepId: step.id, action: action.id, instruction: asString(resolved.instruction) || undefined });
    }
    if (["message.send", "telegram.send", "telegram.send_file", "whatsapp.send"].includes(step.action)) {
      const channel = step.action === "message.send" ? setting("channel") : action.category;
      const direct = setting(channel === "telegram" ? "chatId" : "jid", channel === "whatsapp");
      const named = setting("recipient", channel === "whatsapp");
      const recipient = direct || named || (channel === "telegram" ? "owner" : "");
      const file = step.action === "telegram.send_file" || args.attachment !== undefined;
      if (file) {
        const attachment = resolved.attachment;
        const ref = attachment && typeof attachment === "object" ? attachment as Record<string, unknown> : resolved;
        const label = asString(attachment) || asString(ref.fileRef) ||
          [asString(ref.folder), asString(ref.filename)].filter(Boolean).join("/") || asString(args.attachment) || asString(args.fileRef);
        if (label) unique(review.expectedFiles, label);
        const inline = ref.contentBase64 && !ref.fileRef;
        if (!inline && !capabilities.integrations.files.available) missing("files", "Configure private file storage.");
      }
      const target = review.recipients.find((row) => row.channel === channel && row.recipient === recipient);
      if (target) target.requiresApproval ||= approval.required;
      else review.recipients.push({ channel, recipient, requiresApproval: approval.required });
      if (channel === "telegram") {
        if (file && !engine.services.telegram?.sendFile) missing("telegram", "Telegram file delivery is unavailable.");
        const telegram = engine.services.telegram;
        if (!targetsTelegramOwner(resolved) &&
            (telegram?.canSendExternal?.() === false || (!file && !telegram?.sendMessage))) {
          missing("telegram", "Telegram delivery to another chat is unavailable.");
        }
      } else if (channel === "whatsapp" && file) {
        const wa = engine.services.whatsapp;
        if (!wa || !("sendDocument" in wa) || !wa.sendDocument) missing("whatsapp", "WhatsApp document delivery is unavailable.");
      }
    }
  });
  validation.valid = validation.issues.every((issue) => issue.severity !== "error");
  return { validation, next, review };
}

/** A site may become unavailable after a simulation. Probe only the registered sites in this plan. */
export async function checkSites(engine: WorkflowEngine, assessment: ReturnType<typeof assessWorkflow>) {
  const { validation, review } = assessment;
  if (!validation.valid || !engine.services.sites) return;
  for (const id of review.sites) {
    const state = await engine.services.sites.checkAvailability(id, AbortSignal.timeout(10_000));
    if (!state.available) {
      validation.valid = false;
      validation.issues.push({
        code: "site_unavailable", severity: "error", message: `The registered site "${id}" is unavailable.`,
      });
    }
  }
}
