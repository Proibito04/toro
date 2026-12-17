import { and, desc, eq, lte } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { pendingActions, type PendingActionRow } from "../db/schema.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";

export type PendingActionType =
  | "save_memory"
  | "create_reminder"
  | "create_goal"
  | "start_codex_session"
  | "continue_codex_session"
  | "send_email"
  | "send_telegram_message"
  | "send_whatsapp_message"
  | "external_mcp_tool"
  | "delete_calendar_event";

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
  requestedBy?: "triage" | "brain" | "api" | "mcp";
  ttlMinutes?: number;
}

export interface ActionResolutionResult {
  action: PendingActionRow;
  executed: boolean;
  result?: unknown;
  error?: string;
}

export class ApprovalService {
  private readonly handlers = new Map<PendingActionType, ActionHandler>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly database: ToroDatabase) {}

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
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      resolvedAt: null,
      resultJson: null,
      createdAt: ts,
    };

    this.database.db.insert(pendingActions).values(row).run();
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
      `UPDATE pending_actions SET group_id = ? WHERE id = ?`
    );
    for (const id of actionIds) {
      stmt.run(groupId, id);
    }
    return groupId;
  }

  /** Change a proposal before it is approved (e.g. Edoardo edits the Codex prompt or the reply). */
  updatePendingAction(id: string, payload: Record<string, unknown>, previewText: string): PendingActionRow | null {
    const action = this.getAction(id);
    if (!action || action.status !== "pending") return null;
    this.database.sqlite
      .prepare(`UPDATE pending_actions SET payload_json = ?, preview_text = ? WHERE id = ? AND status = 'pending'`)
      .run(JSON.stringify(payload), previewText, id);
    this.emitChange();
    return this.getAction(id);
  }

  getAction(id: string): PendingActionRow | null {
    return this.database.db.select().from(pendingActions).where(eq(pendingActions.id, id)).get() ?? null;
  }

  listPendingActions(limit: number = 30): PendingActionRow[] {
    this.expireStaleActions();
    return this.database.db
      .select()
      .from(pendingActions)
      .where(eq(pendingActions.status, "pending"))
      .orderBy(desc(pendingActions.createdAt))
      .limit(limit)
      .all();
  }

  listGroupActions(groupId: string): PendingActionRow[] {
    return this.database.db
      .select()
      .from(pendingActions)
      .where(eq(pendingActions.groupId, groupId))
      .all();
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

  async approveAction(id: string): Promise<ActionResolutionResult> {
    this.expireStaleActions();
    const ts = nowIso();

    // Atomic transition from pending -> approved prevents duplicate execution on double click.
    const claimed = this.database.sqlite
      .prepare(
        `UPDATE pending_actions SET status = 'approved', resolved_at = ? WHERE id = ? AND status = 'pending'`
      )
      .run(ts, id);

    const action = this.getAction(id);
    if (!action) {
      throw new Error(`Pending action not found: ${id}`);
    }
    if (claimed.changes === 0) {
      return {
        action,
        executed: false,
        error: `Action already ${action.status}`,
      };
    }

    const handler = this.handlers.get(action.actionType as PendingActionType);
    if (!handler) {
      const errMsg = `No handler registered for action type: ${action.actionType}`;
      this.database.db
        .update(pendingActions)
        .set({ status: "failed", resultJson: JSON.stringify({ error: errMsg }) })
        .where(eq(pendingActions.id, id))
        .run();
      this.emitChange();
      return { action: this.getAction(id)!, executed: false, error: errMsg };
    }

    const payload = safeJsonParse<Record<string, unknown>>(action.payloadJson, {});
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
      const errMsg = err instanceof Error ? err.message : String(err);
      this.database.db
        .update(pendingActions)
        .set({ status: "failed", resultJson: JSON.stringify({ error: errMsg }) })
        .where(eq(pendingActions.id, id))
        .run();
      this.emitChange();
      return { action: this.getAction(id)!, executed: false, error: errMsg };
    }
  }

  rejectAction(id: string): PendingActionRow | null {
    const ts = nowIso();
    const res = this.database.sqlite
      .prepare(
        `UPDATE pending_actions SET status = 'rejected', resolved_at = ? WHERE id = ? AND status = 'pending'`
      )
      .run(ts, id);
    if (res.changes > 0) this.emitChange();
    return this.getAction(id);
  }

  async approveGroup(groupId: string): Promise<ActionResolutionResult[]> {
    const actions = this.listGroupActions(groupId).filter((a) => a.status === "pending");
    const results: ActionResolutionResult[] = [];
    for (const action of actions) {
      results.push(await this.approveAction(action.id));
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
        results.push(await this.approveAction(action.id));
      } else if (rejectOthers) {
        this.rejectAction(action.id);
      }
    }
    return results;
  }

  rejectGroup(groupId: string): number {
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
