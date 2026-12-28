import { z } from "zod";

export const noteStatusFilter = z.enum(["active", "deleted", "all"]);
/** A calendar day, or a date-time with offset. */
const noteDate = z.union([z.string().datetime({ offset: true }), z.string().date()]);

/** Every field a caller may write. No defaults here: see "Patch semantics". */
export const noteFields = z.object({
  // Either one may be empty, but not both: NoteService decides
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string())
    .describe("Categories on the shared calendar. Complete list: replaces the current one. [] clears it. If exactly one of them is the slug of a project, the note belongs to that project, unless projectSlug names another."),
  notebook: z.string().trim().min(1).nullable()
    .describe("Legacy category alias. Use tags to set multiple categories. null = clear."),
  projectSlug: z.string().min(1).nullable().describe(
    "null = no project, but a tag that is the slug of a project still selects it. Only for a new note in project mode: absent = the active project, and null is refused."
  ),
  date: noteDate.nullable().describe(
    "Journal date: YYYY-MM-DD, or ISO-8601 date-time with offset. Convert relative dates ('oggi', 'ieri') with the current time, Europe/Rome. Omit for a plain note. null = no date."
  ),
});

/** An empty ID is one that does not exist: `/api/notes/` has one, and NoteService answers with a 404. */
export const noteIdInput = z.object({ id: z.string() }).strict();

export const createNoteInput = noteFields.partial().strict();

export const updateNoteInput = noteFields.partial().merge(noteIdInput).strict();

export const appendToNoteInput = noteIdInput.extend({ text: z.string().min(1) }).strict();

export const listNotesInput = z
  .object({
    status: noteStatusFilter.describe("Default active; deleted = the ones restore_note can bring back"),
    q: z.string().describe("Words to search for"),
    notebook: z.string().describe("Legacy category alias, prefer tag. Empty for uncategorized."),
    tag: z.string(),
    projectSlug: z.string().min(1),
    dated: z.boolean().describe("true = only journal entries (with a date), false = only plain notes"),
    limit: z.number().int().min(1).max(500),
  })
  .partial()
  .strict();

export type NoteStatusFilter = z.infer<typeof noteStatusFilter>;
export type NoteIdInput = z.infer<typeof noteIdInput>;
export type CreateNoteInput = z.infer<typeof createNoteInput>;
export type UpdateNoteInput = z.infer<typeof updateNoteInput>;
export type AppendToNoteInput = z.infer<typeof appendToNoteInput>;
