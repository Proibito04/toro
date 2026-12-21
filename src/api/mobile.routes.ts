import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ToroDatabase } from "../db/client.js";
import type { AttachmentService } from "../services/attachment.service.js";
import type { AttentionService } from "../services/attention.service.js";
import type { ImportanceRulesStore } from "../services/importance-rules.js";
import type { LinkService } from "../services/link.service.js";
import type { ProjectModeService } from "../services/project-mode.service.js";
import type { TriageService } from "../services/triage.service.js";
import { describeMonitoredChats, TriageQueueStore } from "../services/triage-queue.js";
import { registerAlertRoutes } from "./mobile-alerts.routes.js";
import { registerChatRoutes } from "./mobile-chat.routes.js";
import { registerMobileReminderRoutes } from "./mobile-reminders.routes.js";
import { attachmentScope, mobileError, MobileReceipts, requireProject, requireService } from "./mobile-support.js";
import type { ApiServerDeps } from "./server.js";

declare module "./server.js" {
  interface ApiServerDeps {
    database?: ToroDatabase;
    projectModeService?: ProjectModeService;
    attachmentService?: AttachmentService;
    attentionService?: AttentionService;
    triageService?: TriageService;
    importanceRules?: ImportanceRulesStore;
    linkService?: LinkService;
  }
}

async function activeModels(deps: ApiServerDeps) {
  const { config, toolRegistry } = deps;
  const dir = config.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const toml = await fs.readFile(path.join(dir, "config.toml"), "utf8").catch(() => "");
  const model = toml.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? "Predefinito";
  const effort = toml.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1] ?? "Predefinito";
  return {
    brainModel: config.CODEX_BRAIN_MODEL ?? model,
    brainEffort: config.CODEX_BRAIN_REASONING_EFFORT,
    workModel: config.CODEX_WORK_MODEL ?? model,
    workEffort: effort,
    sandbox: config.CODEX_DEFAULT_SANDBOX,
    tools: [
      ...toolRegistry.listTools().filter((tool) => !tool.hideFromBrain).map((tool) => tool.name),
      ...toolRegistry.listExternalTools().map((tool) => tool.fullName),
    ].sort(),
  };
}

export function registerMobileRoutes(app: FastifyInstance, deps: ApiServerDeps) {
  const receipts = new MobileReceipts(deps.database);
  registerChatRoutes(app, deps, receipts);
  registerAlertRoutes(app, deps);
  registerMobileReminderRoutes(app, deps, receipts);

  app.get("/api/mobile/briefing", async () => ({
    reminders: deps.memoryService.reminders.list({ status: "open", limit: 8 }),
    goals: deps.memoryService.listGoals({ status: "active", limit: 8 }),
    emails: deps.emailService.listBriefingEmails(),
    sessions: await deps.codexService.listSharedSessions({ limit: 5 }),
  }));

  app.get("/api/mobile/models", async () => activeModels(deps));
  app.get("/api/mobile/projects", async () => requireService(deps.projectModeService).listOptions());
  app.post("/api/mobile/projects/resolve", async (req) => {
    const { query, path } = z.object({
      query: z.string().trim().min(1), path: z.string().trim().min(1).optional(),
    }).parse(req.body);
    return requireService(deps.projectModeService).resolveProject(query, path);
  });
  app.get<{ Params: { slug: string } }>("/api/mobile/projects/:slug", async (req) => {
    const project = requireProject(deps, req.params.slug);
    const snapshot = await requireService(deps.projectModeService).getStatusSnapshot(project);
    const files = deps.attachmentService?.listRecent(attachmentScope(project), 50) ?? [];
    const queue = new TriageQueueStore(requireService(deps.database), deps.config.TRIAGE_WINDOW_MS);
    return {
      ...snapshot,
      files: files.map(({ fileName, sizeBytes, savedAt, mimeType, kind }) => ({ fileName, sizeBytes, savedAt, mimeType, kind })),
      monitoredChats: describeMonitoredChats(deps.conversationService, queue, { projectId: project.id }),
    };
  });

  app.get<{ Params: { slug: string; fileName: string } }>("/api/mobile/projects/:slug/files/:fileName", async (req, reply) => {
    const project = requireProject(deps, req.params.slug);
    const storage = requireService(deps.attachmentService);
    // Resolve only files listed for this project. A client never supplies a server path.
    const scope = attachmentScope(project);
    const file = storage.listRecent(scope, 50).find((item) => item.fileName === req.params.fileName);
    if (!file) mobileError(404, "File non disponibile per questo progetto.");
    const handle = await fs.open(file.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.sizeBytes) mobileError(409, "Il file è cambiato.");
      reply.header("Cache-Control", "private, no-store");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(file.fileName));
      return reply.type(file.mimeType).send(handle.createReadStream());
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
}
