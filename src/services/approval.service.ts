import { createHash } from "node:crypto";
import { and, desc, eq, lte } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { automationBillApprovals } from "../db/automation-approvals.js";
import { pendingActions, type PendingActionRow } from "../db/schema.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";

export type PendingActionType =
  | "save_memory"
  | "create_reminder"
  | "create_goal"
  | "start_t3_thread"
  | "continue_t3_thread"
  | "start_codex_session"
  | "continue_codex_session"
  | "send_email"
  | "send_telegram_message"
  | "send_whatsapp_message"
  | "external_mcp_tool"
  | "delete_calendar_event";

/** Proposals that start coding work: Edoardo can edit the prompt, then an agent runs with it. */
export const CODING_ACTIONS: PendingActionType[] = [
  "start_t3_thread", "continue_t3_thread", "start_codex_session", "continue_codex_session",
];

export function isCodingAction(actionType: string): boolean {
  return (CODING_ACTIONS as string[]).includes(actionType);
}

/** propose_t3_thread keeps its prompt in memory only; proposals from chats store it and can be edited. */
export function hasStoredPrompt(row: Pick<PendingActionRow, "payloadJson">): boolean {
  return typeof safeJsonParse<{ prompt?: unknown }>(row.payloadJson, {}).prompt === "string";
}

export type ActionHandler = (
  payload: Record<string, unknown>,
  action: PendingActionRow
) => Promise<unknown>;

export interface CreatePendingActionInput {
  groupId?: string | null;
  actionType: PendingActionType;
  projectId?: string | null;
  sourceConversationId?: string | null;
  payload: Record<string, unknown>;
  previewText: string;
  requestedBy?: "triage" | "brain" | "api" | "mcp" | "automation";
  ttlMinutes?: number;
  replyLink?: CodexReplyLink;
  /** Makes it a bill: only approveBill() can send it, and nobody can edit it. */
  bill?: BillLink;
}

export interface BillLink {
  invoiceId: string;
  runId: string;
  automationId: string;
  revision: number;
}

/** Why a bill cannot be sent now, or null. Runs inside the transaction that claims the approval. */
export type BillGate = (id: string) => string | null;

export interface CodexReplyLink {
  proposalId: string;
  sessionId: string;
  messageId: string | null;
  phase: "ack" | "reply";
}

export interface ActionResolutionResult {
  action: PendingActionRow;
  executed: boolean;
  result?: unknown;
  error?: string;
  /** A bill whose transport failed midway: it may have arrived, so check the chat before anything else. */
  uncertain?: true;
}

export interface ReviewedAction {
  id: string;
  version: string;
  edit?: { payload: Record<string, unknown>; previewText: string };
}

/** Covers the destination, contents, attachments and scope, including edits made in Telegram. */
export function actionVersion(row: PendingActionRow): string {
  return createHash("sha256").update(JSON.stringify([
    row.id, row.groupId, row.actionType, row.sourceConversationId, row.projectId,
    row.payloadJson, row.previewText, row.expiresAt,
  ])).digest("base64url");
}

/** What a bill sends and to whom, whichever action carries it. */
export function payloadHash(payloadJson: string): string {
  return createHash("sha256").update(payloadJson).digest("base64url");
}

/** Why a reply draft left the queue without a decision on the draft itself. */
export type DraftDismissReason = "answered_in_chat" | "alert_dismissed" | "superseded";

export interface ChatDraftTarget {
  source: string;
  externalId: string;
}

/** A Telegram message that shows proposals with buttons. */
export interface ActionCard {
  chatId: string;
  messageId: number;
  /** delete: an approval prompt only. strip: keep the text, drop the buttons. */
  mode: "delete" | "strip";
}

