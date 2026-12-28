import type { FastifyInstance } from "fastify";
import {
  buildChatContextView,
  listStoredContexts,
  type ChatContextView,
  type UpdateChatContextInput,
} from "../services/chat-context.service.js";
import type { ConversationSource } from "../services/conversation.service.js";
import { withoutMediaKeys } from "../services/whatsapp-media.js";
import type { ApiServerDeps } from "./server.js";

export function registerFallbackChatRoute(app: FastifyInstance, deps: ApiServerDeps): void {
  app.post<{ Body: { text: string; conversationKey?: string; senderName?: string } }>(
    "/api/chat",
    async (req) => {
      const { text, conversationKey = "local-api", senderName = "Edoardo" } = req.body ?? {};
      if (!text || !text.trim()) {
        throw Object.assign(new Error("Missing 'text' in request body"), { statusCode: 400 });
      }
      const result = await deps.brainService.handleMessage({
        source: "api",
        externalId: conversationKey,
        text: text.trim(),
        senderName,
      });
      return {
        conversationId: result.conversationId,
        reply: result.reply,
        toolCallsExecuted: result.toolCallsExecuted,
        pendingActions: result.pendingActions,
        spawnedCodexTasks: result.spawnedCodexTasks.map((t) => t.label),
      };
    }
  );
}

