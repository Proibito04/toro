import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { PendingActionRow } from "../db/schema.js";
import { actionVersion, hasStoredPrompt, isCodingAction, ReviewConflict, type ReviewedAction } from "../services/approval.service.js";
import { parseOrigin } from "../services/codex-handoff.js";
import { platformOfSource } from "../services/link.service.js";
import { outgoingChannel, outgoingPreview, recordDraftEdit, restyleDraft } from "../services/outgoing-draft.js";
import { normalizeDueAt } from "../services/reminder.service.js";
import { senderLabel } from "../services/sender-contact.service.js";
import { mentionsMe } from "../services/triage.service.js";
import { safeJsonParse } from "../utils/ids.js";
import { mobileError } from "./mobile-support.js";
import type { ApiServerDeps } from "./server.js";

const version = z.string().min(1).max(128);
const review = z.object({ version }).strict();
const confirmation = review.extend({
  text: z.string().trim().min(1).max(100_000).optional(),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
});
const edit = confirmation.extend({ restyle: z.literal(true).optional() });
const group = z.object({
  items: z.array(review.extend({ id: z.string().min(1).max(128) })).min(1).max(100),
}).strict();
const stop = z.object({ turnId: z.string().trim().min(1).max(256) }).strict();
type Item = { Params: { id: string } };
type Payload = Record<string, unknown>;