/** Which proposals answer a chat: `match` compares them with the chat's external ID. */
const DRAFT_TARGETS: Record<string, { actionType: PendingActionType; match: string; writtenAt?: string }> = {
  telegram_user: { actionType: "send_telegram_message", match: "json_extract(payload_json, '$.externalChatId') = ?" },
  whatsapp: { actionType: "send_whatsapp_message", match: "json_extract(payload_json, '$.jid') = ?" },
  // Replies can go to another address than the sender's (Reply-To): follow the conversation instead
  email: {
    actionType: "send_email",
    match: "source_conversation_id = (SELECT id FROM conversations WHERE source = 'email' AND external_id = ?)",
    // His own answer is noticed minutes later, maybe after the draft was written: what counts is
    // whether the email the draft answers was already there
    writtenAt: `COALESCE((SELECT sent_at FROM messages WHERE id = json_extract(payload_json, '$.sourceMessageId')), created_at)`,
  },
};
/** Toro wrote the text and Edoardo has not touched it. SQL and isUntouchedDraft must agree. */
const UNTOUCHED = "json_extract(payload_json, '$.autoDraft') IS NOT NULL AND json_extract(payload_json, '$.autoDraft') = json_extract(payload_json, '$.text')";

const NOT_A_BILL = "id NOT IN (SELECT action_id FROM automation_bill_approvals)";
const BILL_ONLY_IN_TELEGRAM = "Only Edoardo can confirm a bill, with the button on its Telegram card.";

export function isUntouchedDraft(row: Pick<PendingActionRow, "payloadJson">): boolean {
  const { autoDraft, text } = safeJsonParse<{ autoDraft?: unknown; text?: unknown }>(row.payloadJson, {});
  return typeof autoDraft === "string" && autoDraft === text;
}

/** How long after approving a draft its own echo from the chat is still recognised. */
const OWN_ECHO_MS = 10 * 60_000;

export class ReviewConflict extends Error {
  constructor(readonly statusCode: 403 | 404 | 409 | 410 = 409) {
    super(statusCode === 403 ? "Questa bolletta si conferma solo dal bot Telegram."
      : statusCode === 404 ? "Proposta non trovata."
      : statusCode === 410 ? "Proposta scaduta."
      : "La proposta è cambiata o è già stata gestita. Aggiorna prima di procedere.");
  }
}

export class ApprovalService {
  private readonly handlers = new Map<PendingActionType, ActionHandler>();
  private readonly listeners = new Set<() => void>();
  /** Actions whose handler is running in this process. */
  private readonly sending = new Set<string>();
  private billGate: BillGate | null = null;

