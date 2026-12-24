import { z } from "zod";
import type { Automation, Definition, Handler } from "../contracts.js";
import { mailFilter } from "../mail-filter.js";
import { CONDITION_OPERATORS, parseStringCondition } from "./conditions.js";
import { DEFAULT_WORKFLOW_NOTIFICATIONS, DEFAULT_WORKFLOW_POLICY } from "./policy.js";
import type {
  PlainLanguageChecklist,
  ValidationIssue,
  WorkflowCondition,
  WorkflowDefinition,
  WorkflowNotifications,
  WorkflowParametersEnvelope,
  WorkflowPolicy,
  WorkflowStep,
} from "./types.js";

export const MAX_WORKFLOW_STEPS = 50;
export const MAX_WORKFLOW_JSON_BYTES = 64 * 1024;
const MAX_NESTING_DEPTH = 14;

export const STEP_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/i;
export const ACTION_ID_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/i;
export const SITE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;
const MAILBOX_PATTERN = /^[a-zA-Z0-9._-]{1,80}$/;

export const workflowNameSchema = z
  .string()
  .trim()
  .min(1, "Workflow name is required")
  .max(120, "Workflow name is too long")
  .refine((name) => !/[\0\r\n]|:\/\/|(?:^|[/\\])\.\.(?:$|[/\\])/.test(name), {
    message: "Workflow name cannot contain URLs, control characters, or path traversal",
  });

export const workflowTriggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }).strict(),
  z
    .object({
      kind: z.literal("cron"),
      expression: z.string().trim().min(1).max(128),
      timezone: z.string().trim().min(1).max(80).default("Europe/Rome"),
      misfire: z.enum(["once", "skip"]).default("once"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mail"),
      account: z.string().trim().regex(MAILBOX_PATTERN, "Invalid email account slug"),
      filter: mailFilter.optional(),
    })
    .strict(),
]);

const conditionOpEnum = z.enum(CONDITION_OPERATORS as unknown as [string, ...string[]]);

const structuredConditionSchema = z
  .object({
    field: z.string().trim().min(1).max(200),
    op: conditionOpEnum,
    value: z.unknown().optional(),
  })
  .strict();

export const workflowConditionSchema: z.ZodType<WorkflowCondition> = z.lazy(() =>
  z.union([
    z
      .string()
      .trim()
      .min(1)
      .max(500)
      .superRefine((expr, ctx) => {
        try {
          parseStringCondition(expr);
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : "Invalid condition expression",
          });
        }
      }),
    structuredConditionSchema as z.ZodType<WorkflowCondition>,
    z.object({ and: z.array(workflowConditionSchema).min(1).max(20) }).strict(),
    z.object({ or: z.array(workflowConditionSchema).min(1).max(20) }).strict(),
    z.object({ not: workflowConditionSchema }).strict(),
  ]),
);

export const workflowPolicySchema: z.ZodType<
  WorkflowPolicy,
  z.ZodTypeDef,
  Partial<WorkflowPolicy>
> = z
  .object({
    onError: z.enum(["ask_owner", "fail", "continue"]).default(DEFAULT_WORKFLOW_POLICY.onError),
    onAmbiguity: z.enum(["ask_owner", "fail"]).default(DEFAULT_WORKFLOW_POLICY.onAmbiguity),
    maxRetries: z.number().int().min(0).max(10).default(DEFAULT_WORKFLOW_POLICY.maxRetries),
    preventDuplicates: z.boolean().default(DEFAULT_WORKFLOW_POLICY.preventDuplicates),
    requireApproval: z
      .array(z.string().trim().min(1).max(80))
      .max(50)
      .default([...DEFAULT_WORKFLOW_POLICY.requireApproval]),
  })
  .strict();

export const workflowNotificationsSchema: z.ZodType<
  WorkflowNotifications,
  z.ZodTypeDef,
  Partial<WorkflowNotifications>
