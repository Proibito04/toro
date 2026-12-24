import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { newId, nowIso } from "../../utils/ids.js";
import type { Automation } from "../contracts.js";
import { AutomationNotFoundError, type AutomationStore } from "../store.js";
import { buildWorkflowCapabilities } from "./capabilities.js";
import { WorkflowEngine } from "./engine.js";
import { extractWorkflowPayload, plainLanguageChecklistSchema, toAutomationDefinition, validateWorkflowSecurity } from "./schema.js";
import { importChecklist, proposeWorkflow, type Turn } from "./studio-assistant.js";
import { assessWorkflow, checkSites, invalid, markLiveDependencies, type StudioOptions } from "./studio-validation.js";
import type { ValidationResult, WorkflowDefinition, WorkflowSimulationResult } from "./types.js";

export type { Turn };

export interface Draft {
  id: string;
  revision: number;
  automationId: string | null;
  baseRevision: number | null;
  definition: Record<string, unknown>;
  conversation: Turn[];
  updatedAt: string;
}

export type WorkflowReview = {
  simulation: WorkflowSimulationResult;
  revision: number;
  next: string[];
  previous: WorkflowDefinition | null;
} & (
  | { reviewId: string; definition: WorkflowDefinition }
  | { reviewId: null; definition: WorkflowDefinition | Record<string, unknown> }
);

export class WorkflowStudioError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "WorkflowStudioError";
  }
}

const changed = () => new WorkflowStudioError(409, "The draft, active workflow or review changed. Reload and simulate again.");
const badInput = () => new WorkflowStudioError(400, "Invalid workflow request. Check the fields and draft revision.");
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const revision = z.number().int().positive().safe();
const revised = z.object({ revision }).strict();
// Preserve every raw key, including unsafe keys, until the security check has seen it.
const object = z.custom<Record<string, unknown>>((value) =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype);
const definitionBody = z.object({ definition: object }).strict();
const conversation = z.array(z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(8000),
}).strict()).max(200);
const saveBody = definitionBody.extend({
  id: id.optional(), revision: revision.optional(), automationId: id.nullable().optional(), conversation: conversation.optional(),
}).refine((body) => (body.id === undefined) === (body.revision === undefined));
const assistBody = definitionBody.extend({
  conversation: conversation.default([]), message: z.string().trim().min(1).max(8000),
});
const simulateBody = revised.extend({ sampleData: object.optional() });
const publishBody = revised.extend({ reviewId: id });

function read<S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body);
  if (!result.success) throw badInput();
  return result.data;
}

function safeDefinition(definition: Record<string, unknown>) {
  if (!validateWorkflowSecurity(definition).valid) {
    throw new WorkflowStudioError(400, "Unsafe or oversized workflow. Remove credentials, commands and unsafe paths.");
  }
}

const draftsSql = `
  CREATE TABLE IF NOT EXISTS automation_workflow_drafts (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    automation_id TEXT,
    base_revision INTEGER,
    definition_json TEXT NOT NULL,
    conversation_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    review_id TEXT,
    review_digest TEXT,
    CHECK ((automation_id IS NULL) = (base_revision IS NULL)),
    FOREIGN KEY (automation_id, base_revision) REFERENCES automation_revisions(automation_id, revision)
  )`;

const selectDraft = `
  SELECT id, revision, automation_id AS automationId, base_revision AS baseRevision,
    definition_json AS definitionJson, conversation_json AS conversationJson, updated_at AS updatedAt
  FROM automation_workflow_drafts`;

type DraftRow = Omit<Draft, "definition" | "conversation"> & { definitionJson: string; conversationJson: string };
function unpack({ definitionJson, conversationJson, ...draft }: DraftRow): Draft {
  return { ...draft, definition: JSON.parse(definitionJson), conversation: JSON.parse(conversationJson) };
}

function fingerprint(engine: WorkflowEngine, assessment: ReturnType<typeof assessWorkflow>, base: Automation | null) {
  // Include what the owner saw, even when a schema default, enabled state or schedule moves
  // without changing the saved draft revision. Do not retain simulated personal data.
  const sites = assessment.review.sites.map((siteId) => {
    const site = engine.services.sites?.get(siteId);
    return [siteId, site?.origin, site?.routes];
  });
  const mailboxes = assessment.review.dataAccessed.includes("email")
    ? engine.services.email?.listAccounts().filter((account) => assessment.review.accounts.includes(account.slug))
      .map(({ slug, id, emailAddress }) => [slug, id, emailAddress])
    : [];
  const permissions = assessment.validation.definition?.checklist.map((step) => engine.catalog.get(step.action)?.permissions);
  return createHash("sha256").update(JSON.stringify([
    assessment.validation.definition, assessment.next, assessment.review, base?.id, base?.revision, base?.enabled,
    sites, mailboxes, permissions,
  ])).digest("hex");
}

