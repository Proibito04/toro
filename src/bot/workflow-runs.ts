import { InlineKeyboard, type Context } from "grammy";
import type { Controls, RunStatus } from "../automations/contracts.js";
import type { WorkflowMonitor } from "../automations/workflow/monitor.js";
import type { Logger } from "../utils/logger.js";
import { reasonOf } from "./automation-board.js";
import { canRetry } from "./automation-board.view.js";
import { escapeRichHtml as esc } from "./rich.js";
import type { ActionLookup } from "./workflow-changes.js";
import {
  pieces, placeKey, readTap, showAt, type Place, type Tap, type WorkflowPort, type WorkflowView,
} from "./workflow-port.js";
import {
  isPermission, renderApproval, renderCancel, renderRun, reviewText, showsWhole, versionToken, VERSION_TOKEN,
  type ApprovalState, type RunContext, type RunDetails,
} from "./workflow-runs.view.js";

const ANSWER_TTL_MS = 15 * 60_000;
const MAX_ANSWER = 4000;
const TEXT_MESSAGE = 4096;
/** Several changes in a row become one edit */
const REDRAW_MS = 400;
const RETRY_MS = 5_000;
const MAX_FAILED_EDITS = 5;
const MAX_LIVE = 30;
const SETTING = "telegram_workflow_runs";
const OVER: RunStatus[] = ["succeeded", "cancelled", "rejected", "expired"];
/** How a proposal ended, from the code its step was closed with */
const SETTLED: Record<string, ApprovalState> = { send_not_started: "failed", delivery_uncertain: "uncertain" };

interface LiveCard extends Place {
  messageId: number;
  shown?: string;
  failed?: number;
}

class Refused extends Error {}
const settled = () => new Refused("It changed or was already handled.");

/**
 * Workflow runs in Telegram: a checklist that redraws itself, questions, and the approval of single
 * actions. The rules stay in WorkflowMonitor, which compares and swaps every decision with what the
 * owner saw. This class shows it, and passes on each tap at most once.
 */
export class WorkflowRunsController {
  /** The newest checklist of each run that can still change */
  private readonly live = new Map<string, LiveCard>();
  /** Requests the owner was already told about */
  private readonly announced = new Set<string>();
  private readonly questions = new Map<string, { runId: string; inputId: string; expiresAt: number }>();
  /** Proposals with a decision on its way */
  private readonly deciding = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<void>;
  private unsubscribe?: () => void;

  constructor(
    private readonly deps: {
      monitor: Pick<WorkflowMonitor,
        "inspect" | "attention" | "onChange" | "answer" | "pause" | "resume" | "approve" | "reject" | "attachment">;
      controls: Pick<Controls, "list" | "inspect" | "history" | "cancel" | "retry">;
      port: WorkflowPort;
      settings: { get(key: string): string | null; set(key: string, value: string): void };
      logger: Pick<Logger, "warn">;
      actions: ActionLookup;
      webOrigin: string | null;
      now?: () => number;
    }
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ------------------------------------------------------------------ live checklists

  start(): void {
    this.stop();
    this.restore();
    this.unsubscribe = this.deps.monitor.onChange(() => this.schedule());
    this.schedule(0);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private restore(): void {
    try {
      const saved = JSON.parse(this.deps.settings.get(SETTING) ?? "{}") as { live?: Record<string, LiveCard>; announced?: string[] };
      for (const [runId, card] of Object.entries(saved.live ?? {})) if (!this.live.has(runId)) this.live.set(runId, card);
      for (const key of saved.announced ?? []) this.announced.add(key);
    } catch (err) {
      this.deps.logger.warn({ err }, "Could not read the saved workflow cards");
    }
  }

  private save(): void {
    while (this.live.size > MAX_LIVE) this.live.delete(this.live.keys().next().value!);
    const live = Object.fromEntries([...this.live].map(([runId, { chatId, threadId, messageId }]) => [runId, { chatId, threadId, messageId }]));
    this.deps.settings.set(SETTING, JSON.stringify({ live, announced: [...this.announced] }));
  }

  private schedule(delay = REDRAW_MS): void {
    if (!this.unsubscribe) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      // Never two at once: the newer state must be drawn last
      this.refreshing = (this.refreshing ?? Promise.resolve()).then(() => this.refresh()).catch((err) => {
        this.deps.logger.warn({ err }, "Could not update the workflow cards");
        this.schedule(RETRY_MS);
      });
    }, delay);
    this.timer.unref?.();
  }