> = z
  .object({
    onStart: z.boolean().default(DEFAULT_WORKFLOW_NOTIFICATIONS.onStart),
    onSuccess: z.boolean().default(DEFAULT_WORKFLOW_NOTIFICATIONS.onSuccess),
    onFailure: z.boolean().default(DEFAULT_WORKFLOW_NOTIFICATIONS.onFailure),
    onIntervention: z.boolean().default(DEFAULT_WORKFLOW_NOTIFICATIONS.onIntervention),
  })
  .strict();

export const workflowStepSchema: z.ZodType<WorkflowStep> = z
  .object({
    id: z.string().trim().regex(STEP_ID_PATTERN, "Step id must be a slug starting with a letter"),
    action: z.string().trim().regex(ACTION_ID_PATTERN, "Invalid action identifier"),
    title: z.string().trim().min(1).max(160).optional(),
    instruction: z.string().trim().min(1).max(2000).optional(),
    input: z.unknown().optional(),
    inputs: z.record(z.unknown()).optional(),
    output: z
      .string()
      .trim()
      .regex(STEP_ID_PATTERN, "Output name must be a valid identifier")
      .optional(),
    when: workflowConditionSchema.optional(),
    requireApproval: z.boolean().optional(),
    onError: z.enum(["inherit", "ask_owner", "fail", "continue"]).optional(),
    maxRetries: z.number().int().min(0).max(10).optional(),
  })
  .passthrough() as z.ZodType<WorkflowStep>;

export const plainLanguageChecklistSchema: z.ZodType<PlainLanguageChecklist> = z
  .array(z.string().trim().min(1).max(1000))
  .min(1)
  .max(MAX_WORKFLOW_STEPS);