export class WorkflowStudio {
  constructor(
    private readonly database: ToroDatabase,
    private readonly store: AutomationStore,
    private readonly engine: WorkflowEngine,
    private readonly options: StudioOptions = {},
  ) {
    database.sqlite.exec(draftsSql);
  }

  catalog() {
    const capabilities = buildWorkflowCapabilities(this.engine.services);
    const actions = this.engine.catalog.describeForEditor(capabilities);
    const { telegram, whatsapp } = this.engine.services;
    capabilities.integrations.telegram.details = {
      external: Boolean(telegram?.sendMessage && telegram.canSendExternal?.() !== false),
      files: Boolean(telegram?.sendFile),
    };
    capabilities.integrations.whatsapp.details = {
      documents: Boolean(whatsapp && "sendDocument" in whatsapp && whatsapp.sendDocument),
    };
    const sendFile = actions.find((action) => action.id === "telegram.send_file");
    if (sendFile && !telegram?.sendFile && !sendFile.missingIntegrations.includes("telegram")) {
      sendFile.available = false;
      sendFile.missingIntegrations.push("telegram");
    }
    return { actions, capabilities };
  }

  list(): Draft[] {
    const rows = this.database.sqlite.prepare(`${selectDraft} ORDER BY updated_at DESC, rowid DESC`).all() as DraftRow[];
    return rows.map(unpack);
  }

  /** Resuming a published revision can happen long after the previous capability checks. */
  resumeWarning(config: Automation): string | undefined {
    if (config.retired || config.enabled || config.handler !== "workflow") return;
    const definition = extractWorkflowPayload(config);
    const capabilities = buildWorkflowCapabilities(this.engine.services);
    const { validation } = assessWorkflow(this.engine, { ...definition }, capabilities, {});
    if (!validation.valid) return "Check the workflow steps and connected integrations before enabling this revision.";
  }

  get(draftId: string): Draft {
    const row = this.database.sqlite.prepare(`${selectDraft} WHERE id = ?`).get(read(id, draftId)) as DraftRow | undefined;
    if (!row) throw new WorkflowStudioError(404, "Workflow draft not found.");
    return unpack(row);
  }

  private workflow(automationId: string): Automation {
    let config: Automation;
    try {
      config = this.store.get(read(id, automationId));
    } catch (error) {
      if (!(error instanceof AutomationNotFoundError)) throw error;
      throw new WorkflowStudioError(404, "Workflow not found.");
    }
    if (config.handler !== "workflow") throw new WorkflowStudioError(404, "Workflow not found.");
    return config;
  }

  private base(draft: Draft): Automation | null {
    if (!draft.automationId) return null;
    const config = this.workflow(draft.automationId);
    if (config.retired || config.revision !== draft.baseRevision) throw changed();
    return config;
  }

  save(body: unknown): Draft {
    const input = read(saveBody, body);
    safeDefinition(input.definition);
    const db = this.database.sqlite;
    return db.transaction(() => {
      const draftId = input.id ?? newId("draft");
      const json = JSON.stringify(input.definition);
      if (input.id) {
        const previous = this.get(input.id);
        if (previous.revision !== input.revision ||
            (input.automationId !== undefined && previous.automationId !== input.automationId)) throw changed();
        const result = db.prepare(`UPDATE automation_workflow_drafts
          SET revision = revision + 1, definition_json = ?, conversation_json = ?, updated_at = ?,
              review_id = NULL, review_digest = NULL
          WHERE id = ? AND revision = ?`)
          .run(json, JSON.stringify(input.conversation ?? previous.conversation), nowIso(), draftId, previous.revision);
        if (!result.changes) throw changed();
      } else {
        const base = input.automationId ? this.workflow(input.automationId) : null;
        if (base?.retired) throw new WorkflowStudioError(409, "A retired workflow cannot be edited.");
        db.prepare(`INSERT INTO automation_workflow_drafts
          (id, revision, automation_id, base_revision, definition_json, conversation_json, updated_at)
          VALUES (?, 1, ?, ?, ?, ?, ?)`)
          .run(draftId, base?.id ?? null, base?.revision ?? null, json, JSON.stringify(input.conversation ?? []), nowIso());
      }
      return this.get(draftId);
    }).immediate();
  }

