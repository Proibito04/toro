import type { ApprovalService } from "../services/approval.service.js";
import { answers, identifier, message, proposeThread, requestId, startInput } from "../tools/t3.inputs.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { T3_THREAD_STATUSES, type T3Service } from "../services/t3/t3.service.js";

/**
 * REST API for T3 Code, through the same T3Service as the MCP tools.
 *
 *   GET  /api/t3/status
 *   GET  /api/t3/projects                  projects of both apps, joined by folder
 *   POST /api/t3/projects/:slug/link       adds the Toro project's folder to T3
 *   GET  /api/t3/threads?projectSlug=&status=running,waiting&title=&limit=&cursor=
 *   GET  /api/t3/threads/:id?limit=&before=
 */
const listQuery = z.object({
  projectSlug: z.string().min(1).optional(),
  status: z.string().transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)).pipe(z.array(z.enum(T3_THREAD_STATUSES)).max(10)).optional(),
  title: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.coerce.number().int().min(0).optional(),
});
const readQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.coerce.number().int().min(0).optional(),
});

export function registerT3Routes(app: FastifyInstance, t3: T3Service, approvals?: ApprovalService): void {
  app.get("/api/t3/models", (req) => t3.listModels(z.object({ search: identifier.optional() }).parse(req.query).search));

  app.post("/api/t3/threads", (req) => t3.startThread({ ...startInput.parse(req.body), origin: "api" }));
  app.post("/api/t3/proposals", async (req) =>
    proposeThread(t3, approvals, { ...startInput.parse(req.body), origin: "api" })
  );

  type Thread = { Params: { id: string } };
  app.post<Thread>("/api/t3/threads/:id/messages", (req) => {
    const body = z.object({ message, clientRequestId: requestId.optional() }).strict().parse(req.body);
    return t3.sendMessage(req.params.id, body.message, body.clientRequestId);
  });
  app.post<Thread>("/api/t3/threads/:id/stop", (req) => t3.stopThread(req.params.id));
  app.get<Thread>("/api/t3/threads/:id/questions", (req) => t3.listQuestions(req.params.id));
  app.post<{ Params: { id: string; requestId: string } }>("/api/t3/threads/:id/questions/:requestId/answer", (req) =>
    t3.answerQuestion(req.params.id, req.params.requestId, z.object({ answers }).strict().parse(req.body).answers)
  );

  app.get("/api/t3/status", async () => (await t3.status()) ?? { url: t3.url, signedIn: false });

  app.get("/api/t3/projects", () => t3.listProjects());

  app.post<{ Params: { slug: string } }>("/api/t3/projects/:slug/link", (req) => t3.linkProject(req.params.slug));

  app.get("/api/t3/threads", (req) => {
    const { status, ...filter } = listQuery.parse(req.query);
    return t3.listThreads({ ...filter, statuses: status });
  });

  app.get<{ Params: { id: string } }>("/api/t3/threads/:id", (req) => t3.getThread(req.params.id, readQuery.parse(req.query)));
}
