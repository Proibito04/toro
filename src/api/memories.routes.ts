import type { FastifyInstance } from "fastify";
import type { MemoryCategory } from "../services/memory.service.js";
import { resolveProjectId } from "./project-id.js";
import type { ApiServerDeps } from "./server.js";

export function registerMemoryRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  const projectIdOf = (slug: string | null | undefined) => resolveProjectId(deps.codexService, slug);

  // ---- Memories ----
  app.get<{
    Querystring: { category?: string; projectSlug?: string; pinnedOnly?: string; limit?: string };
  }>("/api/memories", async (req) => {
    const projectId = projectIdOf(req.query.projectSlug) ?? undefined;
    return deps.memoryService.listMemories({
      category: req.query.category,
      projectId,
      pinnedOnly: req.query.pinnedOnly === "true",
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
  });

  app.get<{ Querystring: { q: string; projectSlug?: string; limit?: string } }>(
    "/api/memories/search",
    async (req) => {
      const projectId = projectIdOf(req.query.projectSlug) ?? undefined;
      return deps.memoryService.searchMemories(req.query.q ?? "", {
        projectId,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
    }
  );

  app.post<{
    Body: {
      title: string;
      content: string;
      category?: MemoryCategory;
      tags?: string[];
      projectSlug?: string;
      pinned?: boolean;
    };
  }>("/api/memories", async (req) => {
    const projectId = projectIdOf(req.body.projectSlug) ?? null;
    return deps.memoryService.saveMemory({
      title: req.body.title,
      content: req.body.content,
      category: req.body.category,
      tags: req.body.tags,
      projectId,
      pinned: req.body.pinned,
    });
  });

  app.delete<{ Params: { id: string } }>("/api/memories/:id", async (req) => ({
    deleted: deps.memoryService.deleteMemory(req.params.id),
  }));
}
