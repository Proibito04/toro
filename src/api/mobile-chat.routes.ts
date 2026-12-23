import { randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ProjectRow } from "../db/schema.js";
import { emailAttachmentsSchema, EMAIL_BODY_LIMIT, prepareEmailAttachments } from "../services/email-attachments.js";
import { safeJsonParse } from "../utils/ids.js";
import type { ApiServerDeps } from "./server.js";
import { attachmentScope, mobileError, requireProject, requireService, type MobileReceipts } from "./mobile-support.js";

const projectSlugSchema = z.string().trim().min(1).max(255).optional();
const turn = z.object({
  text: z.string().trim().max(1024 * 1024).default(""),
  senderName: z.string().optional(),
  conversationKey: z.string().optional(),
  requestId: z.string().uuid().optional(),
  projectSlug: projectSlugSchema,
  attachments: emailAttachmentsSchema.optional(),
});
const history = z.object({
  projectSlug: projectSlugSchema,
  before: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

const CHAT_PREFIX = "toro-android:";
function chatKey(project?: ProjectRow) {
  // A deleted/renamed project must never donate its transcript to a new project with the same slug.
  return project ? CHAT_PREFIX + "project:" + project.id : CHAT_PREFIX + "general";
}

interface HistoryRow {
  id: string;
  role: string;
  content: string;
  sentAt: string;
  metadataJson: string | null;
}

function mobileMessage({ metadataJson, ...message }: HistoryRow) {
  const metadata = safeJsonParse<{ requestId?: string; attachments?: string[] }>(metadataJson, {});
  const attachments = (metadata.attachments ?? []).map((p) => path.basename(p).replace(/^\d{8}-\d{6}-/, ""));
  // BrainService retains the server paths for follow-up turns. The phone needs display names only.
  const content = attachments.length ? message.content.replace(/\n\[Attached: [^\n]*\]$/, "") : message.content;
  return { ...message, content, attachments, requestId: metadata.requestId };
}

function saveAttachments(deps: ApiServerDeps, scope: string, files: z.infer<typeof emailAttachmentsSchema> = []) {
  if (!files.length) return [];
  const storage = requireService(deps.attachmentService);
  // Mobile clients upload bytes only. Do not let a phone supply a host path or
  // reuse an attachment from another conversation. Validate the entire batch before writing.
  if (files.some((file) => typeof file === "string" || "path" in file)) {
    mobileError(400, "Carica il contenuto del file.");
  }
  const uploads = prepareEmailAttachments(files, storage.getBaseDir());
  return uploads.map((file) => storage.save({
    scope, fileName: file.filename, mimeType: file.contentType, data: file.content,
  }));
}

export function registerChatRoutes(app: FastifyInstance, deps: ApiServerDeps, receipts: MobileReceipts) {
  app.post("/api/chat", { bodyLimit: EMAIL_BODY_LIMIT }, async (req) => {
    const body = turn.parse(req.body);
    const mobile = Boolean(body.requestId || body.projectSlug || body.attachments);
    if (!body.text && !body.attachments?.length) mobileError(400, "Missing 'text' in request body");
    if (mobile && !deps.config.TORO_API_KEY && !deps.oauthService?.isEnabled()) {
      mobileError(401, "Configura l'autenticazione di Toro.");
    }
    if (body.conversationKey?.startsWith(CHAT_PREFIX) || (mobile && body.conversationKey)) {
      mobileError(400, "La destinazione mobile viene determinata dal progetto.");
    }
    const project = body.projectSlug ? requireProject(deps, body.projectSlug) : undefined;
    const projectMode = project && requireService(deps.projectModeService);
    const externalId = mobile ? chatKey(project) : (body.conversationKey ?? "local-api");
    const requestId = mobile ? body.requestId ?? randomUUID() : undefined;
    if (deps.browserChat && !project && !body.attachments?.length && deps.browserChat.accepts(body.text)) {
      const key = Buffer.from(deps.config.TORO_API_KEY ?? "");
      const supplied = Buffer.from(req.headers.authorization?.replace(/^Bearer /i, "") ?? String(req.headers["x-api-key"] ?? ""));
      if (!key.length || key.length !== supplied.length || !timingSafeEqual(key, supplied)) mobileError(401, "Accesso riservato.");
      const id = requestId ?? randomUUID();
      const duplicate = receipts.status(id,"chat").status === "completed";
      if (!duplicate) receipts.begin(id,"chat",externalId);
      try {
        const card = deps.browserChat.receive(body.text,id);
        const conversation = deps.conversationService.getOrCreateConversation({source:"api",externalId,title:"Toro"});
        // Keep private fields in the task store. The shared conversation contains a receipt only.
        if (!duplicate) deps.conversationService.appendMessage({conversationId:conversation.id,externalMsgId:"browser:"+id,
          role:"assistant",content:"Attività nel browser · " + card.runId + "\nStato " + card.runId,metadata:{requestId:id}});
        if (!duplicate) receipts.finish(id,externalId,"completed");
        return {requestId:id,conversationId:conversation.id,...card,activityCard:deps.supervision?.find(card.runId),toolCallsExecuted:[],pendingActions:[],spawnedCodexTasks:[],linkRequests:[]};
      } catch {
        if (!duplicate) receipts.finish(id,externalId,"failed");
        mobileError(409,"Controlla lo stato e la revisione dell’attività.");
      }
    }
    if (requestId) receipts.begin(requestId, "chat", externalId, project?.slug);
    try {
      const result = await deps.brainService.handleMessage({
        source: "api",
        externalId,
        requestId,
        senderName: body.senderName ?? "Edoardo",
        title: mobile ? project?.name ?? "Toro" : undefined,
        text: body.text || "Esamina gli allegati e descrivimi il contenuto.",
        projectMode: project && projectMode
          ? { project, buildContext: (args) => projectMode.buildContext(project, { ...args, attachmentScope: attachmentScope(project) }) }
          : undefined,
        attachments: saveAttachments(deps, attachmentScope(project), body.attachments),
      });
      if (requestId) receipts.finish(requestId, externalId, "completed");
      return {
        requestId,
        conversationId: result.conversationId,
        reply: result.reply,
        toolCallsExecuted: mobile ? result.toolCallsExecuted.map(({ name, ok }) => ({ name, ok })) : result.toolCallsExecuted,
        pendingActions: mobile
          ? result.pendingActions.map(({ id, actionType, groupId, previewText }) => ({ id, actionType, groupId, previewText }))
          : result.pendingActions,
        spawnedCodexTasks: result.spawnedCodexTasks.map((task) => task.label),
        linkRequests: result.linkRequests,
      };
    } catch (error) {
      if (requestId) receipts.finish(requestId, externalId, "failed");
      throw error;
    }
  });

  app.get<{ Params: { requestId: string } }>("/api/mobile/chat/requests/:requestId", async (req) =>
    receipts.status(req.params.requestId, "chat"));

  app.get("/api/mobile/chat", async (req) => {
    const { projectSlug, before, limit } = history.parse(req.query);
    const sqlite = requireService(deps.database).sqlite;
    const scope = chatKey(projectSlug ? requireProject(deps, projectSlug) : undefined);
    const conversation = deps.conversationService.getConversationByExternalId("api", scope);
    const busy = receipts.busy(scope);
    if (!conversation) return { messages: [], nextBefore: null, busy, linkRequests: [] };

    // SQLite rowid keeps turn order even if both messages share the same millisecond.
    // Keyset pagination never counts offsets, even while the latest page is changing.
    const cursor = before && sqlite.prepare("SELECT rowid FROM messages WHERE id = ? AND conversation_id = ?")
      .pluck().get(before, conversation.id);
    if (before && !cursor) mobileError(409, "Cronologia cambiata. Aggiorna la chat.");
    const rows = sqlite.prepare(`
      SELECT id, role, content, sent_at AS sentAt, metadata_json AS metadataJson
      FROM messages WHERE conversation_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?
    `).all(conversation.id, cursor ?? Number.MAX_SAFE_INTEGER, limit + 1) as HistoryRow[];
    const page = rows.slice(0, limit).reverse().map(mobileMessage);
    return {
      conversationId: conversation.id,
      messages: page,
      nextBefore: rows.length > limit ? page[0].id : null,
      busy,
      linkRequests: deps.linkService?.listOpenRequests(conversation.id) ?? [],
    };
  });

  app.post("/api/mobile/chat/clear", async (req) => {
    const { projectSlug, all } = z.object({ projectSlug: projectSlugSchema, all: z.boolean().optional() }).strict().parse(req.body ?? {});
    if (all && projectSlug) mobileError(400, "Scegli una chat oppure tutte le chat.");
    const scope = chatKey(projectSlug ? requireProject(deps, projectSlug) : undefined);
    if (receipts.busy(all ? undefined : scope)) mobileError(409, "Attendi la fine della risposta.");
    const sqlite = requireService(deps.database).sqlite;
    const ids = sqlite.prepare(`
      SELECT id FROM conversations WHERE source = 'api' AND external_id GLOB ?
    `).pluck().all(all ? CHAT_PREFIX + "*" : scope) as string[];
    const removed = sqlite.transaction(() => {
      let count = 0;
      for (const id of ids) {
        count += deps.conversationService.clearConversationMessages(id);
        const links = deps.linkService;
        if (links) for (const request of links.listOpenRequests(id)) links.cancelRequest(request.id);
      }
      return count;
    })();
    return { removed };
  });

  app.post<{ Params: { id: string } }>("/api/mobile/links/:id/resolve", async (req) => {
    const choice = z.number().int().positive().optional();
    const body = z.object({ chat: choice, project: choice }).strict().parse(req.body);
    return requireService(deps.linkService).resolveRequest(req.params.id, body);
  });
  app.post<{ Params: { id: string } }>("/api/mobile/links/:id/cancel", async (req) => ({
    ok: requireService(deps.linkService).cancelRequest(req.params.id),
  }));
}
