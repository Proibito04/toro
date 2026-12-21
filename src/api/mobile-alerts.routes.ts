import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AttentionBoardEntry } from "../services/attention.service.js";
import { proposeChatReply, replyTextOf } from "../services/codex-handoff.js";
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
type Item = { Params: { id: string } };
type Action = { Params: { id: string; operation: string } };

function futureTime(input: Command) {
  const ms = input.until ? Date.parse(input.until) : Date.now() + (input.minutes ?? 0) * 60_000;
  if (!Number.isFinite(ms) || ms <= Date.now()) mobileError(400, "Scegli una data futura.");
  return new Date(ms).toISOString();
}

function openAlert(deps: ApiServerDeps, id: string, messageId?: string | null) {
  const entry = requireService(deps.attentionService).getBoardEntry(id);
  if (!entry || entry.item.status !== "open") mobileError(410, "Avviso già gestito.");
  if (messageId !== undefined && messageId !== entry.item.messageId) {
    mobileError(409, "È arrivato un nuovo messaggio. Riapri l'avviso.");
  }
  return entry;
}

function mobileAlert(deps: ApiServerDeps, entry: AttentionBoardEntry, detail: boolean) {
  const { item, conversation, messages, ...fields } = entry;
  const projects = deps.conversationService.getLinkedProjectsForConversation(conversation.id);
  return {
    ...fields,
    id: item.id,
    messageId: item.messageId,
    firstMessageAt: item.firstMessageAt,
    updatedAt: item.updatedAt,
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
  if (!chat || !["telegram_user", "whatsapp"].includes(chat.source)) mobileError(404, "Chat non trovata.");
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

async function proposeReply(deps: ApiServerDeps, entry: AttentionBoardEntry, text?: string) {
  const { conversation, item } = entry;
  const messageId = item.messageId ?? entry.messages.at(-1)?.id;
  if (!messageId) mobileError(410, "Il messaggio originale non è più disponibile.");
  const sqlite = requireService(deps.database).sqlite;
  const existing = () => {
    const row = deps.approvalService.getAlertDraft(messageId);
    if (!row || row.status === "expired" || row.status === "rejected") return;
    if (row.status !== "pending") mobileError(409, "Risposta già gestita. Verifica lo stato dell'invio.");
    if (text && replyTextOf(row) !== text) mobileError(409, "C'è già una bozza per questo messaggio. Aprila per modificarla.");
    return { actionId: row.id };
  };
  deps.approvalService.expireStaleActions();
  const previous = existing();
  if (previous) return previous;
  const draft = text ? null : await requireService(deps.attentionService).draftReply(item.id);
  const reply = text ?? draft?.reply;
  if (!reply) mobileError(409, "Nessuna bozza disponibile.");
  // A new message, dismissal, or a concurrent draft may arrive during the AI call.
  return sqlite.transaction(() => {
    openAlert(deps, item.id, item.messageId);
    const concurrent = existing();
    if (concurrent) return concurrent;
    const message = deps.conversationService.getMessage(messageId);
    if (!message) mobileError(410, "Il messaggio originale non è più disponibile.");
    const projects = deps.conversationService.getLinkedProjectsForConversation(conversation.id);
    const action = proposeChatReply(deps, {
      text: reply,
      mobileAlert: true,
      originalText: draft?.originalReply,
      humanized: draft?.humanized,
      register: draft?.register,
      origin: {
        conversationId: conversation.id, messageId, requester: entry.senderName,
        request: message.content, ackReply: "",
      },
      projectId: projects.length === 1 ? projects[0].project.id : undefined,
    });
    if (!action) mobileError(409, "La chat non accetta risposte.");
    deps.approvalService.linkAlertDraft(messageId, action.id);
    return { actionId: action.id };
  }).immediate();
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
      case "draft": return proposeReply(deps, entry);
      case "reply": return proposeReply(deps, entry, input.text ?? mobileError(400, "Scrivi la risposta."));
      default: mobileError(404, "Operazione non disponibile.");
    }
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
