import { eq, isNull, sql } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { automationBillApprovals, type BillApprovalRow } from "../db/automation-approvals.js";
import { actionVersion, payloadHash, type ApprovalService } from "../services/approval.service.js";
import { nowIso, safeJsonParse } from "../utils/ids.js";
import type { ApprovalBridge, BillParameters, Execution, Invoice, Outcome, RunStatus, RunStore } from "./contracts.js";

/**
 * pending: waits for the owner. sending: the transport has it. uncertain: it may have been sent, so only
 * the owner can tell. failed: it never reached the transport. withdrawn: Toro took it back before a decision.
 */
export type BillState = "pending" | "sending" | NonNullable<BillApprovalRow["outcome"]>;

export type BillListener = (actionId: string) => void | Promise<void>;

const TTL_MINUTES = 48 * 60;
/** Wait before a card that could not be delivered is tried again. */
const ANNOUNCE_RETRY_MS = 60_000;
/** A longer value in a bill is a parsing error, or text that should not reach a message. */
const MAX_FIELD = 80;
/** One person, not a group. */
const CONTACT_JID = /^\d{5,20}@(s\.whatsapp\.net|lid)$/;

const ACTIVE: readonly RunStatus[] = ["queued", "running", "waiting_for_login", "waiting_for_approval"];

const OUTCOMES: Record<NonNullable<BillApprovalRow["outcome"]>, Outcome & { status: RunStatus }> = {
  executed: { status: "succeeded", result: "share_sent" },
  rejected: { status: "rejected", result: "owner_rejected" },
  expired: { status: "expired", result: "approval_expired" },
  failed: { status: "failed", result: "send_not_started" },
  uncertain: { status: "uncertain", result: "delivery_uncertain" },
  withdrawn: { status: "review", result: "approval_withdrawn" },
};
const WAITING: Outcome = { status: "waiting_for_approval", result: "waiting_for_owner" };
const DUPLICATE: Outcome = { status: "succeeded", result: "duplicate_bill" };
const review = (result: string): Outcome => ({ status: "review", result });

