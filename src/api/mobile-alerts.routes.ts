import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AttentionBoardEntry } from "../services/attention.service.js";
import { proposeAlertReply, requireOpenAlert } from "../services/alert-reply.js";
import { CHATGPT_KINDS } from "../services/chatgpt-request.service.js";
import { reminderSourceOfConversation } from "../services/reminder.service.js";
import type { ApiServerDeps } from "./server.js";
import { mobileError, requireService } from "./mobile-support.js";

const command = z.object({
  messageId: z.string().nullable().optional(),
  minutes: z.number().int().min(1).max(525600).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  text: z.string().trim().min(1).max(4000).optional(),
  confirm: z.boolean().optional(),
}).strict();
type Command = z.infer<typeof command>;
const chatgptRequest = z.object({ kind: z.enum(CHATGPT_KINDS), id: z.string().min(1).max(200) }).strict();
type Item = { Params: { id: string } };
type Action = { Params: { id: string; operation: string } };

function futureTime(input: Command) {
  const ms = input.until ? Date.parse(input.until) : Date.now() + (input.minutes ?? 0) * 60_000;
  if (!Number.isFinite(ms) || ms <= Date.now()) mobileError(400, "Scegli una data futura.");
  return new Date(ms).toISOString();
}

const replyDeps = (deps: ApiServerDeps) => ({
  database: requireService(deps.database),
  attentionService: requireService(deps.attentionService),
  approvalService: deps.approvalService,
  conversationService: deps.conversationService,
});

const openAlert = (deps: ApiServerDeps, id: string, messageId?: string | null) =>
  requireOpenAlert(replyDeps(deps), id, messageId);

function mobileAlert(deps: ApiServerDeps, entry: AttentionBoardEntry, detail: boolean) {
  const { item, conversation, messages, ...fields } = entry;
  const projects = deps.conversationService.getLinkedProjectsForConversation(conversation.id);
  return {
    ...fields,
    id: item.id,
    messageId: item.messageId,
    firstMessageAt: item.firstMessageAt,
    updatedAt: item.updatedAt,
    // The reply already waiting for approval, so the app shows one card instead of two
    draftActionId: deps.approvalService.openAlertDraft(item.messageId)?.id,
    conversationId: conversation.id,
    title: conversation.title,
    projectSlugs: projects.map(({ project }) => project.slug),
    context: detail ? conversation.summary ?? "" : undefined,
    messages: messages.map(({ id, senderName, sentAt, content }) => ({
      id, senderName, sentAt,
      content: detail ? deps.conversationService.getMessage(id)?.content ?? content : content,
    })),
  };
}

function changeTracking(deps: ApiServerDeps, conversationId: string, operation: string, input: Command) {
  const chat = deps.conversationService.getConversationById(conversationId);
  if (!chat || !["telegram_user", "whatsapp", "email"].includes(chat.source)) mobileError(404, "Chat non trovata.");
  if (operation === "mute") {
    const until = input.until || input.minutes ? futureTime(input) : null;
    const mute = requireService(deps.attentionService).muteChat(chat.id, until);
    return { ok: true, muteId: mute?.id };
  }
  if (operation !== "exclude") mobileError(404, "Operazione non disponibile.");
  if (!input.confirm) mobileError(400, "Conferma la cancellazione dei messaggi e del contesto salvati.");
  const { exclusion, deletedMessages, monitoringStopped } = deps.conversationService.excludeChat(chat.id);
  return { ok: true, exclusionId: exclusion.id, deletedMessages, monitoringStopped };
}

