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

export const listRemindersInput = z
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

export type ReminderRecurrence = z.infer<typeof reminderRecurrence>;
export type ReminderIdInput = z.infer<typeof reminderIdInput>;
export type CreateReminderInput = z.infer<typeof createReminderInput>;
export type UpdateReminderInput = z.infer<typeof updateReminderInput>;
export type SnoozeReminderInput = z.infer<typeof snoozeReminderInput>;
