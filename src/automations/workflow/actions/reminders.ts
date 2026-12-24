import { z } from "zod";
import { selectCandidate } from "../../shared/selection.js";
import {
  WorkflowStepError,
  type ActionDefinition,
  type WorkflowActionContext,
} from "../types.js";

function requireReminders(ctx: WorkflowActionContext) {
  if (!ctx.services.reminders) {
    throw new WorkflowStepError("missing_integration", "Reminders service is not configured.");
  }
  return ctx.services.reminders;
}

const remindersCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    dueAt: z.string().trim().nullable().optional(),
    notes: z.string().max(2000).optional(),
    recurrence: z.enum(["none", "daily", "weekly", "monthly"]).default("none"),
    categories: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  })
  .strict();

const remindersSearchSchema = z
  .object({
    query: z.string().trim().max(200).optional(),
    status: z.enum(["pending", "notified", "done", "cancelled", "open", "all"]).default("open"),
    category: z.string().trim().max(80).optional(),
    dueBefore: z.string().trim().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict();

const remindersCompleteSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    query: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.id || v.query), {
    message: "Provide either id or query",
  });

export const remindersCreateAction: ActionDefinition = {
  id: "reminders.create",
  category: "reminders",
  label: "Create reminder",
  description: "Creates a new reminder/TODO in Toro.",
  inputSchema: remindersCreateSchema,
  inputFields: [
    { name: "title", type: "string", required: true, description: "Reminder title" },
    { name: "dueAt", type: "string", description: "Optional ISO-8601 due date/time" },
    { name: "notes", type: "string", description: "Optional notes" },
    { name: "recurrence", type: "enum", enumValues: ["none", "daily", "weekly", "monthly"], defaultValue: "none", description: "Recurrence cadence" },
    { name: "categories", type: "array", description: "Optional categories" },
  ],
  outputDescription: "Created reminder record",
  requiredIntegrations: ["reminders"],
  permissions: ["write_reminders"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async execute(rawInput, ctx) {
    const input = remindersCreateSchema.parse(rawInput);
    const service = requireReminders(ctx);
    ctx.guard();
    const created = service.create({
      title: input.title,
      dueAt: input.dueAt ?? null,
      notes: input.notes,
      recurrence: input.recurrence,
      categories: input.categories,
      source: "toro",
    });
    return {
      output: created,
      outputRef: created.id,
      preview: { action: "reminders.create", id: created.id, title: created.title, dueAt: created.dueAt },
    };
  },
  async simulate(rawInput) {
    const input = remindersCreateSchema.parse(rawInput);
    return {
      output: {
        id: "simulated_reminder",
        title: input.title,
        dueAt: input.dueAt ?? null,
        status: "pending",
        simulated: true,
      },
      preview: { action: "reminders.create", title: input.title, dueAt: input.dueAt ?? null, simulated: true },
      dependsOnLiveData: false,
    };
  },
};

export const remindersSearchAction: ActionDefinition = {
  id: "reminders.search",
  category: "reminders",
  label: "Search reminders",
  description: "Searches Toro reminders by text, status, category, or due date.",
  inputSchema: remindersSearchSchema,
  inputFields: [
    { name: "query", type: "string", description: "Text filter against title/notes/categories" },
    { name: "status", type: "enum", enumValues: ["pending", "notified", "done", "cancelled", "open", "all"], defaultValue: "open", description: "Status filter" },
    { name: "category", type: "string", description: "Category name filter" },
    { name: "dueBefore", type: "string", description: "ISO-8601 upper due date bound" },
    { name: "limit", type: "number", defaultValue: 50, description: "Maximum reminders" },
  ],
  outputDescription: "Array of matching reminder records",
  requiredIntegrations: ["reminders"],
  permissions: ["read_reminders"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = remindersSearchSchema.parse(rawInput);
    const service = requireReminders(ctx);
    const items = service.list({
      query: input.query,
      status: input.status,
      category: input.category,
      dueBefore: input.dueBefore,
      limit: input.limit,
    });
    return {
      output: items,
      preview: { action: "reminders.search", count: items.length, query: input.query ?? null },
    };
  },
  async simulate(rawInput, ctx) {
    remindersSearchSchema.parse(rawInput);
    const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
    const items = Array.isArray(sample) ? sample : [];
    return {
      output: items,
      preview: { action: "reminders.search", count: items.length, simulated: true },
      dependsOnLiveData: true,
      reviewHints: { dataAccessed: ["reminders"] },
    };
  },
};

export const remindersCompleteAction: ActionDefinition = {
  id: "reminders.complete",
  category: "reminders",
  label: "Complete reminder",
  description: "Marks a reminder done by ID or unique open-title match.",
  inputSchema: remindersCompleteSchema,
  inputFields: [
    { name: "id", type: "string", description: "Reminder ID to complete" },
    { name: "query", type: "string", description: "Text query to match a unique open reminder" },
  ],
  outputDescription: "Completion result ({ completed, nextReminder })",
  requiredIntegrations: ["reminders"],
  permissions: ["write_reminders"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async execute(rawInput, ctx) {
    const input = remindersCompleteSchema.parse(rawInput);
    const service = requireReminders(ctx);

    let targetId = input.id;
    if (!targetId && ctx.ownerAnswer !== undefined) {
      if (typeof ctx.ownerAnswer === "string") {
        const idMatch = /\b(rem_[a-f0-9]+)\b/.exec(ctx.ownerAnswer);
        targetId = idMatch ? idMatch[1] : ctx.ownerAnswer.trim();
      }
    }

    if (!targetId && input.query) {
      const matches = service.list({ status: "open", query: input.query, limit: 10 });
      const selected = selectCandidate(matches, () => true);
      if (selected.kind === "not_found") {
        throw new WorkflowStepError("reminder_not_found", `No open reminder matches "${input.query}".`);
      }
      if (selected.kind === "ambiguous") {
        throw new WorkflowStepError(
          "ambiguous_reminder",
          `Multiple open reminders match "${input.query}".`,
          {
            kind: "ambiguity",
            question: `Multiple open reminders match "${input.query}". Which one should be completed?`,
            options: selected.candidates.map((r) => `${r.title} (${r.id})`),
            candidates: selected.candidates,
          },
        );
      }
      targetId = selected.item.id;
    }

    ctx.guard();
    const res = service.complete(targetId!);
    return {
      output: res,
      outputRef: res.completed.id,
      preview: { action: "reminders.complete", id: res.completed.id, title: res.completed.title },
    };
  },
  async simulate(rawInput) {
    const input = remindersCompleteSchema.parse(rawInput);
    return {
      output: { completed: { id: input.id ?? "simulated", query: input.query }, simulated: true },
      preview: { action: "reminders.complete", id: input.id ?? null, query: input.query ?? null, simulated: true },
      dependsOnLiveData: !input.id,
    };
  },
};

export const reminderActions: ActionDefinition[] = [
  remindersCreateAction,
  remindersSearchAction,
  remindersCompleteAction,
];