export const workflowParametersEnvelopeSchema = z
  .object({
    description: z.string().trim().max(1000).optional(),
    parameters: z.record(z.unknown()).default({}),
    checklist: z.array(workflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
    policy: workflowPolicySchema.default(DEFAULT_WORKFLOW_POLICY),
    notifications: workflowNotificationsSchema.default(DEFAULT_WORKFLOW_NOTIFICATIONS),
  })
  .strict();

export const workflowHandlerDefinition: Omit<Handler, "execute"> = {
  name: "workflow",
  version: 1,
  schema: workflowParametersEnvelopeSchema,
  triggers: ["manual", "cron", "mail"],
  usesBrowser: true,
};

export const workflowDefinitionSchema = z
  .object({
    name: workflowNameSchema,
    description: z.string().trim().max(1000).optional(),
    handler: z.literal("workflow").default("workflow"),
    version: z.literal(1).default(1),
    mode: z.enum(["preview", "live"]).default("preview"),
    trigger: workflowTriggerSchema,
    parameters: z.record(z.unknown()).default({}),
    checklist: z.array(workflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
    policy: workflowPolicySchema.default(DEFAULT_WORKFLOW_POLICY),
    notifications: workflowNotificationsSchema.default(DEFAULT_WORKFLOW_NOTIFICATIONS),
  })
  .strict();

// ---- Security validation ----

const CREDENTIAL_KEY_PATTERN = new RegExp(
  [
    "password",
    "passwd",
    "pwd",
    "passphrase",
    "credential",
    "secret",
    "token",
    "cookie",
    "authori[sz]ation",
    "apikey",
    "privatekey",
    "accesskey",
  ].join("|"),
);

const EXECUTION_KEY_PATTERN = new RegExp(
  [
    "shell",
    "command",
    "executable",
    "binary",
    "constructor",
    "prototype",
    "__proto__",
    "(?<!sub|de|pre|tran|manu)script",
    "^(?:cmd|cmds|exec|eval|spawn)$",
  ].join("|"),
);

const EXECUTION_WORD_PATTERN = /^(?:cmd|cmds|exec|eval|spawn|shell|command)$|(?<!^(?:(?:un|re)?sub|de|pre|tran|manu))script/;

const SITE_REF_KEYS = new Set(["site", "siteid", "site_id", "portal", "provider", "origin", "url", "href", "endpoint", "targeturl"]);

function splitKeyWords(key: string): { joined: string; words: string[] } {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)(?![A-Z]s(?![a-z]))([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return { joined: words.join(""), words };
}

function classifyForbiddenKey(key: string): "credential_key" | "execution_key" | null {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    return "execution_key";
  }
  const { joined, words } = splitKeyWords(key);
  if (CREDENTIAL_KEY_PATTERN.test(joined)) return "credential_key";
  if (EXECUTION_KEY_PATTERN.test(joined) || words.some((w) => EXECUTION_WORD_PATTERN.test(w))) {
    return "execution_key";
  }
  return null;
}

function hasPathTraversal(value: string): boolean {
  const decoded = value
    .replace(/%2e/gi, ".")
    .replace(/%2f/gi, "/")
    .replace(/%5c/gi, "\\");
  return /\0/.test(decoded) || /(?:^|[/\\])\s*\.\.\s*(?:$|[/\\])/.test(decoded);
}

function hasRawUrl(value: string): boolean {
  return /\b(?:https?|ftp|file|javascript|data):\/\//i.test(value) || /^\s*(?:javascript|data|file):/i.test(value);
}

function isTemplatePlaceholder(value: string): boolean {
  return /^\{\{\s*[^}]+\s*\}\}$/.test(value.trim());
}

export interface WorkflowSecurityResult {
  valid: boolean;
  issues: ValidationIssue[];
}

/**
 * Validates security invariants for any workflow definition or raw workflow input:
 * - Rejects credential keys (`password`, `secret`, `token`, `cookie`, `apiKey`, `privateKey`, etc.)
 * - Rejects shell/code execution keys (`shell`, `command`, `script`, `eval`, `exec`, etc.)
 * - Rejects path traversal (`..` and null bytes)
 * - Rejects raw URLs in site/route references (sites must use registered `siteId` slugs)
 * - Rejects checklists with more than 50 steps
 * - Rejects serialized JSON payloads larger than 64 KiB
 */
export function validateWorkflowSecurity(input: unknown): WorkflowSecurityResult {
  const issues: ValidationIssue[] = [];

  let serialized = "";
  try {
    serialized = JSON.stringify(input);
    if (typeof serialized !== "string") throw new Error("Missing JSON value");
  } catch {
    return {
      valid: false,
      issues: [
        {
          code: "invalid_json",
          severity: "error",
          message: "Workflow definition must be plain JSON-serializable data.",
        },
      ],
    };
  }

  if (Buffer.byteLength(serialized, "utf8") > MAX_WORKFLOW_JSON_BYTES) {
    issues.push({
      code: "workflow_too_large",
      severity: "error",
      message: `Workflow JSON exceeds the ${MAX_WORKFLOW_JSON_BYTES} byte (64 KiB) size limit.`,
      fixHint: "Reduce checklist size or store large sample data outside the workflow definition.",
    });
  }

  const checklist =
    input && typeof input === "object"
      ? ((input as Record<string, unknown>).checklist ??
          ((input as Record<string, unknown>).parameters as Record<string, unknown> | undefined)?.checklist)
      : undefined;

  if (Array.isArray(checklist) && checklist.length > MAX_WORKFLOW_STEPS) {
    issues.push({
      code: "too_many_steps",
      severity: "error",
      message: `Workflow has ${checklist.length} steps, exceeding the maximum of ${MAX_WORKFLOW_STEPS}.`,
      path: "checklist",
      fixHint: `Split the workflow or keep it at or below ${MAX_WORKFLOW_STEPS} steps.`,
    });
  }

  const walk = (node: unknown, pathPrefix: string, keyName: string | null, depth: number): void => {
    if (depth > MAX_NESTING_DEPTH) {
      issues.push({
        code: "nesting_too_deep",
        severity: "error",
        message: `Workflow definition is nested too deeply at "${pathPrefix}".`,
        path: pathPrefix,
      });
      return;
    }

    if (typeof node === "string") {
      if (hasPathTraversal(node)) {
        issues.push({
          code: "path_traversal",
          severity: "error",
          message: `Path traversal ("..") or null byte is forbidden at "${pathPrefix}".`,
          path: pathPrefix,
          fixHint: "Use a safe relative folder/filename inside Toro's private automation workspace.",
        });
      }
      const lowerKey = keyName?.toLowerCase() ?? "";
      if (lowerKey && SITE_REF_KEYS.has(lowerKey)) {
        if (hasRawUrl(node) || (!isTemplatePlaceholder(node) && (lowerKey === "siteid" || lowerKey === "site_id") && !SITE_ID_PATTERN.test(node.trim()))) {
          issues.push({
            code: "raw_url_forbidden",
            severity: "error",
            message: `Site reference at "${pathPrefix}" must use a registered siteId slug, never a raw URL.`,
            path: pathPrefix,
            fixHint: "Replace the URL with an approved registered siteId (for example, \"portal_demo\").",
          });
        }
      } else if (lowerKey === "route" && hasRawUrl(node)) {
        issues.push({
          code: "raw_url_forbidden",
          severity: "error",
          message: `Browser route at "${pathPrefix}" must be a named site route, never a raw URL.`,
          path: pathPrefix,
          fixHint: "Reference a named route registered on the approved site.",
        });
      } else if (/^\s*(?:file|javascript):/i.test(node)) {
        issues.push({
          code: "unsafe_uri_scheme",
          severity: "error",
          message: `Unsafe URI scheme is forbidden at "${pathPrefix}".`,
          path: pathPrefix,
        });
      }
      return;
    }

    if (node === null || node === undefined || typeof node === "boolean" || typeof node === "number") {
      return;
    }

    if (Array.isArray(node)) {
      node.forEach((child, idx) => walk(child, `${pathPrefix}[${idx}]`, null, depth + 1));
      return;
    }

    if (typeof node !== "object") return;

    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      const childPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      const forbidden = classifyForbiddenKey(key);
      if (forbidden === "credential_key") {
        issues.push({
          code: "forbidden_credential_key",
          severity: "error",
          message: `Credential key "${key}" is forbidden in workflow definitions ("${childPath}").`,
          path: childPath,
          fixHint: "Remove credentials from the workflow definition; Toro manages account credentials separately.",
        });
      } else if (forbidden === "execution_key") {
        issues.push({
          code: "forbidden_execution_key",
          severity: "error",
          message: `Shell/code execution key "${key}" is forbidden in workflow definitions ("${childPath}").`,
          path: childPath,
          fixHint: "Use registered catalog actions instead of shell commands or scripts.",
        });
      }
      walk(child, childPath, key, depth + 1);
    }
  };

  walk(input, "", null, 0);

  return { valid: issues.length === 0, issues };
}

