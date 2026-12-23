import { z, ZodError } from "zod";
import type { Automation, Controls, Run } from "../automations/contracts.js";
import { mailFilter, mailFilterFields } from "../automations/mail-filter.js";
import { automationName, settingsIssue } from "../automations/registry.js";
import type { PendingActionRow } from "../db/schema.js";
import { defineTool, type ToolDefinition } from "./define.js";

/** /api/automations/<word> routes, so never an automation ID. The sign-in broker owns logins and viewer. */
export const RESERVED_AUTOMATION_IDS = new Set(["runs", "logins", "viewer"]);
export const automationId = z.string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "Invalid ID")
  .refine((id) => !RESERVED_AUTOMATION_IDS.has(id), "Reserved ID");

/** Handler parameters are plain settings. Toro keeps credentials elsewhere and runs only registered code. */
const parameters = z.record(z.unknown()).superRefine((value, ctx) => {
  const message = settingsIssue(value);
  if (message) ctx.addIssue({ code: "custom", message });
});

// Enums rather than literals: the OpenAPI and MCP schemas then name the only accepted value
const trigger = z.union([
  z.object({ kind: z.enum(["manual"]) }).strict(),
  z.object({
    kind: z.enum(["cron"]),
    expression: z.string().trim().min(1).max(120),
    timezone: z.string().trim().min(1).max(64),
    misfire: z.enum(["once", "skip"]).default("once"),
  }).strict(),
  z.object({
    kind: z.enum(["email"]),
    account: z.string().trim().min(1).max(200),
    provider: z.string().trim().min(1).max(200),
  }).strict(),
  z.object({
    kind: z.enum(["mail"]),
    account: z.string().trim().min(1).max(200),
    filter: mailFilter.optional(),
  }).strict(),
]);

const definitionShape = {
  name: automationName.describe("Short name Edoardo will recognise"),
  handler: z.string().trim().min(1).max(100).describe("Name of a handler registered in Toro"),
  version: z.number().int().min(1).describe("Handler version"),
  parameters: parameters.describe("Handler settings (object). Never credentials, scripts or commands"),
  trigger: trigger.describe(
    '{"kind":"manual"} or {"kind":"cron","expression":"0 9 * * 1","timezone":"Europe/Rome","misfire":"once"|"skip"} or {"kind":"email","account":"<account slug>","provider":"<provider>"} for bills, or {"kind":"mail","account":"<account slug>","filter":<filter>} for any new email. ' +
    'A filter is {"field":"from"|"to"|"cc"|"subject"|"body","op":"is"|"is_not"|"contains"|"not_contains"|"starts_with"|"ends_with","value":"<text>"}, or {"and":[…]} or {"or":[…]} of those, with at most one more and/or group inside. Without a filter every new email matches'
  ),
};

/** What the owner may save over REST. There is no `enabled`: activation is a separate, reviewed step. */
export const definitionInput = z.object({
  ...definitionShape,
  mode: z.enum(["preview", "live"]).default("preview"),
}).strict();

/** Its message is written for the caller, also with a 500. */
export class AutomationError extends Error {
  constructor(readonly statusCode: 404 | 409 | 500, message: string) {
    super(message);
  }
}

/**
 * Domain errors keep their message. Anything unexpected (SQLite, a bug) may quote stored
 * data, so callers only learn that it failed.
 */
export function automationError(err: unknown): { statusCode: number; message: string } {
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      message: err.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; "),
    };
  }
  if (err instanceof AutomationError) return { statusCode: err.statusCode, message: err.message };
  if (err instanceof Error) {
    const { statusCode, code } = err as { statusCode?: unknown; code?: unknown };
    if (typeof statusCode === "number") {
      return statusCode >= 400 && statusCode < 500
        ? { statusCode, message: err.message }
        : { statusCode: 500, message: "Automation service failed." };
    }
    // Croner reports a bad expression as a TypeError or RangeError
    if (/^Cron(Pattern|Date)\b/.test(err.message)) return { statusCode: 400, message: "trigger: invalid cron expression or timezone" };
    const bug = [TypeError, RangeError, ReferenceError, SyntaxError].some((kind) => err instanceof kind);
    if (code === undefined && !bug) return { statusCode: 400, message: err.message };
  }
  return { statusCode: 500, message: "Automation service failed." };
}

