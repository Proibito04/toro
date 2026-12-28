import type { FastifyInstance } from "fastify";
import type { GoalPriority, GoalStatus } from "../services/memory.service.js";
import { resolveProjectId } from "./project-id.js";
import type { ApiServerDeps } from "./server.js";

export function registerGoalRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  const projectIdOf = (slug: string | null | undefined) => resolveProjectId(deps.codexService, slug);

  // ---- Goals ----
  app.get<{ Querystring: { status?: GoalStatus; projectSlug?: string; limit?: string } }>(
    "/api/goals",
    async (req) => {
      const projectId = projectIdOf(req.query.projectSlug) ?? undefined;
      return deps.memoryService.listGoals({
        status: req.query.status,
        projectId,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
    }
  );

  app.post<{
    Body: {
      title: string;
      description?: string;
      priority?: GoalPriority;
      targetDate?: string;
      projectSlug?: string;
    };
  }>("/api/goals", async (req) => {
    const projectId = projectIdOf(req.body.projectSlug) ?? null;
    return deps.memoryService.createGoal({
      title: req.body.title,
      description: req.body.description,
      priority: req.body.priority,
      targetDate: req.body.targetDate ?? null,
      projectId,
    });
  });

  app.patch<{
    Params: { id: string };
    Body: {
      title?: string;
      description?: string;
      status?: GoalStatus;
      priority?: GoalPriority;
      targetDate?: string | null;
      progressNotes?: string;
    };
  }>("/api/goals/:id", async (req) => {
    const updated = deps.memoryService.updateGoal(req.params.id, req.body ?? {});
    if (!updated) throw Object.assign(new Error("Goal not found"), { statusCode: 404 });
    return updated;
  });
}