const euros = (cents: number) => `EUR ${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** Bills come from PDFs: keep one visible line, so a value cannot imitate another field. */
function field(value: string): string {
  const clean = value.normalize("NFKC").replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();
  return clean.length <= MAX_FIELD ? clean : "";
}

/**
 * Turns a validated bill into one WhatsApp message that only the owner's confirmation in Telegram sends.
 * The approval's own handler sends it. Everything here only observes the result, so repeating a run or a
 * reconciliation, or restarting, never sends anything.
 *
 * Create it only in the process that owns the WhatsApp connection: an approved bill that this process is
 * not sending counts as interrupted. Call reconcile() on start, after onProposed(), and then regularly:
 * approvals trigger it on their own, but pausing, editing or cancelling an automation does not.
 */
export class BillApprovals implements ApprovalBridge {
  private readonly listeners = new Set<BillListener>();
  /** Cards on their way to Telegram. Afterwards ApprovalService.trackCard remembers them across restarts. */
  private readonly announced = new Set<string>();

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: RunStore,
    private readonly approvals: ApprovalService,
    private readonly enabled: () => boolean,
    private readonly transportReady: () => boolean = () => true,
  ) {
    // Keep the card pending while offline. No delivery has been attempted yet.
    approvals.setBillGate(id => this.refusal(id) ?? (this.transportReady() ? null :
      "WhatsApp is unavailable. Reconnect and confirm again."));
    // Inside a transaction the change is not final yet, and whoever opened it follows up
    approvals.onChange(() => {
      if (!database.sqlite.inTransaction) this.reconcile();
    });
  }

  /**
   * Called after commit with each bill that needs a Telegram card, and again after a restart until
   * ApprovalService.trackCard has recorded one. Return the promise of the send, so a failure is retried.
   */
  onProposed(listener: BillListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** What happened to a bill, or null if the action is not one. */
  state(actionId: string): BillState | null {
    const link = this.link(actionId);
    return link && this.stateOf(link);
  }

  propose(ctx: Execution, invoiceId: string, invoice: Invoice, shareCents: number): Outcome {
    if (ctx.run.preview || ctx.config.mode !== "live") return { status: "succeeded", result: "preview_no_approval" };
    this.approvals.expireStaleActions();
    const { outcome, card } = this.database.sqlite.transaction(() => {
      ctx.guard();
      return this.proposeOnce(ctx, invoiceId, invoice, shareCents);
    }).immediate();
    if (card && !this.database.sqlite.inTransaction) this.announce(card);
    return outcome;
  }

  private proposeOnce(
    ctx: Execution, invoiceId: string, invoice: Invoice, shareCents: number
  ): { outcome: Outcome; card?: string } {
    if (!this.enabled()) return { outcome: review("automations_disabled") };
    const config = this.store.get(ctx.config.id);
    if (config.retired || !config.enabled || config.mode !== "live" || config.revision !== ctx.run.revision) {
      return { outcome: review("automation_changed") };
    }
    const message = this.compose(config.parameters as Partial<BillParameters>, invoice, shareCents);
    if (typeof message === "string") return { outcome: review(message) };

    const previous = this.database.db.select().from(automationBillApprovals)
      .where(eq(automationBillApprovals.invoiceId, invoiceId)).orderBy(sql`rowid DESC`).limit(1).get();
    if (previous) {
      const own = previous.runId === ctx.run.id;
      const same = previous.payloadHash === payloadHash(JSON.stringify(message.payload));
      const state = this.stateOf(previous);
      switch (state) {
        case "pending":
          if (this.isStale(previous) || (own && !same)) break;
          if (own) return { outcome: WAITING, card: previous.actionId };
          return { outcome: same ? DUPLICATE : review("bill_already_proposed") };
        case "sending":
          if (own) return { outcome: WAITING };
          return { outcome: same ? DUPLICATE : review("bill_already_proposed") };
        case "uncertain":
          return { outcome: own ? OUTCOMES.uncertain : review("earlier_delivery_uncertain") };
        case "executed":
          if (!same) return { outcome: review("bill_already_sent") };
          return { outcome: own ? OUTCOMES.executed : DUPLICATE };
        case "rejected":
          // He said no to exactly this message: another copy of the bill does not ask again
          if (same) return { outcome: OUTCOMES.rejected };
      }
      // Nothing was sent and nothing can be: close the old proposal and ask again
      if (state === "pending") this.approvals.withdrawBill(previous.actionId);
      if (!previous.outcome) this.settle(previous, true);
    }

    const action = this.approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      ...message,
      requestedBy: "automation",
      ttlMinutes: TTL_MINUTES,
      bill: { invoiceId, runId: ctx.run.id, automationId: config.id, revision: config.revision },
    });
    return { outcome: WAITING, card: action.id };
  }

  /** Records decisions and deliveries in the runs, takes back stale bills and shows the ones without a card. */
  reconcile(): void {
    this.approvals.expireStaleActions();
    const open = this.database.db.select().from(automationBillApprovals).where(isNull(automationBillApprovals.outcome)).all();
    const errors: unknown[] = [];
    for (const { actionId } of open) {
      try {
        const showCard = this.database.sqlite.transaction(() => {
          const link = this.link(actionId);
          if (!link || link.outcome) return false;
          if (this.stateOf(link) === "pending" && this.isStale(link)) this.approvals.withdrawBill(actionId);
          this.settle(link);
          return this.stateOf(link) === "pending" && this.refusal(actionId) === null;
        }).immediate();
        if (showCard) this.announce(actionId);
      } catch (err) {
        errors.push(err);
      }
    }
    // One broken bill must not keep the others waiting
    if (errors.length > 0) throw new AggregateError(errors, `Could not reconcile ${errors.length} bill(s)`);
  }

  /**
   * Hands a decided bill's result to its run. A run that is queued or working reads the result itself when
   * it proposes the bill again, so its link stays open unless `close` says that nobody will.
   */
  private settle(link: BillApprovalRow, close = false): void {
    const outcome = this.stateOf(link);
    if (outcome === "pending" || outcome === "sending") return;
    const { status, result } = OUTCOMES[outcome];
    const told = this.store.resolve(link.runId, "waiting_for_approval", status, result);
    if (!told && !close && ACTIVE.includes(this.store.run(link.runId).status)) return;
    this.announced.delete(link.actionId);
    this.database.db.update(automationBillApprovals).set({ outcome, settledAt: nowIso() })
      .where(eq(automationBillApprovals.actionId, link.actionId)).run();
  }

  private link(actionId: string): BillApprovalRow | null {
    return this.database.db.select().from(automationBillApprovals)
      .where(eq(automationBillApprovals.actionId, actionId)).get() ?? null;
  }

  private stateOf(link: BillApprovalRow): BillState {
    if (link.outcome) return link.outcome;
    const action = this.approvals.getAction(link.actionId);
    const result = safeJsonParse<{ uncertain?: unknown; dismissed?: unknown }>(action?.resultJson, {});
    switch (action?.status) {
      case "pending":
      case "executed":
      case "expired": return action.status;
      case "rejected": return result.dismissed ? "withdrawn" : "rejected";
      case "failed": return result.uncertain ? "uncertain" : "failed";
      case "approved": return this.approvals.isSending(link.actionId) ? "sending" : "uncertain";
      default: return "uncertain"; // the action is gone and nobody saw how it ended
    }
  }

  /** The bill, its automation or its run is no longer what the owner was shown. */
  private isStale(link: BillApprovalRow): boolean {
    const action = this.approvals.getAction(link.actionId);
    const config = this.store.get(link.automationId);
    return !action || actionVersion(action) !== link.version || config.retired || config.revision !== link.revision ||
      !ACTIVE.includes(this.store.run(link.runId).status);
  }

  private refusal(actionId: string): string | null {
    const link = this.link(actionId);
    if (!link) return "This is not a bill.";
    if (!this.enabled()) return "Automations are off.";
    if (this.isStale(link)) return "The automation changed or was cancelled. The bill needs a new review.";
    const config = this.store.get(link.automationId);
    const run = this.store.run(link.runId);
    if (config.mode !== "live" || run.preview) return "A preview cannot send anything.";
    if (!config.enabled) return "The automation is paused. Resume it, then confirm.";
    return run.status === "waiting_for_approval" ? null : "The bill is still being prepared. Try again in a moment.";
  }

  /** The message and its review text, or the code of what is wrong with the bill. */
  private compose(parameters: Partial<BillParameters>, invoice: Invoice, shareCents: number) {
    const { recipient, shareBps } = parameters;
    if (typeof recipient !== "string" || !CONTACT_JID.test(recipient)) return "invalid_recipient";
    const { currency, totalCents } = invoice;
    if (currency !== "EUR" || !Number.isSafeInteger(totalCents) || totalCents <= 0) return "invalid_amount";
    // The recipient's share rounds down: a leftover cent stays with the owner
    if (!Number.isInteger(shareBps) || shareCents !== Math.floor((totalCents * shareBps!) / 10_000) ||
      shareCents <= 0 || shareCents > totalCents) return "share_mismatch";
    const [provider, number, period, due] = [invoice.provider, invoice.number, invoice.period, invoice.due].map(field);
    if (!provider || !number || !period || !due) return "invalid_bill";

    const total = euros(totalCents);
    const share = euros(shareCents);
    const title = this.database.sqlite.prepare("SELECT title FROM conversations WHERE source = 'whatsapp' AND external_id = ?")
      .pluck().get(recipient) as string | undefined;
    const name = field(title ?? "");
    const text = `Bolletta ${provider} (${period}): totale ${total}, la tua quota è ${share}.`;
    return {
      payload: { jid: recipient, text, bill: { provider, number, period, due, currency, totalCents, shareCents } },
      previewText: [
        `Bill share on WhatsApp to ${name && name !== recipient ? `${name} (${recipient})` : recipient}`,
        `Provider: ${provider}`, `Bill: ${number}`, `Period: ${period}`, `Due: ${due}`,
        `Total: ${total}`, `Share: ${share}`, `"${text}"`,
      ].join("\n"),
    };
  }

  private announce(actionId: string): void {
    if (this.listeners.size === 0 || this.announced.has(actionId) || this.approvals.hasCard(actionId)) return;
    this.announced.add(actionId);
    const deliveries = [...this.listeners].map(async (listener) => listener(actionId));
    void Promise.all(deliveries).catch(() => {
      setTimeout(() => this.announced.delete(actionId), ANNOUNCE_RETRY_MS).unref();
    });
  }
}