  private async refresh(): Promise<void> {
    if (!this.unsubscribe) return;
    for (const [runId, card] of [...this.live]) await this.redraw(runId, card);
    await this.announce();
  }

  private async redraw(runId: string, card: LiveCard): Promise<void> {
    let over = false;
    let done = false;
    try {
      const details = await this.deps.monitor.inspect(runId);
      const view = renderRun(details, this.context(details));
      const shown = JSON.stringify(view);
      done = shown === card.shown || (await this.deps.port.edit(card, card.messageId, view));
      if (done) card.shown = shown;
      over = OVER.includes(details.run.status);
    } catch (err) {
      this.deps.logger.warn({ err, runId }, "Could not redraw a workflow run");
    }
    card.failed = done ? 0 : (card.failed ?? 0) + 1;
    // The owner may have opened a newer one, or used this message for something else, in the meantime
    if (this.live.get(runId) !== card) return;
    if ((done && over) || card.failed >= MAX_FAILED_EDITS) {
      this.live.delete(runId);
      this.save();
    } else if (!done) this.schedule(RETRY_MS);
  }

  /** An edit makes no sound, so whatever needs the owner arrives as a new message. Once. */
  private async announce(): Promise<void> {
    const open = await this.deps.monitor.attention();
    const keys = new Set(open.map(({ key }) => key));
    let changed = false;
    for (const key of this.announced) {
      if (!keys.has(key)) changed = this.announced.delete(key);
    }
    for (const { key, runId } of open) {
      if (this.announced.has(key)) continue;
      try {
        await this.deps.port.toOwner(async (to) => {
          const details = await this.deps.monitor.inspect(runId);
          if (details.approval) await this.sendApproval(to, details);
          else await this.sendRun(to, runId);
        });
        this.announced.add(key);
        changed = true;
      } catch (err) {
        this.deps.logger.warn({ err, runId }, "Could not tell the owner about a workflow run");
        this.schedule(RETRY_MS);
      }
    }
    if (changed) this.save();
  }

  private context({ run }: RunDetails): RunContext {
    const { controls, actions, webOrigin } = this.deps;
    return {
      config: controls.inspect(run.automationId).config, actions,
      link: webOrigin ? { text: "🌐 Open in the web app", url: `${webOrigin}/#/runs/${run.id}` } : undefined,
    };
  }

  private track(runId: string, card: LiveCard): void {
    const older = this.live.get(runId);
    this.live.delete(runId);
    this.live.set(runId, card);
    this.save();
    if (!older || (older.messageId === card.messageId && older.chatId === card.chatId)) return;
    void (async () => {
      const details = await this.deps.monitor.inspect(runId);
      await this.deps.port.edit(older, older.messageId, renderRun(details, this.context(details), { moved: true }));
    })().catch(() => undefined);
  }

  /** Turns a message into the live checklist of a run. */
  async showRun(to: Place, messageId: number | null, runId: string): Promise<void> {
    const details = await this.deps.monitor.inspect(runId);
    const view = renderRun(details, this.context(details));
    const id = await showAt(this.deps.port, to, messageId, view);
    if (id !== null) this.track(runId, { ...to, messageId: id, shown: JSON.stringify(view) });
    this.schedule();
  }

  sendRun(to: Place, runId: string): Promise<void> {
    return this.showRun(to, null, runId);
  }

  /** The message shows something else from now on. */
  release({ chatId }: Place, messageId: number): void {
    for (const [runId, card] of this.live) {
      if (card.messageId !== messageId || String(card.chatId) !== String(chatId)) continue;
      this.live.delete(runId);
      this.save();
    }
  }

  // ------------------------------------------------------------------ approvals

  private async sendApproval(to: Place, details: RunDetails, problem?: string): Promise<void> {
    const { port } = this.deps;
    const approval = details.approval!;
    const { content } = reviewText(approval);
    const context = this.context(details);
    let view = renderApproval(details, approval, context, { problem });
    if (!showsWhole(view, content)) {
      // If this fails there is no card either: nobody approves what they could not read
      for (const part of pieces(content, TEXT_MESSAGE)) if (part.trim()) await port.sendText(to, part);
      view = renderApproval(details, approval, context, { problem, above: true });
    }
    const messageId = await port.send(to, view);
    if (messageId !== null) port.trackCard(to, messageId, approval.id);
  }

