import { z } from "zod";
import { evaluateCondition } from "../conditions.js";
import { workflowConditionSchema } from "../schema.js";
import {
  WorkflowStepError,
  type ActionDefinition,
  type WorkflowCondition,
} from "../types.js";

const MAX_IN_PROCESS_WAIT_MS = 60_000;

const controlConditionSchema = z
  .object({
    condition: workflowConditionSchema,
    onFalse: z.enum(["continue", "stop"]).default("continue"),
    stopCode: z.string().trim().max(64).optional(),
  })
  .strict();

const controlWaitSchema = z
  .object({
    durationMs: z.number().int().min(0).max(MAX_IN_PROCESS_WAIT_MS).optional(),
    seconds: z.number().min(0).max(MAX_IN_PROCESS_WAIT_MS / 1000).optional(),
  })
  .strict();

const controlAskOwnerSchema = z
  .object({
    question: z.string().trim().min(1).max(1000),
    options: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    kind: z.enum(["question", "choice", "ambiguity"]).default("question"),
  })
  .strict();

const controlCompareSchema = z
  .object({
    input: z.unknown(),
    key: z.string().trim().min(1).max(80).optional(),
    fields: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  })
  .strict();

function projectComparable(value: unknown, fields?: string[]): unknown {
  if (!fields || fields.length === 0) return value;
  const pick = (obj: unknown): unknown => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
    const rec = obj as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of fields) out[f] = rec[f];
    return out;
  };
  return Array.isArray(value) ? value.map(pick) : pick(value);
}

function summarizeDiff(previous: unknown, current: unknown): {
  changed: boolean;
  diffSummary: string;
  added?: unknown[];
  removed?: unknown[];
} {
  const prevJson = JSON.stringify(previous ?? null);
  const currJson = JSON.stringify(current ?? null);
  if (prevJson === currJson) {
    return { changed: false, diffSummary: "No changes since previous run." };
  }

  if (Array.isArray(previous) && Array.isArray(current)) {
    const prevSet = new Set(previous.map((v) => JSON.stringify(v)));
    const currSet = new Set(current.map((v) => JSON.stringify(v)));
    const added = current.filter((v) => !prevSet.has(JSON.stringify(v)));
    const removed = previous.filter((v) => !currSet.has(JSON.stringify(v)));
    return {
      changed: true,
      added,
      removed,
      diffSummary: `List changed: +${added.length} added, -${removed.length} removed (total ${current.length}).`,
    };
  }

  return {
    changed: true,
    diffSummary:
      previous === undefined
        ? "First recorded snapshot (no previous run to compare)."
        : "Value changed since previous run.",
  };
}

export const controlConditionAction: ActionDefinition = {
  id: "control.condition",
  category: "control",
  label: "Check condition",
  description: "Evaluates a deterministic condition and optionally stops the workflow when unmatched.",
  inputSchema: controlConditionSchema,
  inputFields: [
    { name: "condition", type: "any", required: true, description: "Structured condition object or safe shorthand string" },
    { name: "onFalse", type: "enum", enumValues: ["continue", "stop"], defaultValue: "continue", description: "Action when condition is false" },
    { name: "stopCode", type: "string", description: "Diagnostic code when stopping early" },
  ],
  outputDescription: "Evaluation result ({ matched: boolean, reason: string })",
  requiredIntegrations: [],
  permissions: ["control_flow"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = controlConditionSchema.parse(rawInput);
    const result = evaluateCondition(input.condition as WorkflowCondition, ctx.templateContext);
    return {
      output: result,
      preview: { action: "control.condition", matched: result.matched, reason: result.reason },
      ...(input.onFalse === "stop" && !result.matched
        ? { stopWorkflow: true, stopCode: input.stopCode ?? "condition_not_met" }
        : {}),
    };
  },
  async simulate(rawInput, ctx) {
    const res = await this.execute(rawInput, ctx);
    return {
      output: res.output,
      preview: { ...(res.preview ?? {}), simulated: true },
      stopWorkflow: res.stopWorkflow,
      dependsOnLiveData: false,
    };
  },
};

