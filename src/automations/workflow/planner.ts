import type { AiProvider } from "../../providers/ai-provider.js";
import { textFeatures } from "../shared/names.js";
import { validateWorkflowReferences } from "./context.js";
import type { ActionCatalog } from "./registry.js";
import { validateWorkflowSecurity, workflowStepSchema } from "./schema.js";
import type {
  ActionDefinition,
  IntegrationId,
  ReferenceIssue,
  WorkflowCapabilities,
  WorkflowCondition,
  WorkflowStep,
} from "./types.js";

export interface UnsupportedStepInfo {
  index: number;
  text: string;
  reason: string;
}

export interface PlanResult {
  steps: WorkflowStep[];
  warnings: string[];
  unsupportedSteps: UnsupportedStepInfo[];
  referenceIssues: ReferenceIssue[];
  missingCapabilities: IntegrationId[];
  usedAi: boolean;
}

export interface PlanOptions {
  parameters?: Record<string, unknown>;
  signal?: AbortSignal;
}

function slugify(text: string, fallback: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^[0-9]+/, "")
    .slice(0, 32);
  return slug || fallback;
}

function uniqueStepId(base: string, used: Set<string>): string {
  let candidate = base;
  let counter = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${counter++}`;
  }
  used.add(candidate);
  return candidate;
}

const BUILTIN_IDS = new Set([
  "browser.open", "browser.navigate", "browser.click", "browser.fill", "browser.download", "browser.extract",
  "email.read", "email.search", "email.filter", "email.attachments",
  "files.save", "files.read", "files.rename", "files.organize",
  "whatsapp.resolve_contact", "whatsapp.send", "telegram.send", "telegram.send_file", "message.send",
  "calendar.read", "calendar.search", "calendar.create",
  "reminders.create", "reminders.search", "reminders.complete",
  "ai.analyze", "ai.filter", "ai.select", "ai.extract", "ai.classify", "ai.compose",
  "control.condition", "control.wait", "control.ask_owner", "control.compare",
]);

function matchCustomCatalogAction(line: string, catalog: ActionCatalog): ActionDefinition | null {
  const lower = line.toLowerCase();
  const customActions = catalog.list().filter((def) => !BUILTIN_IDS.has(def.id));
  if (customActions.length === 0) return null;

  // 1. Direct action ID or label mention
  for (const def of customActions) {
    if (lower.includes(def.id.toLowerCase()) || lower.includes(def.label.toLowerCase())) {
      return def;
    }
  }

  // 2. Lexical overlap against custom action id + label + description
  const lineFeatures = textFeatures(line);
  if (lineFeatures.size === 0) return null;
  let best: { def: ActionDefinition; score: number } | null = null;
  for (const def of customActions) {
    const defText = `${def.id.replace(/[._-]+/g, " ")} ${def.label} ${def.description}`;
    const feats = textFeatures(defText);
    if (feats.size === 0) continue;
    let overlap = 0;
    for (const g of lineFeatures) {
      if (feats.has(g)) overlap++;
    }
    const score = overlap / Math.sqrt(lineFeatures.size * feats.size);
    if (score >= 0.35 && (!best || score > best.score)) {
      best = { def, score };
    }
  }
  return best?.def ?? null;
}

function buildCustomStep(
  def: ActionDefinition,
  line: string,
  index: number,
  lastOutput: string | null,
  usedIds: Set<string>,
): WorkflowStep {
  const id = uniqueStepId(slugify(def.id.replace(".", "_"), `step_${index + 1}`), usedIds);
  const step: WorkflowStep = {
    id,
    action: def.id,
    title: line.slice(0, 140),
    output: slugify(`${id}_out`, `out_${index + 1}`),
  };
  for (const field of def.inputFields) {
    if (field.name === "instruction") {
      step.instruction = line;
    } else if (field.name === "input" && lastOutput) {
      step.input = `{{${lastOutput}}}`;
    } else if (field.required && field.defaultValue !== undefined) {
      step[field.name] = field.defaultValue;
    } else if (field.required && field.example !== undefined) {
      step[field.name] = field.example;
    } else if (field.required && field.type === "string") {
      step[field.name] = lastOutput ? `{{${lastOutput}}}` : line;
    }
  }
  return step;
}

function extractLeadingCondition(
  line: string,
  lastOutput: string | null,
): { body: string; when?: WorkflowCondition } {
  const m = /^(?:only\s+)?if\s+([^,:]+)[,:]\s*(.+)$/i.exec(line.trim());
  if (!m) return { body: line.trim() };
  const condText = m[1]!.trim().toLowerCase();
  const rest = m[2]!.trim();

  if (/\bchanged\b/.test(condText) && lastOutput) {
    return { body: rest, when: `{{${lastOutput}.changed}} == true` };
  }
  if (/\b(any|found|exist|non[- ]?empty|there\s+(?:are|is))\b/.test(condText) && lastOutput) {
    return { body: rest, when: `{{${lastOutput}}} not_empty` };
  }
  if (/\b(none|empty|no\s+)\b/.test(condText) && lastOutput) {
    return { body: rest, when: `{{${lastOutput}}} empty` };
  }
  return { body: rest };
}

function parseSingleLineDeterministic(
  rawLine: string,
  index: number,
  lastOutput: string | null,
  parameters: Record<string, unknown>,
  catalog: ActionCatalog,
  usedIds: Set<string>,
): { step?: WorkflowStep; unsupported?: UnsupportedStepInfo } {
  const trimmed = rawLine.trim();
  const { body, when } = extractLeadingCondition(trimmed, lastOutput);
  const lower = body.toLowerCase();

  // Reject blatantly unsupported/unsafe requests (shell/code execution)
  if (/\b(bash|shell\s+script|run\s+command|execute\s+script|rm\s+-rf|sudo)\b/i.test(body)) {
    return {
      unsupported: {
        index,
        text: trimmed,
        reason: "Arbitrary shell commands and scripts are forbidden for security.",
      },
    };
  }

  // Check dynamically registered custom catalog actions first
  const customDef = matchCustomCatalogAction(body, catalog);
  if (customDef) {
    const step = buildCustomStep(customDef, body, index, lastOutput, usedIds);
    if (when) step.when = when;
    return { step };
  }

  const attachWhen = (step: WorkflowStep): WorkflowStep => {
    if (when) step.when = when;
    return step;
  };

  // 1. Messaging (Telegram & WhatsApp) — checked before generic words like "summary" or "report"
  if (/\btelegram\b/i.test(body)) {
    if (/\b(file|pdf|document|attachment)\b/i.test(body)) {
      return {
        step: attachWhen({
          id: uniqueStepId("send_telegram_file", usedIds),
          action: "telegram.send_file",
          title: body.slice(0, 140),
          recipient: "owner",
          fileRef: lastOutput ? `{{${lastOutput}.fileRef}}` : "document.pdf",
        }),
      };
    }
    return {
      step: attachWhen({
        id: uniqueStepId("notify_telegram", usedIds),
        action: "message.send",
        title: body.slice(0, 140),
        channel: "telegram",
        recipient: "owner",
        text: lastOutput ? `{{${lastOutput}}}` : body,
      }),
    };
  }

  if (/\bwhatsapp\b/i.test(body)) {
    if (/\b(resolve|find|lookup)\b.*\bcontact\b/i.test(body)) {
      const who = /(?:for|contact)\s+["']?([^"'.]+)["']?/i.exec(body)?.[1]?.trim() || "contact";
      return {
        step: attachWhen({
          id: uniqueStepId("resolve_whatsapp_contact", usedIds),
          action: "whatsapp.resolve_contact",
          title: body.slice(0, 140),
          query: who,
          output: "contact",
        }),
      };
    }
    const toMatch = /\bto\s+([A-Z][\w\s-]{1,40})/.exec(body);
    return {
      step: attachWhen({
        id: uniqueStepId("send_whatsapp", usedIds),
        action: "whatsapp.send",
        title: body.slice(0, 140),
        recipient: toMatch?.[1]?.trim() || (parameters.recipient ? "{{parameters.recipient}}" : "contact"),
        text: lastOutput ? `{{${lastOutput}}}` : body,
        requireApproval: true,
      }),
    };
  }

  if (/\b(notify\s+me|send\s+me)\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("notify_owner", usedIds),
        action: "message.send",
        title: body.slice(0, 140),
        channel: "telegram",
        recipient: "owner",
        text: lastOutput ? `{{${lastOutput}}}` : body,
      }),
    };
  }

  // 2. Email actions
  if (/\b(email|emails|inbox|mailbox|mail)\b/i.test(body)) {
    if (/\b(attachment|attachments|pdf)\b/i.test(body) && /\b(extract|download|get|read|find|save)\b/i.test(body)) {
      return {
        step: attachWhen({
          id: uniqueStepId("email_attachments", usedIds),
          action: "email.attachments",
          title: body.slice(0, 140),
          ...(lastOutput ? { email: `{{${lastOutput}}}` } : {}),
          ...(parameters.mailbox ? { account: "{{parameters.mailbox}}" } : {}),
          output: "attachments",
        }),
      };
    }
    if (/\b(unanswered|replied|filter|identify|need(?:s)?\s+(?:a\s+)?reply|important|urgent)\b/i.test(body) && lastOutput) {
      return {
        step: attachWhen({
          id: uniqueStepId("filter_emails", usedIds),
          action: "ai.filter",
          title: body.slice(0, 140),
          input: `{{${lastOutput}}}`,
          instruction: body,
          output: /\bunanswered\b/i.test(body) ? "unanswered" : "filtered_emails",
        }),
      };
    }
    if (/\bsearch\b/i.test(body)) {
      const qMatch = /(?:about|for|matching|containing)\s+["']?([^"'.]+)["']?/i.exec(body);
      return {
        step: attachWhen({
          id: uniqueStepId("search_emails", usedIds),
          action: "email.search",
          title: body.slice(0, 140),
          query: qMatch?.[1]?.trim() || body,
          ...(parameters.mailbox ? { account: "{{parameters.mailbox}}" } : {}),
          output: "emails",
        }),
      };
    }
    if (/\b(read|check|fetch|get|list|collect)\b/i.test(body)) {
      const daysMatch = /\b(\d{1,3})\s+days?\b/i.exec(body);
      return {
        step: attachWhen({
          id: uniqueStepId("read_emails", usedIds),
          action: "email.read",
          title: body.slice(0, 140),
          ...(parameters.mailbox ? { account: "{{parameters.mailbox}}" } : {}),
          ...(daysMatch ? { days: Number(daysMatch[1]) } : {}),
          instruction: body,
          output: "emails",
        }),
      };
    }
  }

  // 3. AI compose / summarize / analyze / extract / classify / select
  if (/\b(summariz|summary|report|draft|compose|write\s+(?:a\s+)?(?:concise|short|weekly|daily|brief)?)\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("compose_report", usedIds),
        action: "ai.compose",
        title: body.slice(0, 140),
        ...(lastOutput ? { input: `{{${lastOutput}}}` } : {}),
        instruction: body,
        output: "report",
      }),
    };
  }
  if (/\b(identify|filter)\b/i.test(body) && lastOutput) {
    return {
      step: attachWhen({
        id: uniqueStepId("filter_items", usedIds),
        action: "ai.filter",
        title: body.slice(0, 140),
        input: `{{${lastOutput}}}`,
        instruction: body,
        output: "filtered",
      }),
    };
  }
  if (/\bextract\b/i.test(body) && !/\bpage\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("extract_data", usedIds),
        action: "ai.extract",
        title: body.slice(0, 140),
        input: lastOutput ? `{{${lastOutput}}}` : body,
        instruction: body,
        output: "extracted",
      }),
    };
  }
  if (/\b(analyz|analyse|inspect|review)\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("analyze_data", usedIds),
        action: "ai.analyze",
        title: body.slice(0, 140),
        ...(lastOutput ? { input: `{{${lastOutput}}}` } : {}),
        instruction: body,
        output: "analysis",
      }),
    };
  }
  if (/\b(select|pick|choose)\b/i.test(body) && lastOutput) {
    return {
      step: attachWhen({
        id: uniqueStepId("select_item", usedIds),
        action: "ai.select",
        title: body.slice(0, 140),
        input: `{{${lastOutput}}}`,
        instruction: body,
        output: "selected",
      }),
    };
  }

  // 4. Files
  if (/\b(save|archive|store)\b.*\b(file|pdf|document|report|attachment)\b/i.test(body)) {
    const folderMatch = /\b(?:to|in|into)\s+(?:folder\s+)?["']?([a-zA-Z0-9._/-]+)["']?/i.exec(body);
    return {
      step: attachWhen({
        id: uniqueStepId("save_file", usedIds),
        action: "files.save",
        title: body.slice(0, 140),
        folder: folderMatch?.[1]?.replace(/^\/+/, "") || "archive",
        filename: "output.txt",
        ...(lastOutput ? { content: `{{${lastOutput}}}` } : {}),
        output: "saved_file",
      }),
    };
  }
  if (/\brename\b.*\bfile\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("rename_file", usedIds),
        action: "files.rename",
        title: body.slice(0, 140),
        fileRef: lastOutput ? `{{${lastOutput}.fileRef}}` : "file.txt",
        newName: "renamed.txt",
        output: "renamed_file",
      }),
    };
  }
  if (/\borganize\b.*\bfiles?\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("organize_files", usedIds),
        action: "files.organize",
        title: body.slice(0, 140),
        targetFolder: "organized",
        output: "organized_files",
      }),
    };
  }

  // 5. Reminders
  if (/\breminder|todo|task\b/i.test(body)) {
    if (/\b(complete|done|finish|mark)\b/i.test(body)) {
      return {
        step: attachWhen({
          id: uniqueStepId("complete_reminder", usedIds),
          action: "reminders.complete",
          title: body.slice(0, 140),
          query: body,
          output: "completed_reminder",
        }),
      };
    }
    if (/\b(search|list|find|check)\b/i.test(body)) {
      return {
        step: attachWhen({
          id: uniqueStepId("search_reminders", usedIds),
          action: "reminders.search",
          title: body.slice(0, 140),
          output: "reminders",
        }),
      };
    }
    return {
      step: attachWhen({
        id: uniqueStepId("create_reminder", usedIds),
        action: "reminders.create",
        title: body.slice(0, 140),
        ...(lastOutput ? { notes: `{{${lastOutput}}}` } : {}),
        output: "reminder",
      }),
    };
  }

  // 6. Calendar
  if (/\bcalendar|event|schedule|meeting\b/i.test(body)) {
    if (/\b(create|add|book)\b/i.test(body)) {
      return {
        step: attachWhen({
          id: uniqueStepId("create_event", usedIds),
          action: "calendar.create",
          title: body.slice(0, 140),
          start: new Date(Date.now() + 24 * 3600_000).toISOString(),
          output: "event",
        }),
      };
    }
    if (/\bsearch\b/i.test(body)) {
      return {
        step: attachWhen({
          id: uniqueStepId("search_calendar", usedIds),
          action: "calendar.search",
          title: body.slice(0, 140),
          query: body,
          output: "events",
        }),
      };
    }
    return {
      step: attachWhen({
        id: uniqueStepId("read_calendar", usedIds),
        action: "calendar.read",
        title: body.slice(0, 140),
        days: 7,
        output: "events",
      }),
    };
  }

  // 7. Browser
  if (/\b(portal|site|website|browser)\b/i.test(body) && /\bopen|login|sign\s*in\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("open_site", usedIds),
        action: "browser.open",
        title: body.slice(0, 140),
        siteId: parameters.siteId ? "{{parameters.siteId}}" : "site_id",
        account: parameters.account ? "{{parameters.account}}" : "account",
        output: "session",
      }),
    };
  }
  if (/\bnavigate\b/i.test(body)) {
    const routeMatch = /\bto\s+["']?([a-zA-Z0-9_-]+)["']?/i.exec(body);
    return {
      step: attachWhen({
        id: uniqueStepId("navigate_page", usedIds),
        action: "browser.navigate",
        title: body.slice(0, 140),
        route: routeMatch?.[1] || "home",
      }),
    };
  }
  if (/\bdownload\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("download_doc", usedIds),
        action: "browser.download",
        title: body.slice(0, 140),
        output: "document",
      }),
    };
  }

  // 8. Control flow
  if (/\b(compare|diff|previous\s+run|changed\s+since)\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("compare_previous", usedIds),
        action: "control.compare",
        title: body.slice(0, 140),
        input: lastOutput ? `{{${lastOutput}}}` : null,
        output: "comparison",
      }),
    };
  }
  if (/\b(ask\s+(?:me|owner)|confirm\s+with\s+me)\b/i.test(body)) {
    return {
      step: attachWhen({
        id: uniqueStepId("ask_owner", usedIds),
        action: "control.ask_owner",
        title: body.slice(0, 140),
        question: body,
        output: "owner_answer",
      }),
    };
  }
  if (/\bwait\s+(\d+)\s*(s|sec|seconds|ms)\b/i.test(lower)) {
    const wm = /\bwait\s+(\d+)\s*(s|sec|seconds|ms)\b/i.exec(lower)!;
    const val = Number(wm[1]);
    return {
      step: attachWhen({
        id: uniqueStepId("wait", usedIds),
        action: "control.wait",
        title: body.slice(0, 140),
        ...(wm[2] === "ms" ? { durationMs: val } : { seconds: val }),
      }),
    };
  }

  return {
    unsupported: {
      index,
      text: trimmed,
      reason: "No registered catalog action matches this instruction.",
    },
  };
}

function collectMissingCapabilities(
  steps: WorkflowStep[],
  catalog: ActionCatalog,
  capabilities?: WorkflowCapabilities,
): IntegrationId[] {
  if (!capabilities) return [];
  const missing = new Set<IntegrationId>();
  for (let i = 0; i < steps.length; i++) {
    const res = catalog.validateStep(steps[i]!, capabilities, i);
    for (const m of res.missingIntegrations) missing.add(m);
  }
  return [...missing];
}

/**
 * Converts a plain-language checklist into structured `WorkflowStep[]` referencing ONLY
 * actions registered in `catalog`. Uses `aiProvider.completeStructured` when supplied and
 * includes a clean deterministic parser fallback so it works reliably offline as well.
 */
export async function planFromPlainLanguage(
  plainSteps: string[],
  catalog: ActionCatalog,
  capabilities?: WorkflowCapabilities,
  aiProvider?: AiProvider,
  options: PlanOptions = {},
): Promise<PlanResult> {
  const parameters = options.parameters ?? {};
  const warnings: string[] = [];

  if (aiProvider) {
    try {
      const catalogMeta = catalog.describeForAssistant(capabilities);
      const response = await aiProvider.completeStructured<{
        steps: WorkflowStep[];
        unsupportedSteps?: Array<{ index: number; reason: string }>;
        warnings?: string[];
      }>({
        systemPrompt: [
          "You convert a user's plain-language automation checklist into structured Toro workflow steps.",
          "You MUST ONLY use actions listed in the provided Action Catalog.",
          "Never invent unregistered actions, credentials, shell commands, or raw URLs.",
          "Wire step outputs to downstream steps with {{output_name}}.",
        ].join("\n"),
        userPrompt: JSON.stringify(
          {
            plainLanguageSteps: plainSteps,
            parameters,
            actionCatalog: catalogMeta,
          },
          null,
          2,
        ),
        schemaName: "workflow_plan_from_plain_language",
        untrusted: true,
        signal: options.signal,
        jsonSchema: {
          type: "object",
          properties: {
            steps: { type: "array", items: { type: "object" } },
            unsupportedSteps: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  index: { type: "integer" },
                  reason: { type: "string" },
                },
                required: ["index", "reason"],
              },
            },
            warnings: { type: "array", items: { type: "string" } },
          },
          required: ["steps"],
          additionalProperties: false,
        },
      });

      const validSteps: WorkflowStep[] = [];
      const unsupportedSteps: UnsupportedStepInfo[] = (response.unsupportedSteps ?? []).map((u) => ({
        index: u.index,
        text: plainSteps[u.index] ?? "",
        reason: u.reason,
      }));

      for (let i = 0; i < (response.steps ?? []).length; i++) {
        const candidate = response.steps[i];
        const parsed = workflowStepSchema.safeParse(candidate);
        if (!parsed.success) {
          unsupportedSteps.push({
            index: i,
            text: plainSteps[i] ?? JSON.stringify(candidate),
            reason: `Planned step schema invalid: ${parsed.error.issues[0]?.message ?? "invalid"}`,
          });
          continue;
        }
        if (!catalog.has(parsed.data.action)) {
          unsupportedSteps.push({
            index: i,
            text: plainSteps[i] ?? parsed.data.title ?? parsed.data.id,
            reason: `Action "${parsed.data.action}" is not registered in the catalog.`,
          });
          continue;
        }
        const sec = validateWorkflowSecurity(parsed.data);
        if (!sec.valid) {
          unsupportedSteps.push({
            index: i,
            text: plainSteps[i] ?? parsed.data.id,
            reason: sec.issues[0]?.message ?? "Failed security validation.",
          });
          continue;
        }
        validSteps.push(parsed.data);
      }

      const referenceIssues = validateWorkflowReferences(validSteps, parameters);
      const missingCapabilities = collectMissingCapabilities(validSteps, catalog, capabilities);
      return {
        steps: validSteps,
        warnings: [...warnings, ...(response.warnings ?? [])],
        unsupportedSteps,
        referenceIssues,
        missingCapabilities,
        usedAi: true,
      };
    } catch (err) {
      warnings.push(
        `AI planner failed (${err instanceof Error ? err.message : "unknown error"}); fell back to deterministic planner.`,
      );
    }
  }

  // Deterministic fallback planner
  const steps: WorkflowStep[] = [];
  const unsupportedSteps: UnsupportedStepInfo[] = [];
  const usedIds = new Set<string>();
  const usedOutputs = new Set<string>();
  let lastOutput: string | null = null;

  for (let i = 0; i < plainSteps.length; i++) {
    const line = plainSteps[i]!;
    const res = parseSingleLineDeterministic(line, i, lastOutput, parameters, catalog, usedIds);
    if (res.unsupported) {
      unsupportedSteps.push(res.unsupported);
    } else if (res.step) {
      if (!catalog.has(res.step.action)) {
        unsupportedSteps.push({
          index: i,
          text: line,
          reason: `Action "${res.step.action}" is not registered in the catalog.`,
        });
      } else {
        if (res.step.output) {
          res.step.output = uniqueStepId(res.step.output, usedOutputs);
          lastOutput = res.step.output;
        }
        steps.push(res.step);
      }
    }
  }

  const referenceIssues = validateWorkflowReferences(steps, parameters);
  const missingCapabilities = collectMissingCapabilities(steps, catalog, capabilities);
  return {
    steps,
    warnings,
    unsupportedSteps,
    referenceIssues,
    missingCapabilities,
    usedAi: false,
  };
}