  discard(draftId: string, body: unknown) {
    const input = read(revised, body);
    const result = this.database.sqlite.prepare("DELETE FROM automation_workflow_drafts WHERE id = ? AND revision = ?")
      .run(read(id, draftId), input.revision);
    if (!result.changes) throw changed();
    return { ok: true as const };
  }

  versions(automationId: string): Array<{ revision: number; definition: WorkflowDefinition }> {
    this.workflow(automationId);
    const rows = this.database.sqlite.prepare(`
      SELECT revision, name, handler_version AS version, mode, trigger_json AS triggerJson, parameters_json AS parametersJson
      FROM automation_revisions WHERE automation_id = ? AND handler = 'workflow' ORDER BY revision DESC`)
      .all(automationId) as Array<{
        revision: number; name: string; version: number; mode: string; triggerJson: string; parametersJson: string;
      }>;
    return rows.map(({ revision, triggerJson, parametersJson, ...meta }) => ({
      revision,
      definition: extractWorkflowPayload({ ...meta, handler: "workflow", trigger: JSON.parse(triggerJson), parameters: JSON.parse(parametersJson) }),
    }));
  }

  async assist(body: unknown) {
    const input = read(assistBody, body);
    safeDefinition(input.definition);
    input.definition = structuredClone(input.definition);
    const provider = this.engine.services.aiProvider;
    if (!provider) throw new WorkflowStudioError(409, "Configure an AI provider to use the workflow assistant.");
    const { capabilities } = this.catalog();
    const current = assessWorkflow(this.engine, input.definition, capabilities, this.options);
    let proposal;
    try {
      proposal = await proposeWorkflow(this.engine, provider, capabilities, input, current.validation.issues);
    } catch {
      throw new WorkflowStudioError(400, "The assistant could not produce a safe edit. Try a more specific change.");
    }
    safeDefinition(proposal.definition);
    const { validation } = assessWorkflow(this.engine, proposal.definition, buildWorkflowCapabilities(this.engine.services), this.options);
    return { ...proposal, validation };
  }

  async validate(body: unknown): Promise<ValidationResult> {
    const { definition } = read(definitionBody, body);
    const capabilities = buildWorkflowCapabilities(this.engine.services);
    const raw = Array.isArray(definition.checklist) ? definition.checklist : undefined;
    if (!raw?.length || !raw.every((line) => typeof line === "string")) {
      return assessWorkflow(this.engine, definition, capabilities, this.options).validation;
    }

    const security = validateWorkflowSecurity(definition);
    if (!security.valid) return invalid(security.issues, security.issues);
    const plain = plainLanguageChecklistSchema.safeParse(raw);
    const parameters = object.safeParse(definition.parameters ?? {});
    if (!plain.success || !parameters.success) {
      return invalid([{ code: "invalid_import", severity: "error", message: "Check checklist instructions and workflow parameters." }]);
    }
    const plan = await importChecklist(this.engine, capabilities, plain.data, parameters.data);
    if (plan.unsupportedSteps.length) {
      // Do not hand back a partial definition that could silently omit an unsupported instruction.
      return invalid(plan.unsupportedSteps.map(({ index }) => ({
        code: "unsupported_instruction", severity: "error", stepIndex: index, path: `checklist[${index}]`,
        message: `Instruction ${index + 1} could not be mapped to a supported action. Rephrase it or choose a catalog action.`,
      })));
    }
    const imported = { name: "Imported workflow", trigger: { kind: "manual" }, ...definition, checklist: plan.steps };
    const { validation } = assessWorkflow(this.engine, imported, capabilities, this.options);
    if (!plan.usedAi && this.engine.services.aiProvider) {
      validation.issues.push({ code: "local_import", severity: "warning", message: "The AI planner was unavailable. Check the locally interpreted steps." });
    }
    return validation;
  }