export function registerConversationRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- Conversations & Personal Telegram ----
  const parseOptionalBool = (value: string | undefined, fallback: boolean): boolean => {
    if (value === undefined) return fallback;
    const norm = value.trim().toLowerCase();
    if (norm === "false" || norm === "0" || norm === "no") return false;
    if (norm === "true" || norm === "1" || norm === "yes") return true;
    return fallback;
  };

  const readSingleChatContext = async (
    conversationId: string,
    query?: { refresh?: string; syncLatest?: string; syncLimit?: string; force?: string }
  ): Promise<ChatContextView & { excluded?: boolean }> => {
    const conv = deps.conversationService.getConversationById(conversationId);
    if (!conv) {
      throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
    }
    if (deps.conversationService.isExcluded(conv.source, conv.externalId)) {
      return { ...buildChatContextView(deps.conversationService, conv), excluded: true };
    }
    const shouldRefresh = parseOptionalBool(query?.refresh, true);
    if (shouldRefresh && deps.chatContextService) {
      const updated = await deps.chatContextService.refreshChat(conv.id, {
        syncLatest: parseOptionalBool(query?.syncLatest, true),
        syncLimit: query?.syncLimit ? Number(query.syncLimit) : undefined,
        force: parseOptionalBool(query?.force, false),
      });
      if (updated) return updated;
    }
    return deps.chatContextService?.getContext(conv.id) ?? buildChatContextView(deps.conversationService, conv);
  };

  const updateSingleChatContext = async (
    conversationId: string,
    body?: UpdateChatContextInput
  ): Promise<ChatContextView> => {
    const conv = deps.conversationService.getConversationById(conversationId);
    if (!conv) {
      throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
    }
    if (deps.conversationService.isExcluded(conv.source, conv.externalId)) {
      throw Object.assign(new Error(`Chat "${conv.title}" is blacklisted (excluded from tracking).`), {
        statusCode: 400,
      });
    }
    if (deps.chatContextService) {
      const updated = await deps.chatContextService.updateChatContext(conv.id, body ?? {});
      if (!updated) throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
      return updated;
    }
    if (body?.context !== undefined) {
      let coversUntil: string | null | undefined = undefined;
      if (body.markMessagesCovered !== false) {
        const latestSentAt = deps.conversationService.getLatestMessageSentAt(conv.id);
        if (latestSentAt) {
          coversUntil =
            conv.summaryUntil && conv.summaryUntil > latestSentAt
              ? conv.summaryUntil
              : latestSentAt;
        }
      }
      const updatedRow = deps.conversationService.setConversationContext(conv.id, {
        context: body.context,
        mode: body.mode ?? "replace",
        coversUntil,
      });
      if (!updatedRow) throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
      return buildChatContextView(deps.conversationService, updatedRow);
    }
    throw Object.assign(
      new Error("Chat context AI service is not configured; provide 'context' in body to update directly."),
      { statusCode: 503 }
    );
  };

  const resolveTelegramConversation = async (
    externalId: string,
    options?: { syncIfMissing?: boolean; syncLimit?: number }
  ) => {
    let conv = deps.conversationService.getConversationByExternalId("telegram_user", externalId);
    if (
      !conv &&
      options?.syncIfMissing !== false &&
      deps.telegramUserService?.isConnected()
    ) {
      await deps.telegramUserService.syncChatHistory(externalId, options?.syncLimit ?? 50);
      conv = deps.conversationService.getConversationByExternalId("telegram_user", externalId);
    }
    if (!conv) {
      throw Object.assign(new Error(`Telegram conversation not found: ${externalId}`), {
        statusCode: 404,
      });
    }
    return conv;
  };

  app.get<{ Querystring: { source?: ConversationSource; limit?: string } }>(
    "/api/conversations",
    async (req) =>
      deps.conversationService.listConversations({
        source: req.query.source,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      })
  );

  app.get<{
    Querystring: {
      source?: ConversationSource;
      sinceHours?: string;
      limit?: string;
      includeEmpty?: string;
    };
  }>("/api/conversations/contexts", async (req) => {
    const source = req.query.source;
    const sinceHours = req.query.sinceHours ? Number(req.query.sinceHours) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const includeEmpty = parseOptionalBool(req.query.includeEmpty, false);
    const options = { source, sinceHours, limit, includeEmpty };
    return deps.chatContextService?.listContexts(options) ?? listStoredContexts(deps.conversationService, options);
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/conversations/:id/messages",
    async (req) =>
      deps.conversationService
        .getMessages(req.params.id, req.query.limit ? Number(req.query.limit) : 40)
        .map(withoutMediaKeys)
  );

  app.get<{
    Params: { id: string };
    Querystring: { refresh?: string; syncLatest?: string; syncLimit?: string; force?: string };
  }>("/api/conversations/:id/context", async (req) =>
    readSingleChatContext(req.params.id, req.query)
  );

  app.post<{ Params: { id: string }; Body: UpdateChatContextInput }>(
    "/api/conversations/:id/context",
    async (req) => updateSingleChatContext(req.params.id, req.body ?? {})
  );

  app.patch<{ Params: { id: string }; Body: UpdateChatContextInput }>(
    "/api/conversations/:id/context",
    async (req) => updateSingleChatContext(req.params.id, req.body ?? {})
  );

  app.get<{ Querystring: { q: string; conversationId?: string; source?: string; limit?: string } }>(
    "/api/conversations/search",
    async (req) =>
      deps.conversationService.searchConversations(req.query.q ?? "", {
        conversationId: req.query.conversationId,
        source: req.query.source,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      })
  );

  app.get<{ Querystring: { limit?: string } }>("/api/telegram/dialogs", async (req) => {
    if (!deps.telegramUserService) {
      return deps.conversationService.listConversations({
        source: "telegram_user",
        limit: req.query.limit ? Number(req.query.limit) : 40,
      });
    }
    return deps.telegramUserService.listDialogs(req.query.limit ? Number(req.query.limit) : 40);
  });

  app.post<{ Params: { externalId: string }; Body: { limit?: number } }>(
    "/api/telegram/dialogs/:externalId/sync",
    async (req) => {
      if (!deps.telegramUserService) {
        throw Object.assign(new Error("Telegram personal account client not configured"), {
          statusCode: 503,
        });
      }
      return deps.telegramUserService.syncChatHistory(
        req.params.externalId,
        req.body?.limit ?? 50
      );
    }
  );

  app.get<{
    Params: { externalId: string };
    Querystring: { refresh?: string; syncLatest?: string; syncLimit?: string; force?: string };
  }>("/api/telegram/dialogs/:externalId/context", async (req) => {
    const syncIfMissing =
      parseOptionalBool(req.query.refresh, true) && parseOptionalBool(req.query.syncLatest, true);
    const conv = await resolveTelegramConversation(req.params.externalId, {
      syncIfMissing,
      syncLimit: req.query.syncLimit ? Number(req.query.syncLimit) : undefined,
    });
    return readSingleChatContext(conv.id, req.query);
  });

  app.post<{ Params: { externalId: string }; Body: UpdateChatContextInput }>(
    "/api/telegram/dialogs/:externalId/context",
    async (req) => {
      const conv = await resolveTelegramConversation(req.params.externalId, {
        syncIfMissing: req.body?.syncLatest !== false,
        syncLimit: req.body?.syncLimit,
      });
      return updateSingleChatContext(conv.id, req.body ?? {});
    }
  );

  app.patch<{ Params: { externalId: string }; Body: UpdateChatContextInput }>(
    "/api/telegram/dialogs/:externalId/context",
    async (req) => {
      const conv = await resolveTelegramConversation(req.params.externalId, {
        syncIfMissing: req.body?.syncLatest !== false,
        syncLimit: req.body?.syncLimit,
      });
      return updateSingleChatContext(conv.id, req.body ?? {});
    }
  );

  app.get<{ Querystring: { limit?: string } }>("/api/whatsapp/chats", async (req) => {
    const limit = req.query.limit ? Number(req.query.limit) : 40;
    if (deps.whatsappService) {
      return deps.whatsappService.listChats(limit);
    }
    return deps.conversationService.listConversations({ source: "whatsapp", limit });
  });
}
