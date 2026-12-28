import type { FastifyInstance } from "fastify";
import type { AiProvider } from "../providers/ai-provider.js";
import { hasOwnerKey } from "./api-key.js";
import type { ApiServerDeps } from "./server.js";

export function registerStatusRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- Health ----
  // The CLI provider launches a process per check. Share overlapping probes
  // without caching stale status or sharing request-specific permissions.
  let probe: ReturnType<AiProvider["healthCheck"]> | undefined;
  app.get("/health", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    probe ??= deps.aiProvider.healthCheck()
      .catch(() => ({ ok: false, details: "Health check failed" }))
      .finally(() => { probe = undefined; });
    const aiHealth = await probe;
    const owner = hasOwnerKey(req, deps.config.TORO_API_KEY);
    return {
      ok: true,
      service: "toro",
      aiProvider: {
        name: deps.aiProvider.name, ok: aiHealth.ok,
        details: owner ? aiHealth.details : aiHealth.ok ? "Provider available" : "Provider unavailable",
      },
      oauthEnabled: Boolean(deps.oauthService && deps.oauthService.isEnabled()),
      telegramUserConnected: deps.telegramUserService?.isConnected() ?? false,
      whatsappConnected: deps.whatsappService?.isConnected() ?? false,
      projectsCount: deps.codexService.listProjects().length,
      emailAccountsCount: deps.emailService.listAccounts().length,
      nativeToolsCount: deps.toolRegistry.listTools().length,
      externalMcpToolsCount: deps.toolRegistry.listExternalTools().length,
      externalMcpServers: (deps.mcpHub?.listServers() ?? []).map(server =>
        owner || !server.error ? server : { ...server, error: "Connection failed" }),
      activeJobsCount: deps.jobTracker?.listActive().length ?? 0,
    };
  });

  // ---- Active & Recent Jobs ----
  app.get("/api/jobs", async () => {
    return {
      active: deps.jobTracker?.listActive() ?? [],
      recent: deps.jobTracker?.listRecent(10) ?? [],
    };
  });

  app.post<{ Params: { id: string } }>("/api/jobs/:id/cancel", async (req, reply) => {
    if (!deps.jobTracker) {
      return reply.code(404).send({ ok: false, error: "Job tracker not enabled" });
    }
    const res = deps.jobTracker.cancelJob(req.params.id);
    if (!res.ok) {
      return reply.code(400).send({ ok: false, error: res.reason ?? "Could not cancel job" });
    }
    return { ok: true, job: res.job };
  });
}