  async simulate(draftId: string, body: unknown): Promise<WorkflowReview> {
    const { revision, sampleData } = read(simulateBody, body);
    if (sampleData) safeDefinition(sampleData);
    const db = this.database.sqlite;
    const nonce = randomBytes(16).toString("base64url");
    // Reserve this review before awaiting anything. A second device may save, discard,
    // re-simulate or publish while a slow action is producing its preview.
    const { draft, base } = db.transaction(() => {
      const draft = this.get(draftId);
      if (draft.revision !== revision) throw changed();
      const base = this.base(draft);
      db.prepare("UPDATE automation_workflow_drafts SET review_id = ?, review_digest = NULL WHERE id = ?")
        .run(nonce, draftId);
      return { draft, base };
    }).immediate();

    const capabilities = buildWorkflowCapabilities(this.engine.services);
    const assessment = assessWorkflow(this.engine, draft.definition, capabilities, this.options, draft);
    await checkSites(this.engine, assessment);
    const { validation, review, next } = assessment;
    const digest = fingerprint(this.engine, assessment, base);
    let simulation: WorkflowSimulationResult = { valid: false, validation, steps: [], review };
    if (validation.valid && validation.definition) {
      // Simulators have no email, contact, browser, AI or outbound service handles. A
      // registered site's descriptor is enough to show the owner where a browser step goes.
      const simulator = new WorkflowEngine({
        catalog: this.engine.catalog, recovery: this.engine.recovery, services: { sites: this.engine.services.sites },
      });
      const result = await simulator.simulate(validation.definition, {
        capabilities, sampleData,
        sampleTrigger: { ...object.safeParse(sampleData?.trigger).data, ...validation.definition.trigger },
        samplePrevious: object.safeParse(sampleData?.previous).data,
      });
      markLiveDependencies(validation.definition, result.steps);
      for (const step of result.steps) {
        if (step.status === "error" && "error" in step.preview) {
          // A simulator exception may quote a private path or integration response.
          const error = "This step could not be simulated. Check its inputs and sample data.";
          step.preview = { error };
          step.issues = [error];
        }
      }
      simulation = {
        ...result, validation,
        review: {
          ...review,
          accounts: [...new Set([...review.accounts, ...result.review.accounts])],
          sites: [...new Set([...review.sites, ...result.review.sites])],
          expectedFiles: [...new Set([...review.expectedFiles, ...result.review.expectedFiles])],
          dataAccessed: [...new Set([...review.dataAccessed, ...result.review.dataAccessed])],
          recipients: [...review.recipients, ...result.review.recipients.filter((item) =>
            !review.recipients.some((row) => row.channel === item.channel))],
        },
      };
    }

    const reviewId = simulation.valid ? nonce : null;
    db.transaction(() => {
      const current = this.base(draft);
      if (base?.enabled !== current?.enabled) throw changed();
      const result = db.prepare(`UPDATE automation_workflow_drafts SET review_id = ?, review_digest = ?
        WHERE id = ? AND revision = ? AND review_id = ?`)
        .run(reviewId, reviewId ? digest : null, draftId, revision, nonce);
      if (!result.changes) throw changed();
    }).immediate();
    const response = { simulation, revision, next, previous: base ? extractWorkflowPayload(base) : null };
    return reviewId && validation.definition
      ? { ...response, reviewId, definition: validation.definition }
      : { ...response, reviewId: null, definition: validation.definition ?? draft.definition };
  }

  async publish(draftId: string, body: unknown): Promise<Automation> {
    const { revision, reviewId } = read(publishBody, body);
    const db = this.database.sqlite;
    const reviewed = () => {
      const row = db.prepare(`SELECT review_digest AS digest FROM automation_workflow_drafts
        WHERE id = ? AND revision = ? AND review_id = ? AND review_digest IS NOT NULL`)
        .get(read(id, draftId), revision, reviewId) as { digest: string } | undefined;
      if (!row) throw changed();
      const draft = this.get(draftId);
      const base = this.base(draft);
      const assessment = assessWorkflow(this.engine, draft.definition, buildWorkflowCapabilities(this.engine.services), this.options, draft);
      if (!assessment.validation.valid || row.digest !== fingerprint(this.engine, assessment, base)) throw changed();
      return { assessment, base };
    };

    // Never hold the write transaction over a site availability check.
    const initial = reviewed();
    await checkSites(this.engine, initial.assessment);
    if (!initial.assessment.validation.valid) throw changed();
    return db.transaction(() => {
      const { assessment, base } = reviewed();
      const definition = toAutomationDefinition(assessment.validation.definition!);
      const nextAt = assessment.next[0] ?? null;
      const saved = base
        ? this.store.update(base.id, base.revision, definition, nextAt)
        : this.store.create(definition, nextAt);
      const enabled = this.store.setState(saved.id, saved.revision, "resume", nextAt);
      if (!enabled.enabled || enabled.retired) throw changed();
      this.discard(draftId, { revision });
      return enabled;
    }).immediate();
  }
}
