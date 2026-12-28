import { z } from "zod";
import { appendToNoteInput, createNoteInput, listNotesInput, noteIdInput, updateNoteInput } from "../contracts/note.js";
import type { CodexService } from "../services/codex.service.js";
import { noteDisplayTitle, type Note, type NoteService } from "../services/note.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import { clip } from "../utils/text.js";
import { defineOperation } from "./define.js";
import { projectReferences } from "./projects.js";

export interface NoteOperationDeps {
  noteService: NoteService;
  notebooks?: NotebookCatalog;
  codexService: Pick<CodexService, "getProjectBySlug" | "getProjectById">;
}

export type NoteOperations = ReturnType<typeof createNoteOperations>;

type NamedNote = Note & { notebookName: string };

const EXCERPT_CHARS = 400;
const noInput = z.object({}).strict();

/** Called once, by createCore. */
export function createNoteOperations(deps: NoteOperationDeps) {
  const { noteService, notebooks, codexService } = deps;
  const category = "notes" as const;

  // ---- References: absent stays absent, null clears, unknown is an error (O7) ----
  const { projectId, scopedProjectId, newProjectId } = projectReferences(codexService, noteService);
  /** A notebook is an older name for a tag. Any name is valid: there is nothing that it must match. */
  const notebookSlug = async (notebook: string | null | undefined) => {
    if (notebook === undefined) return undefined;
    if (!notebook?.trim()) return null;
    return notebooks ? (await notebooks.resolve(notebook)).slug : notebook.trim();
  };

  const named = (n: Note): NamedNote =>
    ({ ...n, notebookName: notebooks?.nameOf(n.notebookSlug) ?? n.notebookSlug ?? "Senza categoria" });

  // ---- What a model sees ----
  const presentFull = (n: NamedNote) => ({
    id: n.id,
    title: noteDisplayTitle(n),
    body: n.body,
    ...(n.tags.length ? { tags: n.tags } : {}),
    notebook: n.notebookName,
    ...(n.date ? { date: n.date } : {}),
    ...(n.projectId ? { project: codexService.getProjectById(n.projectId)?.slug ?? n.projectId } : {}),
    ...(n.source !== "me" ? { source: n.sourceLabel ?? n.source } : {}),
    ...(n.status !== "active" ? { status: n.status } : {}),
    updatedAt: n.updatedAt,
  });
  /** Long bodies are cut to an excerpt. get_note returns the whole text. */
  const present = (n: NamedNote) => {
    const { id, title, body, ...rest } = presentFull(n);
    if (body.length <= EXCERPT_CHARS) return { id, title, body, ...rest };
    return { id, title, body: clip(body, EXCERPT_CHARS, { append: "ellipsis" }), truncated: true, ...rest };
  };

  return {
    list: defineOperation({
      name: "list_notes",
      kind: "read",
      description:
        "List or search Edoardo's notes (his own notebook, also on his phone's notes app), newest first; with q, best matches first (full-text over title, body and tags). Bodies are cut to an excerpt: use get_note for the whole text. In project mode, defaults to the active project's notes.",
      input: listNotesInput,
      http: { method: "GET", path: "/api/notes" },
      tool: { category, present: (notes: NamedNote[]) => notes.map(present) },
      run: async ({ notebook, projectSlug, q, limit, ...filter }, ctx) =>
        noteService
          .list({
            ...filter,
            notebookSlug: await notebookSlug(notebook),
            projectId: scopedProjectId(projectSlug, ctx) ?? undefined,
            query: q,
            // The dashboard shows up to 500 notes. A model's context cannot
            limit: ctx.forModel ? Math.min(limit ?? 30, 200) : limit,
          })
          .map(named),
    }),

    get: defineOperation({
      name: "get_note",
      kind: "read",
      description: "Read one of Edoardo's notes in full (id from list_notes).",
      input: noteIdInput,
      http: { method: "GET", path: "/api/notes/:id" },
      tool: { category, present: presentFull },
      run: ({ id }) => named(noteService.require(id)),
    }),

    notebooks: defineOperation({
      name: "list_notebooks",
      kind: "read",
      description: "Note categories with counts on the single calendar.",
      input: noInput,
      http: { method: "GET", path: "/api/notebooks" },
      tool: { category },
      run: async () => (notebooks ? await notebooks.notebooks() : noteService.notebooksInUse()),
    }),

    create: defineOperation({
      name: "create_note",
      kind: "safe_write",
      description:
        "Write a note in Edoardo's notebook (synced to his phone's notes app) when he asks to note something down ('prendi nota', 'segnati', 'scrivi una nota'). Needs a title or a body; Markdown is fine. Facts Toro should remember about him go to save_memory instead; things to do go to create_reminder.",
      input: createNoteInput,
      http: { method: "POST", path: "/api/notes", status: 201 },
      tool: { category, present },
      run: async ({ projectSlug, notebook, ...fields }, ctx) =>
        named(noteService.create({
          ...fields,
          notebookSlug: await notebookSlug(notebook),
          projectId: newProjectId(projectSlug, ctx),
          source: ctx.source === "api" || ctx.source === "mcp" ? ctx.source : "me",
          sourceConversationId: ctx.conversationId ?? null,
        })),
    }),

    update: defineOperation({
      name: "update_note",
      kind: "safe_write",
      description:
        "Change a note. Send only the fields to change: title, body (replaces the whole text: read it with get_note first), tags (replace the list), notebook, projectSlug (null = none, unless a tag is the slug of a project) or date (null removes it). To add a line, use append_to_note.",
      input: updateNoteInput,
      http: { method: "PATCH", path: "/api/notes/:id" },
      tool: { category, present },
      run: async ({ id, projectSlug, notebook, ...patch }) =>
        named(noteService.update(id, {
          ...patch,
          notebookSlug: await notebookSlug(notebook),
          projectId: projectId(projectSlug),
        })),
    }),

    append: defineOperation({
      name: "append_to_note",
      kind: "safe_write",
      description: "Add text at the end of a note, on a new line (e.g. 'aggiungi il latte alla lista della spesa'). Find the note with list_notes first.",
      input: appendToNoteInput,
      http: { method: "POST", path: "/api/notes/:id/append" },
      tool: { category, present },
      run: ({ id, text }) => named(noteService.append(id, text)),
    }),

    delete: defineOperation({
      name: "delete_note",
      kind: "safe_write",
      description: "Delete a note (also from the phone). restore_note brings it back.",
      input: noteIdInput,
      http: { method: "DELETE", path: "/api/notes/:id" },
      tool: { category, present },
      run: ({ id }) => named(noteService.delete(id)),
    }),

    restore: defineOperation({
      name: "restore_note",
      kind: "safe_write",
      description: "Bring back a deleted note (see list_notes with status=deleted).",
      input: noteIdInput,
      http: { method: "POST", path: "/api/notes/:id/restore" },
      tool: { category, present },
      run: ({ id }) => named(noteService.restore(id)),
    }),
  };
}
