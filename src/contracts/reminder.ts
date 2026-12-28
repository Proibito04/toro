import { z } from "zod";

export const reminderRecurrence = z.enum(["none", "daily", "weekly", "monthly"]);
const dateTime = z.string().datetime({ offset: true });

/** Every field a caller may write. No defaults here: see "Patch semantics". */
export const reminderFields = z.object({
  title: z.string().trim().min(1),
  dueAt: dateTime.nullable().describe(
    "ISO-8601 date-time with offset, e.g. 2026-12-18T15:00:00+01:00. Convert relative times ('domani alle 15') with the current time, Europe/Rome. null = no date."
  ),
  notes: z.string(),
  recurrence: reminderRecurrence,
  categories: z.array(z.string())
    .describe("Complete list, including hashtags from the request. Replaces the current one. [] clears it."),
  list: z.string().trim().min(1).nullable().describe("Legacy category alias. null = clear."),
  projectSlug: z.string().min(1).nullable().describe("null = no project."),
  goalId: z.string().min(1).nullable().describe("Id from list_goals. null = no goal."),
});

export const reminderIdInput = z.object({ id: z.string().min(1) }).strict();

export const createReminderInput = reminderFields
  .partial()
  .required({ title: true })
  .extend({
    sourceMessageId: z.string().min(1).optional()
      .describe("Toro id (msg_...) of the incoming chat message it comes from. Keeps the sender and source."),
  })
  .strict();

export const proposeReminderInput = createReminderInput.omit({ goalId: true }).strict();

export const updateReminderInput = reminderFields.partial().merge(reminderIdInput).strict();

/** Both fields are optional: the operation decides which one wins. */
export const snoozeReminderInput = reminderIdInput
  .extend({
    minutes: z.number().int().min(1).max(525_600).optional(),
    until: dateTime.optional().describe("Moves it to this time. Wins over minutes."),
  })
  .strict();

/** The query string of GET /api/reminders, which the dashboard and the installed Android apps send. */
export const listRemindersQuery = z
  .object({
    status: z.enum(["open", "pending", "notified", "done", "cancelled", "deleted", "all"])
      .describe('Default "open". "deleted" and "cancelled" mean the same.'),
    category: z.string().describe("Exact category, case insensitive. Empty for uncategorized."),
    list: z.string().describe("Legacy category alias."),
    projectSlug: z.string().min(1),
    contactId: z.string().min(1).describe("Id from search_contacts. Only tasks from this contact, across platforms."),
    dueBefore: dateTime.describe("Only reminders due before this time, e.g. the end of today."),
    dated: z.boolean().describe("true = only with a date, false = only without."),
    q: z.string().describe("Text in the title, notes, categories or source, including sender names."),
    limit: z.number().int().min(1),
  })
  .partial()
  .strict();

// ---- list_reminders: docs/architecture/operations/list-reminders.md ----

const reminderStatus = z.enum(["pending", "notified", "done", "cancelled"]);

/** A reminder as docs/architecture/data-models/reminders.md describes it. Times are ISO-8601 for every caller. */
export const reminderSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    notes: z.string(),
    dueAt: dateTime.nullable(),
    status: reminderStatus,
    categories: z.array(z.string().min(1)),
    notifiedAt: dateTime.nullable(),
    completedAt: dateTime.nullable(),
    createdAt: dateTime,
    updatedAt: dateTime,
  })
  .strict();

export const reminderOutputs = { reminder_list: z.array(reminderSchema) } as const;

const timeFilter = z.object({ gte: dateTime, lt: dateTime }).partial().strict();
const nullableTimeFilter = timeFilter.extend({ isNull: z.boolean().optional() }).strict();
/** Every text contains an empty one. An empty id or label needs no such check: it is never found. */
const contained = z.string().trim().min(1);
const labels = z.array(z.string()).min(1).max(20);

/** Written out eight times in the schema that a model reads (see below), so each field is as short as it can be. */
const reminderConditions = z
  .object({
    id: z.string(),
    open: z.boolean(),
    status: z.array(reminderStatus).min(1).max(reminderStatus.options.length),
    text: contained,
    title: contained,
    notes: contained.nullable(),
    categories: z.object({ hasSome: labels, hasEvery: labels, isEmpty: z.boolean() }).partial().strict(),
    dueAt: nullableTimeFilter,
    notifiedAt: nullableTimeFilter,
    completedAt: nullableTimeFilter,
    createdAt: timeFilter,
    updatedAt: timeFilter,
  })
  .partial()
  .strict();

/*
 * AND contains OR, and OR contains NOT. Every combination can be written in this order, and the schema stays finite:
 * a recursive one reaches some models as "anything", and a deeper one triples in size at each level.
 */
const orItem = reminderConditions.extend({ NOT: reminderConditions.optional() }).strict();
const andItem = orItem.extend({ OR: z.array(orItem).min(1).max(20).optional() }).strict();
const reminderWhere = andItem.extend({ AND: z.array(andItem).min(1).max(20).optional() }).strict();

export const listRemindersInput = z
  .object({
    where: reminderWhere.describe(
      'Default {"open":true}. Your own where replaces it, so keep open:true unless closed ones count too. ' +
      "Fields side by side must all match, and so must every item of AND. OR: at least one item. NOT: its object does not match. " +
      "open = pending or notified. cancelled = deleted. title, notes: contain this text, notes null = empty. " +
      "text: in title, notes or a category. Case never counts. Times: ISO-8601 with offset, gte = from, lt = before. " +
      'Example: {"open":true,"categories":{"hasSome":["Books"]},"OR":[{"dueAt":{"lt":"2026-12-19T00:00:00+01:00"}},{"dueAt":{"isNull":true}}]}'
    ),
    orderBy: z
      .array(z.object({ field: reminderSchema.keyof(), direction: z.enum(["asc", "desc"]) }).strict())
      .min(1).max(8)
      .describe("The first item counts most. Empty values come last. categories: by first label. Default: dueAt asc, createdAt desc."),
    offset: z.number().int().min(0).max(100_000).describe("For the next page. Keep where and orderBy the same."),
    // A larger one is refused, not cut: the caller would skip rows with its next offset
    limit: z.number().int().min(1).max(200).describe("Default 50. If a result arrives cut, ask for less."),
    // Links to other domains. The reminder model has none, so they are not part of `where`
    projectSlug: z.string().min(1),
    contactId: z.string().min(1).describe("Id from search_contacts. Only reminders saved with this contact."),
  })
  .partial()
  .strict();

export type ReminderRecurrence = z.infer<typeof reminderRecurrence>;
export type ReminderIdInput = z.infer<typeof reminderIdInput>;
export type CreateReminderInput = z.infer<typeof createReminderInput>;
export type UpdateReminderInput = z.infer<typeof updateReminderInput>;
export type SnoozeReminderInput = z.infer<typeof snoozeReminderInput>;
export type ListRemindersInput = z.infer<typeof listRemindersInput>;
export type Reminder = z.infer<typeof reminderSchema>;