  constructor(private readonly database: ToroDatabase) {
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS codex_reply_links (
        action_id TEXT PRIMARY KEY REFERENCES pending_actions(id) ON DELETE CASCADE,
        proposal_id TEXT NOT NULL REFERENCES pending_actions(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        phase TEXT NOT NULL CHECK(phase IN ('ack','reply')),
        UNIQUE(proposal_id, phase)
      );
      CREATE INDEX IF NOT EXISTS codex_reply_session_idx ON codex_reply_links(session_id);
      CREATE TABLE IF NOT EXISTS alert_drafts (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        action_id TEXT NOT NULL REFERENCES pending_actions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS action_cards (
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        action_id TEXT NOT NULL REFERENCES pending_actions(id) ON DELETE CASCADE,
        mode TEXT NOT NULL CHECK(mode IN ('delete','strip')),
        PRIMARY KEY(chat_id, message_id, action_id)
      );
      CREATE INDEX IF NOT EXISTS action_cards_action_idx ON action_cards(action_id);
    `);
  }

  /**
   * Edoardo handled the chat himself: he wrote or reacted there outside Toro, or closed its alert.
   * Every reply draft for that chat queued before then is stale: it leaves the queue as
   * rejected, with the reason in its result. A message Toro just sent for an approved
   * draft (`ownText` matches it) is not his own reply and dismisses nothing.
   * A bill answers no message, so it stays.
   */
  dismissChatDrafts(
    target: ChatDraftTarget,
    input: { at: string; reason: DraftDismissReason; ownText?: string }
  ): PendingActionRow[] {
    const kind = DRAFT_TARGETS[target.source];
    if (!kind || !target.externalId) return [];
    const ownText = input.ownText?.trim();
    const dismissed = this.database.sqlite.transaction(() => {
      if (ownText) {
        const echo = this.database.sqlite.prepare(`
          SELECT 1 FROM pending_actions
          WHERE action_type = ? AND ${kind.match}
            AND status IN ('approved', 'executed', 'failed') AND resolved_at >= ?
            AND trim(json_extract(payload_json, '$.text')) = ?
          LIMIT 1
        `).get(kind.actionType, target.externalId, new Date(Date.now() - OWN_ECHO_MS).toISOString(), ownText);
        if (echo) return [];
      }
      const ids = this.database.sqlite.prepare(`
        SELECT id FROM pending_actions
        WHERE status = 'pending' AND action_type = ? AND ${kind.match}
          AND ${kind.writtenAt ?? "created_at"} <= ?
      `).pluck().all(kind.actionType, target.externalId, input.at) as string[];
      return this.withdraw(ids, input.reason);
    }).immediate();
    if (dismissed.length > 0) this.emitChange();
    return dismissed;
  }

  private withdraw(ids: string[], reason: DraftDismissReason): PendingActionRow[] {
    const ts = nowIso();
    const stmt = this.database.sqlite.prepare(`
      UPDATE pending_actions SET status = 'rejected', resolved_at = ?, result_json = ?
      WHERE id = ? AND status = 'pending' AND ${NOT_A_BILL}
    `);
    const result = JSON.stringify({ dismissed: reason });
    return ids.filter((id) => stmt.run(ts, result, id).changes === 1).map((id) => this.getAction(id)!);
  }

  /**
   * Toro wrote a new email reply: the ones it wrote before for that sender (or that email) from the same
   * account are obsolete. What Edoardo, or ChatGPT for him, wrote or changed stays, and so does `keep`.
   * Call it once the new draft is stored, so a failed generation loses nothing.
   */
  supersedeEmailDrafts(current: PendingActionRow, keep: string[] = []): PendingActionRow[] {
    if (current.actionType !== "send_email" || !isUntouchedDraft(current)) return [];
    const superseded = this.database.sqlite.transaction(() => this.withdraw(this.database.sqlite.prepare(`
      SELECT old.id FROM pending_actions old JOIN pending_actions new ON new.id = ?
      WHERE old.id != new.id AND old.id NOT IN (SELECT value FROM json_each(?))
        AND old.status = 'pending' AND old.action_type = 'send_email'
        AND old.id IN (SELECT id FROM pending_actions WHERE ${UNTOUCHED})
        AND json_extract(old.payload_json, '$.accountSlug') = json_extract(new.payload_json, '$.accountSlug')
        AND (old.source_conversation_id = new.source_conversation_id
          OR json_extract(old.payload_json, '$.inReplyTo') = json_extract(new.payload_json, '$.inReplyTo'))
    `).pluck().all(current.id, JSON.stringify(keep)) as string[], "superseded")).immediate();
    if (superseded.length > 0) this.emitChange();
    return superseded;
  }

  /** True while an email reply to this sender that Edoardo wrote, asked ChatGPT for or changed waits for approval. */
  hasOwnEmailDraft(conversationId: string, accountSlug: string): boolean {
    return Boolean(this.database.sqlite.prepare(`
      SELECT 1 FROM pending_actions
      WHERE status = 'pending' AND expires_at > ? AND action_type = 'send_email' AND source_conversation_id = ?
        AND json_extract(payload_json, '$.accountSlug') = ? AND NOT (${UNTOUCHED}) LIMIT 1
    `).get(nowIso(), conversationId, accountSlug));
  }

  /** The reply to an email that waits for approval, whoever prepared it (Toro, ChatGPT or Edoardo). */
  openEmailReply(inReplyTo: string | null): PendingActionRow | null {
    const id = inReplyTo && this.database.sqlite.prepare(`
      SELECT id FROM pending_actions
      WHERE status = 'pending' AND expires_at > ? AND action_type = 'send_email' AND json_extract(payload_json, '$.inReplyTo') = ?
      ORDER BY created_at DESC LIMIT 1
    `).pluck().get(nowIso(), inReplyTo) as string | undefined;
    return id ? this.getAction(id) : null;
  }

  /** The email accounts where a reply to a known sender waits for approval. */
  accountsWithReplies(): string[] {
    return this.database.sqlite.prepare(`
      SELECT DISTINCT json_extract(payload_json, '$.accountSlug') FROM pending_actions
      WHERE status = 'pending' AND expires_at > ? AND action_type = 'send_email' AND source_conversation_id IS NOT NULL
    `).pluck().all(nowIso()) as string[];
  }

  /** Remembers a Telegram message whose buttons act on these proposals. */
  trackCard(card: ActionCard, actionIds: string[]): void {
    const stmt = this.database.sqlite.prepare(`
      INSERT OR IGNORE INTO action_cards(chat_id, message_id, action_id, mode)
      SELECT ?, ?, id, ? FROM pending_actions WHERE id = ?
    `);
    this.database.sqlite.transaction(() => {
      for (const id of actionIds) stmt.run(card.chatId, card.messageId, card.mode, id);
    })();
  }

  /** The card is being answered by its own buttons: it updates itself, so stop tracking it. */
  untrackCard(chatId: string, messageId: number): void {
    this.database.sqlite.prepare("DELETE FROM action_cards WHERE chat_id = ? AND message_id = ?").run(chatId, messageId);
  }

  /**
   * Cards none of whose proposals is still pending (decided elsewhere, dismissed or expired).
   * They are returned once: tracking stops here.
   */
  takeSettledCards(): ActionCard[] {
    return this.database.sqlite.transaction(() => {
      const cards = this.database.sqlite.prepare(`
        SELECT c.chat_id AS chatId, c.message_id AS messageId, MAX(c.mode) AS mode
        FROM action_cards c JOIN pending_actions a ON a.id = c.action_id
        GROUP BY c.chat_id, c.message_id
        HAVING SUM(a.status = 'pending' AND a.expires_at > ?) = 0
      `).all(nowIso()) as ActionCard[];
      const drop = this.database.sqlite.prepare("DELETE FROM action_cards WHERE chat_id = ? AND message_id = ?");
      for (const card of cards) drop.run(card.chatId, card.messageId);
      return cards;
    }).immediate();
  }

  /**
   * Approval cards where only some proposals are still pending, with those that are. The settled ones
   * are no longer tracked: the caller redraws the card without them.
   */
  takeTrimmedCards(): Array<ActionCard & { pendingIds: string[] }> {
    return this.database.sqlite.transaction(() => {
      const now = nowIso();
      const rows = this.database.sqlite.prepare(`
        SELECT c.chat_id AS chatId, c.message_id AS messageId, c.mode, json_group_array(a.id)
          FILTER (WHERE a.status = 'pending' AND a.expires_at > @now) AS pending
        FROM action_cards c JOIN pending_actions a ON a.id = c.action_id
        WHERE c.mode = 'delete' GROUP BY c.chat_id, c.message_id
        HAVING json_array_length(pending) BETWEEN 1 AND COUNT(*) - 1
      `).all({ now }) as Array<ActionCard & { pending: string }>;
      const drop = this.database.sqlite.prepare(`
        DELETE FROM action_cards WHERE chat_id = ? AND message_id = ? AND action_id NOT IN (SELECT value FROM json_each(?))
      `);
      return rows.map(({ pending, ...card }) => {
        drop.run(card.chatId, card.messageId, pending);
        return { ...card, pendingIds: JSON.parse(pending) as string[] };
      });
    }).immediate();
  }

  /** Subscribes to pending action changes (used to keep the live ⚙️ Jobs dashboard in sync). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // never let a listener break approvals
      }
    }
  }

  registerHandler(actionType: PendingActionType, handler: ActionHandler): void {
    this.handlers.set(actionType, handler);
  }

  // T3 owns the prompt. A restart invalidates outstanding proposals.
  private readonly t3Proposals = new Map<string, { previewText: string; run: ActionHandler }>();

  proposeT3Thread(input: CreatePendingActionInput & { actionType: "start_t3_thread" }, run: ActionHandler) {
    const row = this.createPendingAction({ ...input, previewText: "T3 proposal unavailable. Please propose again." });
    this.t3Proposals.set(row.id, { previewText: input.previewText, run });
    setTimeout(() => this.t3Proposals.delete(row.id), Math.max(0, Date.parse(row.expiresAt) - Date.now())).unref();
    return this.withPreview(row);
  }

  private withPreview(row: PendingActionRow) {
    const proposal = this.t3Proposals.get(row.id);
    return proposal && row.status === "pending" ? { ...row, previewText: proposal.previewText } : row;
  }

  createPendingAction(input: CreatePendingActionInput): PendingActionRow {
    const ts = nowIso();
    const ttlMs = (input.ttlMinutes ?? 120) * 60_000;
    const row: PendingActionRow = {
      id: newId("act"),
      groupId: input.groupId ?? null,
      actionType: input.actionType,
      projectId: input.projectId ?? null,
      sourceConversationId: input.sourceConversationId ?? null,
      payloadJson: JSON.stringify(input.payload),
      previewText: input.previewText,
      status: "pending",
      requestedBy: input.requestedBy ?? "brain",
      expiresAt: new Date(Date.parse(ts) + ttlMs).toISOString(),
      resolvedAt: null,
      resultJson: null,
      createdAt: ts,
    };

    const link = input.replyLink;
    this.database.sqlite.transaction(() => {
      this.database.db.insert(pendingActions).values(row).run();
      if (link) {
        this.database.sqlite.prepare(`
          INSERT INTO codex_reply_links(action_id, proposal_id, session_id, message_id, phase)
          VALUES(?, ?, ?, (SELECT id FROM messages WHERE id = ? AND conversation_id = ?), ?)
        `).run(row.id, link.proposalId, link.sessionId, link.messageId, row.sourceConversationId, link.phase);
      }
      if (input.bill) {
        this.database.db.insert(automationBillApprovals).values({
          ...input.bill, actionId: row.id, version: actionVersion(row), payloadHash: payloadHash(row.payloadJson), createdAt: ts,
        }).run();
      }
    })();
    this.emitChange();
    return row;
  }

  createActionBatch(items: Omit<CreatePendingActionInput, "groupId">[]): {
    groupId: string;
    actions: PendingActionRow[];
  } {
    const groupId = newId("grp");
    const actions = items.map((item) => this.createPendingAction({ ...item, groupId }));
    return { groupId, actions };
  }

  assignGroupToActions(actionIds: string[]): string {
    const groupId = newId("grp");
    const stmt = this.database.sqlite.prepare(
      `UPDATE pending_actions SET group_id = ? WHERE id = ? AND ${NOT_A_BILL}`
    );
    for (const id of actionIds) {
      stmt.run(groupId, id);
    }
    return groupId;
  }

  /** Change a proposal before it is approved (e.g. Edoardo edits the Codex prompt or the reply). */
  updatePendingAction(id: string, payload: Record<string, unknown>, previewText: string, version?: string): PendingActionRow | null {
    this.expireStaleActions();
    const updated = this.database.sqlite.transaction(() => {
      const current = this.getAction(id);
      if (!current || current.status !== "pending" || current.expiresAt <= nowIso()) return null;
      if (this.isBill(id)) return null;
      if (current.actionType === "start_t3_thread" && !hasStoredPrompt(current)) return null;
      if (version && version !== actionVersion(current)) return null;
      this.database.sqlite
        .prepare(`UPDATE pending_actions SET payload_json = ?, preview_text = ? WHERE id = ? AND status = 'pending'`)
        .run(JSON.stringify(payload), previewText, id);
      return this.getAction(id);
    }).immediate();
    if (updated) this.emitChange();
    return updated;
  }

  getAction(id: string): PendingActionRow | null {
    const row = this.database.db.select().from(pendingActions).where(eq(pendingActions.id, id)).get();
    return row ? this.withPreview(row) : null;
  }

  getAlertDraft(messageId: string): PendingActionRow | null {
    const id = this.database.sqlite.prepare("SELECT action_id FROM alert_drafts WHERE message_id = ?")
      .pluck().get(messageId) as string | undefined;
    return id ? this.getAction(id) : null;
  }

  /** The reply to this message that waits for approval, if any. */
  openAlertDraft(messageId: string | null | undefined): PendingActionRow | null {
    const draft = messageId ? this.getAlertDraft(messageId) : null;
    return draft?.status === "pending" && draft.expiresAt > nowIso() ? draft : null;
  }

  linkAlertDraft(messageId: string, actionId: string): void {
    this.database.sqlite.prepare(`
      INSERT INTO alert_drafts (message_id, action_id) VALUES (?, ?)
      ON CONFLICT(message_id) DO UPDATE SET action_id = excluded.action_id
    `).run(messageId, actionId);
  }

  /** Telegram confirms its inline draft. Claim the same message as Android,
   * even when a different draft for the alert was already open on the phone. */
  prepareAlertReply(messageId: string, input: CreatePendingActionInput): PendingActionRow | null {
    this.expireStaleActions();
    return this.database.sqlite.transaction(() => {
      const current = this.getAlertDraft(messageId);
      if (current && !["expired", "rejected"].includes(current.status)) {
        if (current.actionType !== input.actionType || current.sourceConversationId !== input.sourceConversationId) return null;
        return this.updatePendingAction(current.id, input.payload, input.previewText, actionVersion(current));
      }
      const action = this.createPendingAction(input);
      this.linkAlertDraft(messageId, action.id);
      return action;
    }).immediate();
  }

  getReplyLink(id: string): CodexReplyLink | undefined {
    return this.database.sqlite.prepare(`
      SELECT proposal_id AS proposalId, session_id AS sessionId, message_id AS messageId, phase
      FROM codex_reply_links WHERE action_id = ?
    `).get(id) as CodexReplyLink | undefined;
  }

  getReplyIds(proposalId: string): { ackActionId?: string; replyActionId?: string } {
    const rows = this.database.sqlite.prepare(`
      SELECT action_id AS id, phase FROM codex_reply_links WHERE proposal_id = ?
    `).all(proposalId) as { id: string; phase: string }[];
    return {
      ackActionId: rows.find((row) => row.phase === "ack")?.id,
      replyActionId: rows.find((row) => row.phase === "reply")?.id,
    };
  }

  listPendingActions(limit: number = 30): PendingActionRow[] {
    this.expireStaleActions();
    return this.database.db
      .select()
      .from(pendingActions)
      .where(eq(pendingActions.status, "pending"))
      .orderBy(desc(pendingActions.createdAt))
      .limit(limit)
      .all().map((row) => this.withPreview(row));
  }

  listGroupActions(groupId: string): PendingActionRow[] {
    return this.database.db
      .select()
      .from(pendingActions)
      .where(eq(pendingActions.groupId, groupId))
      .all().map((row) => this.withPreview(row));
  }

  expireStaleActions(referenceIso: string = nowIso()): number {
    const res = this.database.db
      .update(pendingActions)
      .set({ status: "expired", resolvedAt: referenceIso })
      .where(and(eq(pendingActions.status, "pending"), lte(pendingActions.expiresAt, referenceIso)))
      .run();
    if (res.changes > 0) this.emitChange();
    return res.changes;
  }

  /** The item exactly as reviewed, about to be edited or approved. Call it before spending a model on it. */
  requirePendingAction(item: ReviewedAction): PendingActionRow {
    if (this.isBill(item.id)) throw new ReviewConflict(403);
    return this.requireReviewed(item);
  }

  private requireReviewed({ id, version }: ReviewedAction): PendingActionRow {
    const row = this.getAction(id);
    if (!row) throw new ReviewConflict(404);
    if (row.status === "expired" || (row.status === "pending" && row.expiresAt <= nowIso())) {
      throw new ReviewConflict(410);
    }
    if (row.status !== "pending" || actionVersion(row) !== version) throw new ReviewConflict();
    return row;
  }

  /**
   * Claim exactly the items displayed and confirmed on the phone, or none.
   * No writes (including an edited draft) are visible before the claim commits.
   * External I/O happens only after commit and is never retried automatically.
   */
  async resolveReviewedActions(
    items: ReviewedAction[],
    decision: "approve" | "reject",
    groupId?: string
  ): Promise<PendingActionRow[]> {
    this.expireStaleActions();
    const claimed = this.database.sqlite.transaction(() => {
      if (!items.length || new Set(items.map((item) => item.id)).size !== items.length) throw new ReviewConflict();
      const stmt = this.database.sqlite.prepare(`
        UPDATE pending_actions SET status = ?, resolved_at = ?, payload_json = ?, preview_text = COALESCE(?, preview_text)
        WHERE id = ? AND status = 'pending' AND expires_at > ?
      `);
      return items.map((item) => {
        // A bill can be refused anywhere, never edited or approved here
        const row = decision === "approve" || item.edit ? this.requirePendingAction(item) : this.requireReviewed(item);
        if (item.edit && row.actionType === "start_t3_thread" && !hasStoredPrompt(row)) throw new ReviewConflict();
        if (groupId && row.groupId !== groupId) throw new ReviewConflict();
        const ts = nowIso();
        const status = decision === "approve" ? "approved" : "rejected";
        const updated = stmt.run(status, ts,
          item.edit ? JSON.stringify(item.edit.payload) : row.payloadJson,
          item.edit?.previewText ?? null, item.id, ts);
        if (updated.changes !== 1) throw new ReviewConflict();
        return this.getAction(item.id)!;
      });
    }).immediate();
    this.emitChange();
    if (decision === "reject") {
      for (const row of claimed) this.t3Proposals.delete(row.id);
      return claimed;
    }
    const resolved: PendingActionRow[] = [];
    for (const action of claimed) resolved.push((await this.executeClaimedAction(action)).action);
    return resolved;
  }

  approveAction(id: string, version?: string): Promise<ActionResolutionResult> {
    return this.claimAndExecute(id, version, () => this.isBill(id) ? BILL_ONLY_IN_TELEGRAM : null);
  }

  /**
   * Sends a bill once. Call it only for the owner's tap on the bill's Telegram card, never from an API, a
   * tool or a model. `version` is the actionVersion() of the card, or its first 20 characters or more.
   * A refusal leaves the bill pending. Once claimed it is never sent again, whatever happens to the send.
   */
  approveBill(id: string, version: string): Promise<ActionResolutionResult> {
    return this.claimAndExecute(id, version, (action) => {
      const reviewed = this.database.db.select({ version: automationBillApprovals.version }).from(automationBillApprovals)
        .where(eq(automationBillApprovals.actionId, id)).get();
      if (!reviewed) return "This is not a bill.";
      if (!version || reviewed.version !== actionVersion(action)) return "The bill changed. It needs a new review.";
      return this.billGate ? this.billGate(id) : "Automations are off.";
    });
  }

  /** True for a bill proposed by an automation, also when it is no longer pending. */
  isBill(id: string): boolean {
    return this.database.sqlite.prepare("SELECT 1 FROM automation_bill_approvals WHERE action_id = ?").get(id) !== undefined;
  }

  /** The automations decide whether a bill can go. Without a gate no bill is ever sent. */
  setBillGate(gate: BillGate): void {
    this.billGate = gate;
  }

  /** True while this process waits for the handler. An approved action that is not sending was interrupted. */
  isSending(id: string): boolean {
    return this.sending.has(id);
  }

  /** Only called after disabling new bill claims. A lost acknowledgement is reconciled on the next boot. */
  async drainBills(timeoutMs = 10_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline && [...this.sending].some(id => this.isBill(id))) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  /** The bill no longer matches its automation: take it out of the queue on every device. */
  withdrawBill(id: string): void {
    const res = this.database.sqlite.prepare(`
      UPDATE pending_actions SET status = 'rejected', resolved_at = ?, result_json = ?
      WHERE id = ? AND status = 'pending' AND NOT (${NOT_A_BILL})
    `).run(nowIso(), JSON.stringify({ dismissed: "automation_changed" }), id);
    if (res.changes > 0) this.emitChange();
  }

  /** True once a Telegram message shows this proposal. */
  hasCard(id: string): boolean {
    return this.database.sqlite.prepare("SELECT 1 FROM action_cards WHERE action_id = ? LIMIT 1").get(id) !== undefined;
  }

  private async claimAndExecute(
    id: string, version: string | undefined, refusal: (action: PendingActionRow) => string | null
  ): Promise<ActionResolutionResult> {
    this.expireStaleActions();
    const { action, error } = this.database.sqlite.transaction(() => {
      const current = this.getAction(id);
      if (!current) throw new Error(`Pending action not found: ${id}`);
      if (current.status !== "pending") return { action: current, error: `Action already ${current.status}` };
      // Telegram callbacks have a 64-byte limit and carry a short version.
      if (version && (version.length < 20 || !actionVersion(current).startsWith(version))) {
        return { action: current, error: "Draft changed. Review it in /pending." };
      }
      const refused = refusal(current);
      if (refused) return { action: current, error: refused };
      const ts = nowIso();
      const claimed = this.database.sqlite.prepare(`
        UPDATE pending_actions SET status = 'approved', resolved_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?
      `).run(ts, id, ts);
      return { action: this.getAction(id)!, error: claimed.changes ? undefined : "Action expired" };
    }).immediate();
    if (error) return { action, executed: false, error };
    return this.executeClaimedAction(action);
  }

  private async executeClaimedAction(action: PendingActionRow): Promise<ActionResolutionResult> {
    const { id } = action;
    const proposal = this.t3Proposals.get(id);
    this.t3Proposals.delete(id);
    const handler = proposal?.run ?? this.handlers.get(action.actionType as PendingActionType);
    if (!handler) {
      const errMsg = action.actionType === "start_t3_thread" ? "T3 proposal expired. Please propose again." : `No handler registered for action type: ${action.actionType}`;
      this.database.db
        .update(pendingActions)
        .set({ status: "failed", resultJson: JSON.stringify({ error: errMsg }) })
        .where(eq(pendingActions.id, id))
        .run();
      this.emitChange();
      return { action: this.getAction(id)!, executed: false, error: errMsg };
    }

    const payload = safeJsonParse<Record<string, unknown>>(action.payloadJson, {});
    // The transport may have accepted a bill before failing, so its failure is not a "not sent"
    const uncertain = this.isBill(id) ? { uncertain: true as const } : {};
    this.sending.add(id);
    try {
      const result = await handler(payload, action);
      this.database.db
        .update(pendingActions)
        .set({ status: "executed", resultJson: JSON.stringify(result ?? { ok: true }) })
        .where(eq(pendingActions.id, id))
        .run();
      this.emitChange();
      return { action: this.getAction(id)!, executed: true, result };
    } catch (err) {
      const errMsg = uncertain.uncertain ? "Delivery uncertain. Check WhatsApp before taking further action."
        : err instanceof Error ? err.message : String(err);
      this.database.db
        .update(pendingActions)
        .set({ status: "failed", resultJson: JSON.stringify({ error: errMsg, ...uncertain }) })
        .where(eq(pendingActions.id, id))
        .run();
      this.emitChange();
      return { action: this.getAction(id)!, executed: false, error: errMsg, ...uncertain };
    } finally {
      this.sending.delete(id);
    }
  }

  rejectAction(id: string): PendingActionRow | null {
    this.expireStaleActions();
    const ts = nowIso();
    const res = this.database.sqlite
      .prepare(
        `UPDATE pending_actions SET status = 'rejected', resolved_at = ? WHERE id = ? AND status = 'pending'`
      )
      .run(ts, id);
    if (res.changes > 0) {
      this.t3Proposals.delete(id);
      this.emitChange();
    }
    return this.getAction(id);
  }

  async approveGroup(groupId: string): Promise<ActionResolutionResult[]> {
    const actions = this.listGroupActions(groupId).filter((a) => a.status === "pending");
    const results: ActionResolutionResult[] = [];
    for (const action of actions) {
      results.push(await this.approveAction(action.id, actionVersion(action)));
    }
    return results;
  }

  async approveGroupByTypes(
    groupId: string,
    allowedTypes: PendingActionType[],
    rejectOthers: boolean = true
  ): Promise<ActionResolutionResult[]> {
    const actions = this.listGroupActions(groupId).filter((a) => a.status === "pending");
    const allowSet = new Set<string>(allowedTypes);
    const results: ActionResolutionResult[] = [];

    for (const action of actions) {
      if (allowSet.has(action.actionType)) {
        results.push(await this.approveAction(action.id, actionVersion(action)));
      } else if (rejectOthers) {
        this.rejectAction(action.id);
      }
    }
    return results;
  }

  rejectGroup(groupId: string): number {
    this.expireStaleActions();
    const ts = nowIso();
    const res = this.database.sqlite
      .prepare(
        `UPDATE pending_actions SET status = 'rejected', resolved_at = ? WHERE group_id = ? AND status = 'pending'`
      )
      .run(ts, groupId);
    if (res.changes > 0) this.emitChange();
    return res.changes;
  }
}
