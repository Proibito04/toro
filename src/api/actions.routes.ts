import type { FastifyInstance } from "fastify";
import { isAutomationAction } from "../tools/automations.js";
import { hasOwnerKey } from "./api-key.js";
import type { ApiServerDeps } from "./server.js";

export function registerActionRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- Pending Actions / Permissions ----
  app.get("/api/actions/pending", async (req) => {
    const owner = hasOwnerKey(req, deps.config.TORO_API_KEY);
    return deps.approvalService.listPendingActions().filter(row => owner || !isAutomationAction(row));
  });

  app.post<{ Params: { id: string } }>("/api/actions/:id/approve", async (req) =>
    deps.approvalService.approveAction(req.params.id)
  );

  app.post<{ Params: { id: string } }>("/api/actions/:id/reject", async (req) => {
    const act = deps.approvalService.rejectAction(req.params.id);
    if (!act) throw Object.assign(new Error("Action not found"), { statusCode: 404 });
    return act;
  });

  app.post<{ Params: { groupId: string } }>("/api/actions/groups/:groupId/approve", async (req) =>
    deps.approvalService.approveGroup(req.params.groupId)
  );

  app.post<{ Params: { groupId: string } }>("/api/actions/groups/:groupId/reject", async (req) => ({
    rejectedCount: deps.approvalService.rejectGroup(req.params.groupId),
  }));
}