  /** The approval card of a proposal found in /pending, /jobs or on an old card. False when it is not a workflow's. */
  async openProposal(to: Place, actionId: string): Promise<boolean> {
    const { controls, monitor } = this.deps;
    for (const { id, handler } of controls.list()) {
      if (handler !== "workflow") continue;
      for (const { id: runId, status } of controls.history(id)) {
        if (status !== "waiting_for_approval") continue;
        const details = await monitor.inspect(runId);
        if (details.approval?.id !== actionId) continue;
        await this.sendApproval(to, details);
        return true;
      }
    }
    return false;
  }

  /** The proposal this button was shown for, if it is still the one waiting. */
  private async proposal([runId = "", token = ""]: string[]) {
    const details = await this.deps.monitor.inspect(runId);
    const { approval } = details;
    if (!approval || token.length !== VERSION_TOKEN || versionToken(approval) !== token) throw settled();
    return { details, approval };
  }

  private async decide(tap: Tap, approve: boolean): Promise<void> {
    const { port, monitor } = this.deps;
    const { details, approval } = await this.proposal(tap.args);
    const runId = details.run.id;
    const permission = isPermission(approval);
    const context = this.context(details);
    const above = !showsWhole(renderApproval(details, approval, context), reviewText(approval).content);
    const view = (state: ApprovalState, problem?: string) =>
      renderApproval(details, approval, context, { state, above, problem });
    const stepOf = ({ steps }: RunDetails) => steps.find(({ stepId }) => stepId === approval.stepId);

    // From here to the end of the decision no second tap gets through, on this card or on another one
    if (this.deciding.has(approval.id)) return tap.toast("Your decision is already on its way.");
    this.deciding.add(approval.id);

    const work = async () => {
      port.untrackCard(tap.to, tap.messageId);
      const buttonsGone = tap.toast(!approve ? "Rejecting…" : permission ? "Authorizing…" : "Sending…")
        .then(() => port.edit(tap.to, tap.messageId, view(approve ? "approving" : "rejecting"))).catch(() => false);
      let state: ApprovalState;
      let problem: string | undefined;
      try {
        // The button carries only part of the version. The whole one says exactly what was reviewed.
        const decision = { id: approval.id, version: approval.version };
        const after = await (approve ? monitor.approve(runId, decision) : monitor.reject(runId, decision));
        state = !approve ? "rejected" : stepOf(after)?.status === "uncertain" ? "uncertain" : permission ? "authorized" : "delivered";
      } catch (err) {
        const now = await monitor.inspect(runId);
        const waiting = now.approval?.id === approval.id && now.approval.version === approval.version;
        state = waiting ? "open" : SETTLED[stepOf(now)?.error ?? ""] ?? "gone";
        if (waiting) {
          problem = context.config.enabled ? `Nothing was done. ${reasonOf(err)}`
            : "Nothing was done: the automation is paused. Activate it in /automations, then decide.";
        }
      }
      await buttonsGone;
      const messageId = await showAt(port, tap.to, tap.messageId, view(state, problem));
      if (state === "open" && messageId !== null) port.trackCard(tap.to, messageId, approval.id);
    };
    // Not awaited: a file can take a while to go out, and the bot must keep answering
    void work()
      .catch((err) => this.deps.logger.warn({ err, runId }, "Could not show the outcome of a workflow approval"))
      .finally(() => {
        this.deciding.delete(approval.id);
        this.schedule();
      });
  }

  private async sendFile(tap: Tap): Promise<void> {
    const { monitor, port, logger } = this.deps;
    const { details, approval } = await this.proposal(tap.args);
    const file = await monitor.attachment(details.run.id, { id: approval.id, version: approval.version });
    await tap.toast("Sending you the file…");
    void port.sendFile(tap.to, file, "For your review. Nothing was sent to the recipient.").catch(async (err) => {
      logger.warn({ err }, "Could not send a file for review");
      await port.send(tap.to, { html: `<p>⚠️ The file could not be shown here: ${esc(reasonOf(err))}</p>`, link: this.context(details).link });
    }).catch(() => undefined);
  }

  // ------------------------------------------------------------------ questions

  cancelInput(to: Place): void {
    this.questions.delete(placeKey(to));
  }

