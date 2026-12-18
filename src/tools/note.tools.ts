import { z } from "zod";
import type { CodexService } from "../services/codex.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import { noteDisplayTitle, type Note, type NoteService, type NoteSource, type NoteStatusFilter } from "../services/note.service.js";
import { defineTool, type ToolDefinition } from "./define.js";
import type { ToolExecutionContext } from "./registry.js";

/**
 * Note tools for the Telegram brain and MCP clients. They call the same NoteService as the
 * REST API and the phone sync, so every path behaves the same and every change reaches the phone.
 */

export interface NoteToolServices {
  noteService: NoteService;
  notebooks?: NotebookCatalog;
  codexService: CodexService;
}

const EXCERPT_CHARS = 400;
const DATE =
  "Journal date: YYYY-MM-DD, or ISO-8601 date-time with offset. Convert relative dates ('oggi', 'ieri') with the current time, Europe/Rome. Omit for a plain note.";

function sourceOf(ctx: ToolExecutionContext): NoteSource {
  return ctx.source === "mcp" ? "mcp" : ctx.source === "api" ? "api" : "me";
}

export function buildNoteTools(services: NoteToolServices): ToolDefinition[] {
  const { noteService, notebooks, codexService } = services;

  const notebookName = (slug: string | null) => notebooks?.nameOf(slug) ?? slug ?? "Senza categoria";
  const view = (n: Note, full: boolean) => {
    const truncated = !full && n.body.length > EXCERPT_CHARS;
    return {
      id: n.id,
      title: noteDisplayTitle(n),
      body: truncated ? `${n.body.slice(0, EXCERPT_CHARS)}…` : n.body,
      ...(truncated ? { truncated: true } : {}),
      ...(n.tags.length ? { tags: n.tags } : {}),
      notebook: notebookName(n.notebookSlug),
      ...(n.date ? { date: n.date } : {}),
      ...(n.projectId ? { project: codexService.getProjectById(n.projectId)?.slug ?? n.projectId } : {}),
      ...(n.source !== "me" ? { source: n.sourceLabel ?? n.source } : {}),
      ...(n.status !== "active" ? { status: n.status } : {}),
      updatedAt: n.updatedAt,
    };
  };

  const projectIdOf = (slug: string | undefined, ctx: ToolExecutionContext): string | undefined => {
    if (slug) {
      const project = codexService.getProjectBySlug(slug);
      if (!project) throw new Error(`Unknown project: ${slug}`);
      return project.id;
    }
    return ctx.projectScope?.id;
  };

  const notebookSlugOf = async (notebook: string | undefined): Promise<string | null | undefined> => {
    if (notebook === undefined) return undefined;
    if (!notebooks) return notebook.trim() || null;
    return (await notebooks.resolve(notebook)).slug;
  };

  return [
    defineTool({
      name: "list_notes",
      category: "notes",
      kind: "read",
      description:
        "List or search Edoardo's notes (his own notebook, also on his phone's notes app), newest first; with query, best matches first (full-text over title, body and tags). Bodies are cut to an excerpt: use get_note for the whole text. In project mode, defaults to the active project's notes.",
      shape: {
        query: z.string().optional().describe("Words to search for"),
        notebook: z.string().optional().describe("Legacy category alias, prefer tag"),
        tag: z.string().optional(),
        project_slug: z.string().optional(),
        dated: z.boolean().optional().describe("true = only journal entries (with a date), false = only plain notes"),
        status: z.enum(["active", "deleted", "all"]).optional().describe("Default active; deleted = the ones restore_note can bring back"),
        limit: z.number().int().min(1).max(200).optional(),
      },
      execute: async (args, ctx) =>
        noteService
          .list({
            status: (args.status ?? "active") as NoteStatusFilter,
            notebookSlug: await notebookSlugOf(args.notebook),
            projectId: projectIdOf(args.project_slug, ctx),
            tag: args.tag,
            query: args.query,
            dated: args.dated,
            limit: args.limit ?? 30,
          })
          .map((n) => view(n, false)),
    }),

    defineTool({
      name: "get_note",
      category: "notes",
      kind: "read",
      description: "Read one of Edoardo's notes in full (id from list_notes).",
      shape: { note_id: z.string().min(1) },
      execute: async (args) => view(noteService.require(args.note_id), true),
    }),

    defineTool({
      name: "list_notebooks",
      category: "notes",
      kind: "read",
      description: "Note categories with counts on the single calendar.",
      shape: {},
      execute: async () => (notebooks ? notebooks.notebooks() : noteService.notebooksInUse()),
    }),

    defineTool({
      name: "create_note",
      category: "notes",
      kind: "safe_write",
      description:
        "Write a note in Edoardo's notebook (synced to his phone's notes app) when he asks to note something down ('prendi nota', 'segnati', 'scrivi una nota'). Needs a title or a body; Markdown is fine. Facts Toro should remember about him go to save_memory instead; things to do go to create_reminder.",
      shape: {
        title: z.string().optional(),
        body: z.string().optional(),
        tags: z.array(z.string()).optional().describe("Categories on the shared calendar"),
        notebook: z.string().optional().describe("Legacy category alias. Use tags to set multiple categories."),
        project_slug: z.string().optional(),
        date: z.string().optional().describe(DATE),
      },
      execute: async (args, ctx) =>
        view(
          noteService.create({
            title: args.title,
            body: args.body,
            tags: args.tags,
            notebookSlug: (await notebookSlugOf(args.notebook)) ?? null,
            projectId: projectIdOf(args.project_slug, ctx) ?? null,
            date: args.date ?? null,
            source: sourceOf(ctx),
            sourceConversationId: ctx.conversationId ?? null,
          }),
          false
        ),
    }),

    defineTool({
      name: "update_note",
      category: "notes",
      kind: "safe_write",
      description:
        "Change a note: title, body (replaces the whole text: read it with get_note first), tags (replace the list), notebook, project (null = none) or date (null removes it). To add a line, use append_to_note.",
      shape: {
        note_id: z.string().min(1),
        title: z.string().optional(),
        body: z.string().optional(),
        tags: z.array(z.string()).optional().describe("Categories on the shared calendar"),
        notebook: z.string().optional(),
        project_slug: z.string().nullable().optional(),
        date: z.string().nullable().optional().describe(DATE),
      },
      execute: async (args) =>
        view(
          noteService.update(args.note_id, {
            title: args.title,
            body: args.body,
            tags: args.tags,
            date: args.date,
            notebookSlug: await notebookSlugOf(args.notebook),
            projectId:
              args.project_slug === undefined
                ? undefined
                : args.project_slug === null
                  ? null
                  : (() => {
                      const project = codexService.getProjectBySlug(args.project_slug!);
                      if (!project) throw new Error(`Unknown project: ${args.project_slug}`);
                      return project.id;
                    })(),
          }),
          false
        ),
    }),

    defineTool({
      name: "append_to_note",
      category: "notes",
      kind: "safe_write",
      description: "Add text at the end of a note, on a new line (e.g. 'aggiungi il latte alla lista della spesa'). Find the note with list_notes first.",
      shape: {
        note_id: z.string().min(1),
        text: z.string().min(1),
      },
      execute: async (args) => view(noteService.append(args.note_id, args.text), false),
    }),

    defineTool({
      name: "delete_note",
      category: "notes",
      kind: "safe_write",
      description: "Delete a note (also from the phone). restore_note brings it back.",
      shape: { note_id: z.string().min(1) },
      execute: async (args) => view(noteService.delete(args.note_id), false),
    }),

    defineTool({
      name: "restore_note",
      category: "notes",
      kind: "safe_write",
      description: "Bring back a deleted note (see list_notes with status=deleted).",
      shape: { note_id: z.string().min(1) },
      execute: async (args) => view(noteService.restore(args.note_id), false),
    }),
  ];
}