function moveToReminders(deps: ApiServerDeps, entry: AttentionBoardEntry) {
  const { item, conversation, messages } = entry;
  const message = item.messageId && deps.conversationService.getMessage(item.messageId);
  const who = entry.senderName ?? conversation.title;
  const description = entry.summary || messages.at(-1)?.content || "";
  const projects = deps.conversationService.getLinkedProjectsForConversation(conversation.id);
  return requireService(deps.database).sqlite.transaction(() => {
    const reminder = deps.memoryService.reminders.create({
      title: [`Rispondi a ${who}`, description].filter(Boolean).join(" · ").slice(0, 110),
      notes: messages.slice(-3).map((m) => `${m.senderName ?? who} · ${m.content}`).join("\n"),
      sourceConversationId: conversation.id,
      ...reminderSourceOfConversation(conversation, message || undefined),
      projectId: projects.length === 1 ? projects[0].project.id : undefined,
    });
    if (!requireService(deps.attentionService).dismiss(item.id)) mobileError(409, "Avviso già gestito.");
    return { ok: true, reminder };
  })();
}

export function registerAlertRoutes(app: FastifyInstance, deps: ApiServerDeps) {
  app.get("/api/mobile/alerts", async () => {
    const attention = requireService(deps.attentionService);
    const { waiting, snoozed } = attention.listBoardEntries();
    return {
      waiting: waiting.map((entry) => mobileAlert(deps, entry, false)),
      snoozed: snoozed.map((entry) => mobileAlert(deps, entry, false)),
      muted: attention.listMuted().map(({ id, title, source, mutedUntil }) => ({ id, title, source, mutedUntil })),
      excluded: deps.conversationService.listExclusions().map(({ id, title, source }) => ({ id, title, source })),
      quietHours: deps.config.ATTENTION_QUIET_HOURS,
      quietNow: attention.isQuietHours(),
    };
  });

  app.get<Item>("/api/mobile/alerts/:id", async (req) => mobileAlert(deps, openAlert(deps, req.params.id), true));

  app.post<Action>("/api/mobile/alerts/:id/:operation", async (req) => {
    const { id, operation } = req.params;
    const input = command.parse(req.body ?? {});
    const attention = requireService(deps.attentionService);
    const entry = openAlert(deps, id, input.messageId);
    switch (operation) {
      case "dismiss": return { ok: attention.dismiss(id) };
      case "snooze": return { ok: Boolean(attention.snooze(id, futureTime(input))) };
      case "unsnooze": return { ok: Boolean(attention.unsnooze(id)) };
      case "mute":
      case "exclude": return changeTracking(deps, entry.conversation.id, operation, input);
      case "reminder": return moveToReminders(deps, entry);
      case "draft": return proposeAlertReply(replyDeps(deps), entry.item.id);
      case "reply": return proposeAlertReply(replyDeps(deps), entry.item.id, {
        text: input.text ?? mobileError(400, "Scrivi la risposta."),
      });
      default: mobileError(404, "Operazione non disponibile.");
    }
  });

  // "Chiedi a ChatGPT": one route for alerts, drafts and emails. The app opens the returned link
  app.post("/api/mobile/chatgpt-requests", async (req) => {
    const { kind, id } = chatgptRequest.parse(req.body);
    return requireService(deps.chatgptRequests).create(kind, id);
  });

  app.post<Action>("/api/mobile/conversations/:id/:operation", async (req) =>
    changeTracking(deps, req.params.id, req.params.operation, command.parse(req.body ?? {})));
  app.post<Item>("/api/mobile/muted/:id/unmute", async (req) => ({
    ok: Boolean(requireService(deps.attentionService).unmuteChat(req.params.id)),
  }));
  app.post<Item>("/api/mobile/excluded/:id/include", async (req) => ({
    ok: Boolean(deps.conversationService.includeChat(req.params.id)),
  }));

  const readRules = () => {
    const store = requireService(deps.importanceRules);
    return { rules: store.get(), isCustom: store.isCustom() };
  };
  app.get("/api/mobile/rules", async () => readRules());
  app.post("/api/mobile/rules", async (req) => {
    const store = requireService(deps.importanceRules);
    const { rules } = z.object({ rules: z.string().trim().min(1).max(4000).nullable() }).parse(req.body);
    if (rules === null) store.reset();
    else store.set(rules);
    return readRules();
  });
}
