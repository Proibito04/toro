import type { FastifyInstance } from "fastify";
import type { CodexSandboxMode } from "../services/codex.service.js";
import type { ApiServerDeps } from "./server.js";

export function registerCodexRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- Codex Sessions ----
  app.get<{ Querystring: { projectSlug?: string; limit?: string } }>(
    "/api/codex/sessions",
    async (req) =>
      deps.codexService.listSharedSessions({
        projectSlug: req.query.projectSlug,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      })
  );

  app.post<{
    Body: {
      projectSlug?: string;
      cwd?: string;
      prompt: string;
      title?: string;
      sandboxMode?: CodexSandboxMode;
      useWorktree?: boolean;
      model?: string;
    };
  }>("/api/codex/sessions", async (req) => deps.codexService.startSession(req.body));

  app.get<{ Params: { id: string } }>("/api/codex/sessions/:id", async (req) => {
    const data = await deps.codexService.getSessionWithRuns(req.params.id);
    if (!data) throw Object.assign(new Error("Codex session not found"), { statusCode: 404 });
    return data;
  });

  app.post<{ Params: { id: string }; Body: { prompt: string; model?: string } }>(
    "/api/codex/sessions/:id/message",
    async (req) =>
      deps.codexService.continueSession({
        sessionId: req.params.id,
        prompt: req.body.prompt,
        model: req.body.model,
      })
  );

  app.post<{ Params: { id: string } }>("/api/codex/sessions/:id/cancel", async (req) => ({
    cancelled: await deps.codexService.cancelSession(req.params.id),
  }));
}