/**
 * Packs a public `WorkflowDefinition` into the `Definition.parameters` envelope stored in
 * `automation_revisions.parameters_json`.
 */
export function workflowParametersEnvelope(def: WorkflowDefinition): WorkflowParametersEnvelope {
  return {
    ...(def.description !== undefined ? { description: def.description } : {}),
    parameters: def.parameters,
    checklist: def.checklist,
    policy: def.policy,
    notifications: def.notifications,
  };
}

/** Converts a `WorkflowDefinition` into Toro's core `Definition` shape for `AutomationStore`. */
export function toAutomationDefinition(def: WorkflowDefinition): Definition {
  return {
    name: def.name,
    handler: "workflow",
    version: 1,
    mode: def.mode,
    trigger: def.trigger,
    parameters: workflowParametersEnvelope(def) as unknown as Record<string, unknown>,
  };
}

/**
 * Extracts a normalized `WorkflowDefinition` from either:
 * - a public workflow JSON object, or
 * - a stored `Definition` / `Automation` whose `parameters` holds `workflowParametersEnvelope`.
 */
export function extractWorkflowPayload(input: WorkflowDefinition | Definition | Automation | Record<string, unknown>): WorkflowDefinition {
  const raw = input as Record<string, unknown>;
  const hasTopLevelChecklist = Array.isArray(raw.checklist);

  if (hasTopLevelChecklist) {
    return workflowDefinitionSchema.parse({
      name: raw.name,
      ...(raw.description !== undefined ? { description: raw.description } : {}),
      handler: raw.handler ?? "workflow",
      version: raw.version ?? 1,
      mode: raw.mode ?? "preview",
      trigger: raw.trigger,
      parameters: raw.parameters ?? {},
      checklist: raw.checklist,
      policy: raw.policy ?? DEFAULT_WORKFLOW_POLICY,
      notifications: raw.notifications ?? DEFAULT_WORKFLOW_NOTIFICATIONS,
    });
  }

  const envelope = workflowParametersEnvelopeSchema.parse(raw.parameters);
  return workflowDefinitionSchema.parse({
    name: raw.name,
    ...(envelope.description !== undefined ? { description: envelope.description } : {}),
    handler: raw.handler ?? "workflow",
    version: raw.version ?? 1,
    mode: raw.mode ?? "preview",
    trigger: raw.trigger,
    parameters: envelope.parameters,
    checklist: envelope.checklist,
    policy: envelope.policy,
    notifications: envelope.notifications,
  });
}