/** Saving never activates, whatever Controls returned. Synchronous: nothing can be admitted in between. */
export function keepDisabled(controls: Pick<Controls, "change">, saved: Automation): Automation {
  const result = saved.enabled ? controls.change(saved.id, saved.revision, "pause") : saved;
  if (result.enabled) throw new AutomationError(500, "The automation could not be kept disabled. Pause it now.");
  return result;
}

/** Results and steps are diagnostic codes. Hide whatever does not look like one (names, numbers, addresses). */
function diagnostic(value: string | null): string | null {
  if (value === null || value === "") return null;
  return /^(?!.*\d{4})[a-z][a-z0-9_.:-]{0,63}$/i.test(value) ? value : "hidden";
}

/** For AI clients: no parameter or filter values, full account names or event keys. */
export function automationSummary(config: Automation) {
  const { trigger: source } = config;
  const account = "account" in source ? `${source.account.slice(0, 1)}***` : undefined;
  return {
    id: config.id,
    name: config.name,
    handler: config.handler,
    version: config.version,
    revision: config.revision,
    mode: config.mode,
    enabled: config.enabled,
    retired: config.retired,
    nextAt: config.nextAt,
    trigger: source.kind === "email"
      ? { kind: source.kind, provider: source.provider, account }
      : source.kind === "mail"
        ? { kind: source.kind, account, filterFields: mailFilterFields(source.filter) }
        : source,
    parameterNames: Object.keys(config.parameters),
  };
}

export function runSummary(run: Run) {
  return {
    id: run.id,
    automationId: run.automationId,
    revision: run.revision,
    preview: run.preview,
    status: run.status,
    attempts: run.attempts,
    step: diagnostic(run.step),
    result: diagnostic(run.result),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

/** A pending action that a run is waiting for: the approval bridge proposes it with requestedBy "automation". */
export function isAutomationAction(row: Pick<PendingActionRow, "requestedBy"> | null | undefined): boolean {
  return row?.requestedBy === "automation";
}

/** The amount and recipient are for Edoardo's review, not for an AI client. */
export function withoutAutomationDetails(row: PendingActionRow): PendingActionRow {
  return isAutomationAction(row)
    ? { ...row, payloadJson: "{}", resultJson: null, previewText: "Automation approval. Edoardo reviews it himself in Telegram." }
    : row;
}

const OWNER_ONLY = "Only Edoardo can activate, run, cancel or approve, outside these tools.";

/** What tools can reach: `change` only serves keepDisabled. Update, submit, cancel and retry stay out. */
type ToolControls = Pick<Controls, "list" | "inspect" | "history" | "create" | "change">;

export function buildAutomationTools(controls: ToolControls): ToolDefinition[] {
  /** Errors reach the client as they are, so replace them here. */
  const safely = async <T>(work: () => T): Promise<T> => {
    try {
      return work();
    } catch (err) {
      throw new Error(automationError(err).message);
    }
  };

  return [
    defineTool({
      name: "list_automations",
      category: "second_brain",
      kind: "read",
      description: `List Toro's saved automations: trigger, mode, enabled state and next occurrence. ${OWNER_ONLY}`,
      shape: {},
      execute: () => safely(() => controls.list().map(automationSummary)),
    }),
    defineTool({
      name: "get_automation",
      category: "second_brain",
      kind: "read",
      description: "One automation with its next three occurrences, last run and recent run history. Parameter values stay private.",
      shape: {
        automation_id: automationId.describe("ID from list_automations"),
        history_limit: z.number().int().min(0).max(50).optional().describe("Recent runs to include (default 10)"),
      },
      execute: (args) => safely(() => {
        const { config, next, last } = controls.inspect(args.automation_id);
        return {
          ...automationSummary(config),
          next: next.slice(0, 3),
          last: last && runSummary(last),
          history: controls.history(config.id).slice(0, args.history_limit ?? 10).map(runSummary),
        };
      }),
    }),
    defineTool({
      name: "propose_automation",
      category: "second_brain",
      kind: "permission_required",
      description: `Save a new automation for a handler registered in Toro, always disabled and in preview mode, for Edoardo to review. ${OWNER_ONLY}`,
      shape: {
        ...definitionShape,
        mode: z.enum(["preview"]).optional().describe("Always preview. Edoardo switches to live himself"),
      },
      execute: (args) => safely(() => {
        const saved = keepDisabled(controls, controls.create(definitionInput.parse({ ...args, mode: "preview" })));
        return { status: "saved_disabled", automation: automationSummary(saved), instruction: OWNER_ONLY };
      }),
    }),
  ];
}
