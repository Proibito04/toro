import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CodexService } from "../services/codex.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import type { Note, NoteService, NoteStatusFilter } from "../services/note.service.js";

/**
 * REST API for Edoardo's notes: the same NoteService the MCP/brain tools and the phone sync use.
 *
 *   GET    /api/notes?status=active|deleted|all&notebook=&projectSlug=&tag=&q=&dated=true|false&limit=
 *   GET    /api/notes/:id
 *   POST   /api/notes            {title?, body?, tags?, notebook?, projectSlug?, date?}
 *   PATCH  /api/notes/:id        same fields; null clears notebook (default), projectSlug, date
 *   POST   /api/notes/:id/append {text}
 *   DELETE /api/notes/:id        (soft: POST /api/notes/:id/restore brings it back)
 *   GET    /api/notebooks
 */

export interface NoteRouteDeps {
  noteService: NoteService;
  notebooks?: NotebookCatalog;
  codexService: CodexService;
}

const badRequest = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

const noteFields = {
  title: z.string().optional(),
  body: z.string().optional(),
  tags: z.array(z.string()).optional(),
  notebook: z.string().nullable().optional(),
  projectSlug: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
};
const createSchema = z.object(noteFields);
const patchSchema = z.object(noteFields);
const appendSchema = z.object({ text: z.string().min(1) });
const listSchema = z.object({
  status: z.enum(["active", "deleted", "all"]).optional(),
  notebook: z.string().optional(),
  projectSlug: z.string().optional(),
  tag: z.string().optional(),
  q: z.string().optional(),
  dated: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw badRequest(result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  return result.data;
}

export function registerNoteRoutes(app: FastifyInstance, deps: NoteRouteDeps): void {
  const { noteService, notebooks, codexService } = deps;

  const projectIdOf = (slug: string | null | undefined): string | null | undefined => {
    if (slug === undefined) return undefined;
    if (slug === null || slug === "") return null;
    const project = codexService.getProjectBySlug(slug);
    if (!project) throw badRequest(`Unknown project: ${slug}`);
    return project.id;
  };
  const notebookSlugOf = async (notebook: string | null | undefined): Promise<string | null | undefined> => {
    if (notebook === undefined) return undefined;
    if (notebook === null || notebook.trim() === "") return null;
    return notebooks ? (await notebooks.resolve(notebook)).slug : notebook.trim();
  };
  const withNotebookName = (n: Note) => ({ ...n, notebookName: notebooks?.nameOf(n.notebookSlug) ?? n.notebookSlug ?? "Senza categoria" });

  app.get("/api/notes", async (req) => {
    const q = parse(listSchema, req.query);
    return noteService
      .list({
        status: (q.status ?? "active") as NoteStatusFilter,
        notebookSlug: await notebookSlugOf(q.notebook),
        projectId: projectIdOf(q.projectSlug) ?? undefined,
        tag: q.tag,
        query: q.q,
        dated: q.dated === undefined ? undefined : q.dated === "true",
        limit: q.limit,
      })
      .map(withNotebookName);
  });

  app.get("/api/notebooks", async () => (notebooks ? notebooks.notebooks() : noteService.notebooksInUse()));

  app.get<{ Params: { id: string } }>("/api/notes/:id", async (req) => withNotebookName(noteService.require(req.params.id)));

  app.post("/api/notes", async (req, reply) => {
    const body = parse(createSchema, req.body);
    const created = noteService.create({
      title: body.title,
      body: body.body,
      tags: body.tags,
      notebookSlug: (await notebookSlugOf(body.notebook)) ?? null,
      projectId: projectIdOf(body.projectSlug) ?? null,
      date: body.date ?? null,
      source: "api",
    });
    reply.code(201);
    return withNotebookName(created);
  });

  app.patch<{ Params: { id: string } }>("/api/notes/:id", async (req) => {
    const body = parse(patchSchema, req.body);
    return withNotebookName(
      noteService.update(req.params.id, {
        title: body.title,
        body: body.body,
        tags: body.tags,
        date: body.date,
        notebookSlug: await notebookSlugOf(body.notebook),
        projectId: projectIdOf(body.projectSlug),
      })
    );
  });

  app.post<{ Params: { id: string } }>("/api/notes/:id/append", async (req) => {
    const body = parse(appendSchema, req.body);
    return withNotebookName(noteService.append(req.params.id, body.text));
  });

  app.delete<{ Params: { id: string } }>("/api/notes/:id", async (req) => withNotebookName(noteService.delete(req.params.id)));

  app.post<{ Params: { id: string } }>("/api/notes/:id/restore", async (req) => withNotebookName(noteService.restore(req.params.id)));
}