function parse<T>(schema: z.ZodType<T>, body: unknown) {
  const result = schema.safeParse(body);
  if (!result.success) mobileError(400, "Verifica i campi della richiesta.");
  return result.data;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// server.ts protects individual automation decisions. The mixed list must
// also be safe when general API authentication is disabled or uses a query key.
function isOwner(req: FastifyRequest, deps: ApiServerDeps): boolean {
  const expected = Buffer.from(deps.config?.TORO_API_KEY ?? "");
  const header = req.headers.authorization?.trim().replace(/^Bearer /i, "") || req.headers["x-api-key"];
  if (!expected.length || typeof header !== "string") return false;
  const supplied = Buffer.from(header.trim());
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function editableField(row: PendingActionRow) {
  const { actionType } = row;
  if (outgoingChannel(actionType)) return "text";
  if (isCodingAction(actionType) && hasStoredPrompt(row)) return "prompt";
  if (actionType === "create_reminder") return "title";
}

function attachmentList(payload: Payload, locked = false) {
  if (!Array.isArray(payload.attachments)) return [];
  return payload.attachments.map((file) => typeof file === "string"
    ? { filename: path.basename(file) }
    : { filename: String(file.filename), sizeBytes: Number(file.sizeBytes),
        ...(locked ? { sha256: readString(file.sha256), contentType: readString(file.contentType) } : {}) });
}

// Construct an allowlisted projection. Never return raw payloads, transport responses,
// attachment bytes, host attachment paths, or exception messages from a provider.
export function mobileDecision(deps: ApiServerDeps, row: PendingActionRow) {
  const payload = safeJsonParse<Payload>(row.payloadJson, {});
  const result = safeJsonParse<Payload>(row.resultJson, {});
  const locked = row.requestedBy === "automation";
  const field = locked ? undefined : editableField(row);
  const channel = outgoingChannel(row.actionType) ??
    (locked && row.actionType === "workflow_step" ? readString(payload.channel) : undefined);
  const origin = parseOrigin(payload.origin);
  const link = channel ? deps.approvalService.getReplyLink(row.id) : undefined;
  const sourceMessageId = origin?.messageId ?? link?.messageId ?? readString(payload.sourceMessageId);
  const message = sourceMessageId && deps.conversationService.getMessage(sourceMessageId);
  const chat = row.sourceConversationId ? deps.conversationService.getConversationById(row.sourceConversationId) : null;
  const source = message && message.conversationId === chat?.id ? message : null;
  const platform = chat && (chat.source === "email" ? "email" : platformOfSource(chat.source));
  const destination = locked && row.actionType === "workflow_step" ? readString(payload.recipient)
    : channel === "email" ? readString(payload.to)
    : channel === "telegram" ? readString(payload.externalChatId)
    : channel === "whatsapp" ? readString(payload.jid) : undefined;
  const recipient = channel === "email"
    ? [destination, payload.cc ? `Cc: ${String(payload.cc)}` : undefined].filter(Boolean).join(" · ")
    : destination && chat?.externalId === destination && platform === channel && chat.title !== destination
      ? `${chat.title} · ${destination}` : destination;
  const project = row.projectId ? deps.codexService.getProjectById(row.projectId) : null;
  const attachments = attachmentList(payload, locked);
  const text = locked ? readString(payload.text) : field && readString(payload[field]);
  const title = readString(payload.title);
  const session = link?.sessionId ?? readString(payload.sessionId) ?? readString(result.sessionId);
  // The app opens this as a Codex session; T3 threads are not one
  const sessionId = session?.startsWith("cdx_") ? session : undefined;

  let previewText = row.previewText;
  if (field === "prompt") previewText = title || "Istruzione per l'agente";
  if (channel && !locked) previewText = channel === "email" ? String(payload.subject ?? "") : text ?? row.previewText;
  if (field === "title") previewText = [title, payload.notes].filter(Boolean).join("\n");
  if (row.actionType === "save_memory") previewText = [title, payload.content].filter(Boolean).join("\n");
  if (row.actionType === "create_goal") previewText = [title, payload.description].filter(Boolean).join("\n");
  if (row.actionType === "external_mcp_tool") {
    previewText = `${String(payload.fullName)}\n${JSON.stringify(payload.args, null, 2)}`;
  }

  return {
    id: row.id, version: actionVersion(row), actionType: row.actionType, status: row.status,
    ...(locked ? { locked: true } : {}),
    // Set when Toro withdrew the draft itself: "answered_in_chat" or "alert_dismissed"
    dismissedReason: row.status === "rejected" ? readString(result.dismissed) : undefined,
    createdAt: row.createdAt, expiresAt: row.expiresAt, resolvedAt: row.resolvedAt,
    groupId: row.groupId, projectId: row.projectId, projectSlug: project?.slug ?? readString(payload.projectSlug),
    sourceConversationId: row.sourceConversationId, sourceMessageId: source?.id,
    channel: channel ?? platform, sender: source ? senderLabel(source) : undefined, chatTitle: platform ? chat?.title : undefined,
    summary: source ? readString(payload.triageSummary) : undefined,
    reason: source ? readString(payload.triageReason) : undefined,
    originalMessage: source?.content, sentAt: source?.sentAt, context: platform ? chat?.summary : undefined,
    priority: source && mentionsMe(source) ? "urgent" : "normal",
    recipient, subject: readString(payload.subject), accountSlug: readString(payload.accountSlug),
    previewText, text, originalText: readString(payload.originalText), dueAt: readString(payload.dueAt),
    canRestyle: Boolean(!locked && channel && deps.messageHumanizer?.isEnabled()), attachments, sessionId,
    phase: link?.phase, proposalId: link?.proposalId,
    ...(field === "prompt" ? deps.approvalService.getReplyIds(row.id) : {}),
  };
}

/** Only an editable field may cross the API boundary. Destinations, Codex scope,
 * permissions, attachments and reply targets always come from the server. */
async function prepareEdit(
  deps: ApiServerDeps, action: PendingActionRow, input: z.infer<typeof edit>
): Promise<ReviewedAction["edit"]> {
  if (action.requestedBy === "automation") throw new ReviewConflict();
  const field = editableField(action);
  const payload = safeJsonParse<Payload>(action.payloadJson, {});
  if (input.restyle) {
    if (input.text !== undefined || input.dueAt !== undefined || field !== "text" || !deps.messageHumanizer?.isEnabled()) {
      mobileError(400, "Personalizzazione non disponibile per questa proposta.");
    }
    const styled = await restyleDraft(deps, action, payload);
    return { payload: styled, previewText: outgoingPreview(action, styled, styled.text) };
  }
  if (input.text === undefined && input.dueAt === undefined) return;
  if (!field || (input.dueAt !== undefined && field !== "title")) {
    mobileError(400, "Questa modifica non è consentita.");
  }
  const text = input.text ?? String(payload[field] ?? "");
  if (!text.trim()) mobileError(400, "Inserisci il testo.");
  const updated: Payload = { ...payload, [field]: text };
  if (field === "text") {
    updated.originalText ??= payload.text;
    return { payload: updated, previewText: outgoingPreview(action, payload, text) };
  }
  if (field === "title") {
    if (input.dueAt !== undefined) updated.dueAt = normalizeDueAt(input.dueAt);
    return { payload: updated, previewText: [text, updated.dueAt, payload.sourceLabel].filter(Boolean).join(" · ") };
  }
  const agent = action.actionType.endsWith("_t3_thread") ? "T3" : "Codex";
  const target = payload.sessionId ?? payload.projectSlug ?? "host";
  const files = attachmentList(payload).map((file) => file.filename);
  return {
    payload: updated,
    previewText: [`${agent} · ${String(target)}`, text, ...files].join("\n"),
  };
}

export function registerDecisionRoutes(app: FastifyInstance, deps: ApiServerDeps) {
  const actions = deps.approvalService;
  const base = "/api/mobile/decisions";
  const present = (row: PendingActionRow) => mobileDecision(deps, row);
  app.get(base, async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const owner = isOwner(req, deps);
    return actions.listPendingActions(200).filter(row =>
      row.requestedBy !== "automation" || (owner && actions.isWorkflowAction(row.id))
    ).map(present);
  });
  app.get<Item>(base + "/:id", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    actions.expireStaleActions();
    const row = actions.getAction(req.params.id);
    if (!row || (row.requestedBy === "automation" && (!isOwner(req, deps) || !actions.isWorkflowAction(row.id)))) {
      throw new ReviewConflict(404);
    }
    return present(row);
  });

  app.patch<Item>(base + "/:id", async (req) => {
    const input = parse(edit, req.body);
    const item = { id: req.params.id, version: input.version };
    const action = actions.requirePendingAction(item);
    const changes = await prepareEdit(deps, action, input);
    if (!changes) mobileError(400, "Scegli una modifica da salvare.");
    const saved = actions.updatePendingAction(item.id, changes.payload, changes.previewText, item.version);
    if (!saved) {
      actions.requirePendingAction(item);
      throw new ReviewConflict();
    }
    return present(saved);
  });

  app.post<Item>(base + "/:id/approve", async (req) => {
    if (actions.isWorkflowAction(req.params.id)) {
      if (!isOwner(req, deps)) throw new ReviewConflict(403);
      const { version } = parse(review, req.body);
      const result = await actions.approveExternalAction(req.params.id, version);
      if (!result.executed && !result.uncertain) {
        throw new ReviewConflict(result.action.status === "expired" ? 410 : 409);
      }
      return present(result.action);
    }
    const input = parse(confirmation, req.body);
    const item = { id: req.params.id, version: input.version };
    const action = actions.requirePendingAction(item);
    const changes = await prepareEdit(deps, action, input);
    const [resolved] = await actions.resolveReviewedActions([{ ...item, edit: changes }], "approve");
    if (resolved.status === "executed" && input.text && outgoingChannel(action.actionType)) {
      try {
        recordDraftEdit(deps, action, safeJsonParse<Payload>(action.payloadJson, {}), input.text);
      } catch {
        deps.logger.warn({ actionId: action.id }, "Could not record style correction");
      }
    }
    return present(resolved);
  });

  app.post<Item>(base + "/:id/reject", async (req) => {
    const { version } = parse(review, req.body);
    if (actions.isWorkflowAction(req.params.id)) {
      if (!isOwner(req, deps)) throw new ReviewConflict(403);
      return present(actions.rejectExternalAction(req.params.id, version));
    }
    const [row] = await actions.resolveReviewedActions([{ id: req.params.id, version }], "reject");
    return present(row);
  });

  for (const decision of ["approve", "reject"] as const) {
    app.post<{ Params: { groupId: string } }>(base + "/groups/:groupId/" + decision, async (req) => {
      const { items } = parse(group, req.body);
      const results = await actions.resolveReviewedActions(items, decision, req.params.groupId);
      return results.map(present);
    });
  }

  app.post<Item>("/api/mobile/sessions/:id/cancel", async (req) => {
    const { turnId } = parse(stop, req.body);
    const cancelled = await deps.codexService.cancelSession(req.params.id, turnId);
    if (!cancelled) mobileError(409, "Il turno è cambiato o è già terminato. Aggiorna la sessione.");
    return { cancelled };
  });
}