  /** The answer typed after ✍️ Answer. */
  async consumeText(to: Place, text: string): Promise<boolean> {
    const key = placeKey(to);
    const question = this.questions.get(key);
    if (!question) return false;
    this.questions.delete(key);
    if (question.expiresAt < this.now()) return false;
    try {
      if (text.length > MAX_ANSWER) {
        this.questions.set(key, question);
        throw new Error(`Send at most ${MAX_ANSWER} characters.`);
      }
      await this.deps.monitor.answer(question.runId, { id: question.inputId, answer: text });
      await this.sendRun(to, question.runId);
    } catch (err) {
      await this.deps.port.send(to, { html: `<p>⚠️ Your answer was not used. ${esc(reasonOf(err))}</p>` });
    }
    return true;
  }

  // ------------------------------------------------------------------ buttons

  async handleCallback(ctx: Context, threadId?: number): Promise<void> {
    const tap = readTap(ctx, threadId);
    if (!tap) return;
    try {
      await this.act(tap);
    } catch (err) {
      await tap.toast(`Nothing was done. ${reasonOf(err)}`, true);
      await this.afterRefusal(tap).catch(() => undefined);
    }
  }

  /** What the message is about, as it is now. */
  private async afterRefusal({ to, messageId, act, args: [runId = "", token] }: Tap): Promise<void> {
    if (act === "w") return;
    if (!["a", "x", "f"].includes(act)) return this.showRun(to, messageId, runId);
    const { port, monitor } = this.deps;
    const details = await monitor.inspect(runId);
    if (details.approval && versionToken(details.approval) === token) return;
    port.untrackCard(to, messageId);
    await showAt(port, to, messageId, {
      html: "<h3>ℹ️ No longer waiting for you</h3>\n<p>It changed or was already handled. This button did nothing.</p>",
      keyboard: new InlineKeyboard().text("☰ Checklist", `wr:m:${details.run.id}`),
    });
  }

  private async act(tap: Tap): Promise<void> {
    const { monitor, controls, port } = this.deps;
    const { to, messageId, act, args: [id = "", extra = "", index = ""] } = tap;
    /** Shows the message again with the new state. */
    const redraw = async (toast?: string) => {
      await tap.toast(toast);
      await this.showRun(to, messageId, id);
    };
    switch (act) {
      case "o": return redraw();
      case "m":
        await monitor.inspect(id);
        await tap.toast();
        return this.sendRun(to, id);
      case "p": {
        const { run } = await monitor.pause(id);
        return redraw(run.status === "review" ? "⏸ Paused" : "⏸ It pauses after this step");
      }
      case "u":
        await monitor.resume(id);
        return redraw("▶️ Resuming");
      case "c": {
        const details = await monitor.inspect(id);
        this.release(to, messageId);
        await tap.toast();
        await showAt(port, to, messageId, renderCancel(details, this.context(details)));
        return;
      }
      case "k": {
        if (OVER.includes((await monitor.inspect(id)).run.status)) throw new Refused("That run has already ended.");
        // An action may already be on its way: the store decides how the run really ended
        const { status } = controls.cancel(id);
        return redraw(status === "cancelled" ? "⏹ Cancelled" : "An action is under way. Check the outcome.");
      }
      case "y": {
        const { run, input } = await monitor.inspect(id);
        if (input || run.attempts !== Number(extra) || !canRetry(run, controls.inspect(run.automationId).config)) {
          throw new Refused("That run can't be retried now.");
        }
        controls.retry(id);
        return redraw("🔁 Queued again");
      }
      case "q": {
        const { input } = await monitor.inspect(id);
        const answer = input?.options?.[Number(index)];
        if (input?.id !== extra || !answer) throw settled();
        await monitor.answer(id, { id: extra, answer });
        return redraw("✅ Answer received");
      }
      case "t": {
        const { input } = await monitor.inspect(id);
        if (input?.id !== extra) throw settled();
        await tap.toast();
        await port.askText(to, "Your answer:", "Type your answer");
        this.questions.set(placeKey(to), { runId: id, inputId: extra, expiresAt: this.now() + ANSWER_TTL_MS });
        return;
      }
      case "v": {
        const details = await monitor.inspect(id);
        if (!details.approval) throw settled();
        await tap.toast();
        return this.sendApproval(to, details);
      }
      case "w":
        if (!(await this.openProposal(to, id))) throw new Refused("It is no longer waiting for approval.");
        return tap.toast();
      case "a": return this.decide(tap, true);
      case "x": return this.decide(tap, false);
      case "f": return this.sendFile(tap);
      default: throw new Refused("Unknown button.");
    }
  }
}
