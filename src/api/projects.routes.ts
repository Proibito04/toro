import type { FastifyInstance } from "fastify";
import type { CodexSandboxMode } from "../services/codex.service.js";
import type { ApiServerDeps } from "./server.js";

export function registerProjectRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- Projects & Chat Links ----
  app.get("/api/projects", async () => deps.codexService.listProjects());

  app.post<{
    Body: {
      slug: string;
      name?: string;
      rootPath: string;
      description?: string;
      defaultSandbox?: CodexSandboxMode;
      defaultWorktree?: boolean;
    };
  }>("/api/projects", async (req) => deps.codexService.registerProject(req.body));

  app.delete<{ Params: { slug: string } }>("/api/projects/:slug", async (req) => ({
    deleted: deps.codexService.removeProject(req.params.slug),
  }));

  app.get<{ Params: { slug: string } }>("/api/projects/:slug/links", async (req) => {
    const project = deps.codexService.getProjectBySlug(req.params.slug);
    if (!project) throw Object.assign(new Error("Project not found"), { statusCode: 404 });
    return deps.conversationService.listProjectLinks(project.id);
  });

  app.post<{
    Params: { slug: string };
    Body: {
      conversationId?: string;
      externalChatId?: string;
      autoTriage?: boolean;
      triageInstructions?: string;
    };
  }>("/api/projects/:slug/links", async (req) => {
    const project = deps.codexService.getProjectBySlug(req.params.slug);
    if (!project) throw Object.assign(new Error("Project not found"), { statusCode: 404 });

    let conv = req.body.conversationId
      ? deps.conversationService.getConversationById(req.body.conversationId)
      : null;
    if (!conv && req.body.externalChatId) {
      conv = deps.conversationService.getOrCreateConversation({
        source: "telegram_user",
        externalId: req.body.externalChatId,
        chatType: "group",
        title: req.body.externalChatId,
      });
    }
    if (!conv) {
      throw Object.assign(new Error("Provide conversationId or externalChatId"), {
        statusCode: 400,
      });
    }

    return deps.conversationService.linkConversationToProject({
      projectId: project.id,
      conversationId: conv.id,
      autoTriage: req.body.autoTriage ?? true,
      triageInstructions: req.body.triageInstructions ?? null,
    });
  });

  app.delete<{ Params: { linkId: string } }>("/api/links/:linkId", async (req) => ({
    deleted: deps.conversationService.unlinkProjectLink(req.params.linkId),
  }));
}
