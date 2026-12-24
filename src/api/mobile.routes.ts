import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { followRuns } from "../automations/supervision/stream.js";
import type { ToroDatabase } from "../db/client.js";
import type { AttachmentService } from "../services/attachment.service.js";
import type { AttentionService } from "../services/attention.service.js";
import type { ImportanceRulesStore } from "../services/importance-rules.js";
import { platformLabel, platformOfSource, type LinkService } from "../services/link.service.js";
import type { ProjectModeService } from "../services/project-mode.service.js";
import type { TriageService } from "../services/triage.service.js";
import { describeMonitoredChats, TriageQueueStore } from "../services/triage-queue.js";
import { errorMessage } from "../utils/text.js";
import { registerAlertRoutes } from "./mobile-alerts.routes.js";
import { registerChatRoutes } from "./mobile-chat.routes.js";
import { registerEmailRoutes } from "./mobile-emails.routes.js";
import { registerNotificationRoutes } from "./mobile-notifications.routes.js";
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
  registerEmailRoutes(app, deps);
  registerMobileReminderRoutes(app, deps, receipts);
  registerNotificationRoutes(app, deps);

  // ---- Real-time SSE event stream for native Android updates ----
  // Fastify waits for hijacked HTTP responses on close. A connected phone must
  // not prevent the daemon from draining its queue and releasing the database.
  const streams = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const end of streams) end();
  });
  app.get("/api/mobile/events", async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
    });
    const sendEvent = (topic: string, data: Record<string, unknown> = {}, id?: number) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${topic}\n`
          + `data: ${JSON.stringify({ ts: new Date().toISOString(), ...data })}\n\n`);
      } catch {
        // client disconnected
      }
    };
    const pending = () => deps.approvalService.listPendingActions(200).filter(row => row.requestedBy !== "automation").length;
    sendEvent("connected", {
      activeJobs: deps.jobTracker?.listActive().length ?? 0,
      pendingDecisions: pending(),
    });

    const unsubs: Array<() => void> = [];
    if (deps.logins) unsubs.push(deps.logins.onChange(() => sendEvent("logins")));
    if (deps.workflowMonitor) unsubs.push(deps.workflowMonitor.onChange(() => sendEvent("workflows")));
    if (deps.jobTracker) {
      unsubs.push(deps.jobTracker.onChange(() => sendEvent("jobs", { activeJobs: deps.jobTracker!.listActive().length })));
    }
    // Only these events have an ID: a phone that names the last one it got receives what it missed
    if (deps.jobTracker?.runs) {
      unsubs.push(followRuns(deps.jobTracker.runs, req.headers["last-event-id"], (update, id) => sendEvent("runs", { ...update }, id)));
    }
    unsubs.push(deps.approvalService.onChange(() => sendEvent("decisions", { pending: pending() })));
    if (deps.attentionService) {
      unsubs.push(deps.attentionService.onChange((ev) => sendEvent("alerts", { kind: ev.kind, itemId: ev.itemId ?? null })));
    }
    unsubs.push(deps.memoryService.reminders.onChange((ev) => sendEvent("reminders", { kind: ev.kind, reminderId: ev.reminderId })));

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        // ignore
      }
    }, 25_000);
    heartbeat.unref?.();

    const end = () => res.end();
    streams.add(end);
    const cleanup = () => {
      streams.delete(end);
      clearInterval(heartbeat);
      for (const u of unsubs.splice(0)) u();
    };
    req.raw.on("close", cleanup);
    res.on("close", cleanup);
  });

  app.get("/api/mobile/jobs", async () => {
    const active = deps.jobTracker?.listActive() ?? [];
    const recent = deps.jobTracker?.listRecent(10) ?? [];
    const pendingTriageWindows = deps.triageService
      ? describeMonitoredChats(deps.conversationService, deps.triageService.queue, { monitoringOnly: true })
          .filter((m) => m.pending_messages > 0)
          .map((m) => ({
            projectSlug: m.project,
            chatTitle: m.chat?.title ?? m.link_id,
            platform: m.chat?.platform ?? null,
            messageCount: m.pending_messages,
            nextCheckAt: m.next_check_at,
          }))
      : [];
    // Browser and automation runs, also those that wait or have ended. Absent = supervision is off
    const runs = deps.jobTracker?.runs?.snapshot();
    return { active, recent, pendingTriageWindows, ...(runs !== undefined && { runs }) };
  });

  app.get("/api/mobile/links", async () => {
    return deps.conversationService.listProjectLinks().map(({ link, project, conversation }) => {
      const plat = conversation ? platformOfSource(conversation.source) : null;
      return {
        id: link.id,
        projectId: project.id,
        projectSlug: project.slug,
        projectName: project.name,
        conversationId: link.conversationId,
        chatTitle: conversation?.title ?? link.conversationId,
        platform: plat ? platformLabel(plat) : conversation?.source ?? "unknown",
        chatType: conversation?.chatType ?? "group",
        autoTriage: link.autoTriage,
        triageInstructions: link.triageInstructions,
        createdAt: link.createdAt,
      };
    });
  });

  app.post("/api/mobile/links", async (req) => {
    const body = z.object({
      chatQuery: z.string().trim().min(1),
      projectQuery: z.string().trim().min(1),
      notes: z.string().trim().optional().nullable(),
    }).parse(req.body ?? {});
    return requireService(deps.linkService).requestLink({
      chatQuery: body.chatQuery,
      projectQuery: body.projectQuery,
      notes: body.notes ?? null,
    });
  });

  app.post("/api/mobile/email/sync", async (req) => {
    const body = z.object({
      accountSlug: z.string().trim().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).parse(req.body ?? {});
    const limit = body.limit ?? 20;
    const job = deps.jobTracker?.startJob({
      kind: "email",
      title: body.accountSlug ? `Sync emails (${body.accountSlug})` : "Sync all email accounts",
      phase: "Connecting to IMAP…",
    });
    try {
      const result = body.accountSlug
        ? [await deps.emailService.syncAccount(body.accountSlug, { limit })]
        : await deps.emailService.syncAllAccounts(limit);
      job?.complete();
      return { ok: true, synced: result };
    } catch (error) {
      job?.fail(errorMessage(error));
      throw error;
    }
  });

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
