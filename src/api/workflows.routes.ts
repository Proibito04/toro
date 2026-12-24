import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from "fastify";
import { AutomationConflictError, AutomationNotFoundError } from "../automations/store.js";
import { WorkflowStudioError, type WorkflowStudio } from "../automations/workflow/studio.js";
import type { Logger } from "../utils/logger.js";

function publicError(error: unknown) {
  if (error instanceof WorkflowStudioError) return error;
  if (error instanceof AutomationConflictError) return { statusCode: 409, message: "The workflow changed. Reload and review it again." };
  if (error instanceof AutomationNotFoundError) return { statusCode: 404, message: "Workflow not found." };
  // Parsing and authorization failures can include arbitrary request fragments.
  if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" &&
      error.statusCode >= 400 && error.statusCode < 500) {
    return { statusCode: error.statusCode, message: "Workflow request rejected." };
  }
  return { statusCode: 500, message: "Workflow service failed." };
}

export function registerWorkflowRoutes(
  app: FastifyInstance,
  studio: WorkflowStudio,
  options: { requireOwner: onRequestAsyncHookHandler; logger: Logger },
): void {
  const base = "/api/automations/workflows";
  const guarded = {
    onRequest: [
      async (_req: FastifyRequest, reply: FastifyReply) => { reply.header("Cache-Control", "no-store"); },
      options.requireOwner,
    ],
    errorHandler(error: unknown, req: FastifyRequest, reply: FastifyReply) {
      const { statusCode, message } = publicError(error);
      options.logger.warn({ statusCode, route: req.routeOptions.url }, "Workflow request failed");
      void reply.code(statusCode).header("Cache-Control", "no-store").send({ error: message });
    },
  };
  type Item = { Params: { id: string } };
  app.get(`${base}/catalog`, guarded, async () => studio.catalog());
  app.get(`${base}/drafts`, guarded, async () => studio.list());
  app.get<Item>(`${base}/drafts/:id`, guarded, async (req) => studio.get(req.params.id));
  app.post(`${base}/drafts`, guarded, async (req) => studio.save(req.body));
  app.post<Item>(`${base}/drafts/:id/discard`, guarded, async (req) => studio.discard(req.params.id, req.body));
  app.post(`${base}/assist`, guarded, async (req) => studio.assist(req.body));
  app.post(`${base}/validate`, guarded, async (req) => studio.validate(req.body));
  app.post<Item>(`${base}/drafts/:id/simulate`, guarded, async (req) => studio.simulate(req.params.id, req.body));
  app.post<Item>(`${base}/drafts/:id/publish`, guarded, async (req) => studio.publish(req.params.id, req.body));
  app.get<{ Params: { automationId: string } }>(`${base}/:automationId/versions`, guarded, async (req) =>
    studio.versions(req.params.automationId));
}