/** Formats a stored `Automation` record with top-level workflow fields for API responses. */
export function formatWorkflowAutomation(automation: Automation): Automation & {
  description?: string;
  checklist: WorkflowStep[];
  policy: WorkflowPolicy;
  notifications: WorkflowNotifications;
} {
  const def = extractWorkflowPayload(automation);
  return {
    ...automation,
    ...(def.description !== undefined ? { description: def.description } : {}),
    parameters: def.parameters,
    checklist: def.checklist,
    policy: def.policy,
    notifications: def.notifications,
  };
}

export type NormalizedWorkflowInput =
  | { kind: "structured"; definition: WorkflowDefinition }
  | {
      kind: "plain_language";
      name: string;
      description?: string;
      mode: "preview" | "live";
      trigger: WorkflowDefinition["trigger"];
      parameters: Record<string, unknown>;
      checklist: PlainLanguageChecklist;
      policy: WorkflowPolicy;
      notifications: WorkflowNotifications;
    };

/**
 * Normalizes raw workflow input that may contain either a structured `WorkflowStep[]` checklist,
 * an envelope-wrapped `Definition`, or a `PlainLanguageChecklist` (`string[]`).
 */
export function normalizeWorkflowInput(input: unknown): NormalizedWorkflowInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Workflow input must be an object");
  }
  const obj = input as Record<string, unknown>;
  const rawChecklist = obj.checklist;

  if (
    Array.isArray(rawChecklist) &&
    rawChecklist.length > 0 &&
    rawChecklist.every((item) => typeof item === "string")
  ) {
    const checklist = plainLanguageChecklistSchema.parse(rawChecklist);
    return {
      kind: "plain_language",
      name: workflowNameSchema.parse(obj.name),
      ...(typeof obj.description === "string" ? { description: obj.description.trim() } : {}),
      mode: z.enum(["preview", "live"]).default("preview").parse(obj.mode),
      trigger: workflowTriggerSchema.parse(obj.trigger),
      parameters: z.record(z.unknown()).default({}).parse(obj.parameters),
      checklist,
      policy: workflowPolicySchema.parse(obj.policy ?? {}),
      notifications: workflowNotificationsSchema.parse(obj.notifications ?? {}),
    };
  }

  return {
    kind: "structured",
    definition: extractWorkflowPayload(obj),
  };
}