export const controlWaitAction: ActionDefinition = {
  id: "control.wait",
  category: "control",
  label: "Wait",
  description: "Pauses workflow execution for a bounded duration (respecting cancellation).",
  inputSchema: controlWaitSchema,
  inputFields: [
    { name: "durationMs", type: "number", description: "Wait duration in milliseconds (max 60000)" },
    { name: "seconds", type: "number", description: "Wait duration in seconds (max 60)" },
  ],
  outputDescription: "Wait confirmation ({ waitedMs: number })",
  requiredIntegrations: [],
  permissions: ["control_flow"],
  previewBehavior: "simulated",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = controlWaitSchema.parse(rawInput);
    const ms = Math.min(
      MAX_IN_PROCESS_WAIT_MS,
      Math.max(0, input.durationMs ?? Math.round((input.seconds ?? 0) * 1000)),
    );
    if (ms > 0) {
      await new Promise<void>((resolve, reject) => {
        if (ctx.signal.aborted) {
          reject(ctx.signal.reason ?? new Error("Aborted"));
          return;
        }
        const timer = setTimeout(() => {
          ctx.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          reject(ctx.signal.reason ?? new Error("Aborted"));
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    return {
      output: { waitedMs: ms },
      preview: { action: "control.wait", waitedMs: ms },
    };
  },
  async simulate(rawInput) {
    const input = controlWaitSchema.parse(rawInput);
    const ms = Math.min(
      MAX_IN_PROCESS_WAIT_MS,
      Math.max(0, input.durationMs ?? Math.round((input.seconds ?? 0) * 1000)),
    );
    return {
      output: { waitedMs: ms, simulated: true },
      preview: { action: "control.wait", waitedMs: ms, simulated: true },
      dependsOnLiveData: false,
    };
  },
};

export const controlAskOwnerAction: ActionDefinition = {
  id: "control.ask_owner",
  category: "control",
  label: "Ask owner",
  description: "Pauses the workflow to ask the owner a question or request a choice, resuming with their answer.",
  inputSchema: controlAskOwnerSchema,
  inputFields: [
    { name: "question", type: "string", required: true, description: "Question presented to the owner" },
    { name: "options", type: "array", description: "Optional predefined choices" },
    { name: "kind", type: "enum", enumValues: ["question", "choice", "ambiguity"], defaultValue: "question", description: "Prompt category" },
  ],
  outputDescription: "Owner's answer (value or selected option)",
  requiredIntegrations: [],
  permissions: ["control_flow"],
  previewBehavior: "simulated",
  retryable: false,
  async execute(rawInput, ctx) {
    const input = controlAskOwnerSchema.parse(rawInput);

    if (ctx.ownerAnswer !== undefined) {
      return {
        output: ctx.ownerAnswer,
        preview: { action: "control.ask_owner", answered: true },
      };
    }

    const answered = ctx.recovery?.getAnsweredInput(ctx.runId, ctx.step.id);
    if (answered) {
      return {
        output: answered.answer,
        preview: { action: "control.ask_owner", answered: true, inputId: answered.id },
      };
    }

    const record = ctx.recovery?.requestInput({
      runId: ctx.runId,
      stepId: ctx.step.id,
      kind: input.options?.length ? "choice" : input.kind,
      question: input.question,
      options: input.options,
    });

    throw new WorkflowStepError(
      "owner_input_required",
      input.question,
      {
        kind: "input_required",
        retryable: false,
        question: input.question,
        options: input.options,
        candidates: record ? [record.id] : undefined,
      },
    );
  },
  async simulate(rawInput, ctx) {
    const input = controlAskOwnerSchema.parse(rawInput);
    const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
    return {
      output: sample ?? input.options?.[0] ?? "[owner response]",
      preview: {
        action: "control.ask_owner",
        question: input.question,
        options: input.options ?? null,
        simulated: true,
      },
      dependsOnLiveData: true,
    };
  },
};

export const controlCompareAction: ActionDefinition = {
  id: "control.compare",
  category: "control",
  label: "Compare with previous run",
  description: "Compares current workflow data against the previous run's persisted snapshot.",
  inputSchema: controlCompareSchema,
  inputFields: [
    { name: "input", type: "any", required: true, description: "Current value to compare against previous run" },
    { name: "key", type: "string", description: "Snapshot key (defaults to current step id)" },
    { name: "fields", type: "array", description: "Optional list of object fields to compare" },
  ],
  outputDescription: "Comparison result ({ changed, hasPrevious, previous, current, diffSummary, added?, removed? })",
  requiredIntegrations: [],
  permissions: ["control_flow"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = controlCompareSchema.parse(rawInput);
    const snapshotKey = input.key ?? ctx.step.id;
    const saved = ctx.previousSnapshots;
    const fallback = saved ? null : ctx.recovery?.getSnapshot(ctx.automationId, snapshotKey);
    const hasSnapshot = saved?.has(snapshotKey) ?? !!fallback;
    const prevOutput = saved ? saved.get(snapshotKey) : fallback?.output;
    const prevRaw = hasSnapshot
      ? prevOutput && typeof prevOutput === "object" && "current" in prevOutput && "changed" in prevOutput
        ? prevOutput.current
        : prevOutput
      : ctx.templateContext.previous[snapshotKey];

    const hasPrevious = hasSnapshot || Object.hasOwn(ctx.templateContext.previous, snapshotKey);
    const comparablePrev = hasPrevious ? projectComparable(prevRaw, input.fields) : undefined;
    const comparableCurr = projectComparable(input.input, input.fields);
    const diff = summarizeDiff(comparablePrev, comparableCurr);

    return {
      output: {
        changed: diff.changed,
        hasPrevious,
        previous: hasPrevious ? prevRaw : null,
        current: input.input,
        diffSummary: diff.diffSummary,
        ...(diff.added ? { added: diff.added } : {}),
        ...(diff.removed ? { removed: diff.removed } : {}),
      },
      preview: {
        action: "control.compare",
        key: snapshotKey,
        hasPrevious,
        changed: diff.changed,
        diffSummary: diff.diffSummary,
      },
    };
  },
  async simulate(rawInput, ctx) {
    const res = await this.execute(rawInput, ctx);
    return {
      output: res.output,
      preview: { ...(res.preview ?? {}), simulated: true },
      dependsOnLiveData: true,
    };
  },
};

export const controlActions: ActionDefinition[] = [
  controlConditionAction,
  controlWaitAction,
  controlAskOwnerAction,
  controlCompareAction,
];
