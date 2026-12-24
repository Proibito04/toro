import { randomBytes } from "node:crypto";
import { InlineKeyboard, type Context } from "grammy";
import type { Automation, Controls, Run } from "../automations/contracts.js";
import { clip } from "../utils/text.js";
import {
  canCancel,
  canRetry,
  configChanges,
  renderConfirm,
  renderDetails,
  renderEditHelp,
  renderHistory,
  renderList,
  renderNewHelp,
  type AutomationDetails,
  type AutomationView,
  type ConfirmKind,
} from "./automation-board.view.js";
import { escapeRichHtml as esc } from "./rich.js";
import type { ActionLookup } from "./workflow-changes.js";
import type { WorkflowDraftsController } from "./workflow-drafts.js";
import type { WorkflowRunsController } from "./workflow-runs.js";

/** What the bot lends the board. The bot has already checked that the owner is asking. */
export interface AutomationBoardPort {
  sendHtml(chatId: number | string, html: string, keyboard?: InlineKeyboard, threadId?: number): Promise<number | null>;
  editHtml(chatId: number | string, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<boolean>;
  /** Opens Telegram's reply box; other questions waiting for a text in this chat are dropped first */
  askText(chatId: number | string, threadId: number | undefined, prompt: string, placeholder: string): Promise<void>;
}

interface PendingInput {
  /** null: a new automation */
  edit: { id: string; revision: number } | null;
  expiresAt: number;
}
interface Confirmation {
  kind: ConfirmKind;
  next: string[];
  id: string;
  revision: number;
  chatId: number | string;
  messageId: number;
  expiresAt: number;
}

const INPUT_TTL_MS = 15 * 60_000;
const CONFIRM_TTL_MS = 10 * 60_000;
/** Workflows have their own screens for drafts and runs. The board leads to them. */
export interface WorkflowScreens {
  drafts: Pick<WorkflowDraftsController, "count" | "describe" | "importNew" | "sendMenu" | "sendList">;
  runs: Pick<WorkflowRunsController, "showRun">;
  actions: ActionLookup;
}

const WORKFLOW_USAGE =
  "<p><code>/automations new</code> followed by what it should do starts a draft, <code>/automations drafts</code> lists them.</p>";
const USAGE = [
  "<p><code>/automations</code> lists them, <code>/automations ID</code> opens one.</p>",
  "<p><code>/automations create {JSON}</code><br><code>/automations update ID REVISION {JSON}</code></p>",
].join("\n");

/** A complete workflow or a plain checklist. Other handlers keep their own strict JSON. */
function isWorkflow(json: string): boolean {
  try {
    const { handler } = JSON.parse(json) as { handler?: unknown };
    return handler === undefined || handler === "workflow";
  } catch {
    return false;
  }
}

/** An old button or a changed configuration: nothing was done, and the current state is shown instead. */
class StaleControl extends Error {}

export function reasonOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return clip(text, 300);
}

/**
 * `/automations`: list, review and run the saved automations from Telegram, without AI in the loop.
 * All rules (validation, revisions, deduplication) stay in Controls. What this adds is that
 * activating, running live and retiring need a second tap that is single use, expires, and holds
 * only for the revision and the message it was shown on.
 */
export class AutomationBoardController {
  private readonly inputs = new Map<string, PendingInput>();
  private readonly confirmations = new Map<string, Confirmation>();

  constructor(
    private readonly deps: {
      controls: Controls;
      port: AutomationBoardPort;
      timeZone: string;
      workflows?: WorkflowScreens;
      now?: () => number;
    }
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private key(chatId: number | string, threadId?: number): string {
    return threadId !== undefined ? `${chatId}:t:${threadId}` : String(chatId);
  }

  private list(retired = false): AutomationView {
    const { controls, timeZone, workflows } = this.deps;
    return renderList(controls.list().map(({ id }) => controls.inspect(id)), timeZone, retired, workflows?.drafts.count());
  }

  private inspect(id: string): AutomationDetails {
    const details = this.deps.controls.inspect(id);
    return details.config.handler === "workflow" ? { ...details, actions: this.deps.workflows?.actions } : details;
  }

  private details(id: string, saved?: { heading: string; changes?: string[] }): AutomationView {
    return renderDetails(this.inspect(id), this.deps.timeZone, saved);
  }

  /** The automation as it is now, if the button still speaks about this revision of it. */
  private current(id: string, revision: number): Automation {
    const { config } = this.deps.controls.inspect(id);
    if (config.retired) throw new StaleControl("This automation is retired.");
    if (config.revision !== revision) throw new StaleControl("The automation changed. Review the current version.");
    return config;
  }

  private findRun(runId: string): { config: Automation; run: Run } {
    for (const { id } of this.deps.controls.list()) {
      const run = this.deps.controls.history(id).find((entry) => entry.id === runId);
      if (run) return { config: this.deps.controls.inspect(id).config, run };
    }
    throw new StaleControl("That run is no longer in the history.");
  }

  // ------------------------------------------------------------------ command

  /** `/automations`, `/automations ID`, `/automations create {…}`, `/automations update ID REVISION {…}` and those for workflows */
  async handleCommand(chatId: number | string, threadId: number | undefined, args: string): Promise<void> {
    const drafts = this.deps.workflows?.drafts;
    const usage = drafts ? `${USAGE}\n${WORKFLOW_USAGE}` : USAGE;
    const send = (view: AutomationView) => this.deps.port.sendHtml(chatId, view.html, view.keyboard, threadId);
    const update = /^update\s+(\S+)\s+(\d+)\s+(\{[\s\S]*)$/.exec(args);
    const create = /^create\s+(\{[\s\S]*)$/.exec(args);
    const described = /^new\s+(\S[\s\S]*)$/.exec(args);
    try {
      if (!args) await send(this.list());
      else if (drafts && /^(new|create)$/.test(args)) await drafts.sendMenu({ chatId, threadId });
      else if (drafts && args === "drafts") await drafts.sendList({ chatId, threadId });
      else if (drafts && described) drafts.describe({ chatId, threadId }, described[1]!);
      else if (drafts && create && isWorkflow(create[1]!)) await drafts.importNew({ chatId, threadId }, create[1]!);
      else if (create) await send(this.save(null, create[1]!));
      else if (update) await send(this.save({ id: update[1]!, revision: Number(update[2]) }, update[3]!));
      else if (args === "create") await this.ask(chatId, threadId, null);
      else if (/^\S+$/.test(args)) await send(this.details(args));
      else await this.deps.port.sendHtml(chatId, usage, undefined, threadId);
    } catch (err) {
      await this.deps.port.sendHtml(chatId, `<p>⚠️ Nothing was changed: ${esc(reasonOf(err))}</p>\n${usage}`, undefined, threadId);
    }
  }

  // ------------------------------------------------------------------ JSON

  /** A configuration without a mode is a preview, also when it replaces a live one. */
  private save(edit: { id: string; revision: number } | null, text: string): AutomationView {
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      throw new Error("That is not valid JSON. Use straight quotes and no trailing commas.");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Send one JSON object.");
    const definition = { mode: "preview", ...input };
    if (!edit) {
      const created = this.deps.controls.create(definition);
      return this.details(created.id, { heading: "✅ Saved. It runs only after you review and activate it." });
    }
    const before = this.current(edit.id, edit.revision);
    const after = this.deps.controls.update(edit.id, edit.revision, definition);
    const changes = configChanges(before, after);
    return this.details(edit.id, {
      heading: `✅ Saved as revision ${after.revision}. ${changes.length ? "What changed:" : "No setting changed."}`,
      changes,
    });
  }

  private async ask(chatId: number | string, threadId: number | undefined, config: Automation | null): Promise<void> {
    await this.deps.port.sendHtml(
      chatId, config ? renderEditHelp(config) : renderNewHelp(), new InlineKeyboard().text("Cancel", "in_cancel"), threadId
    );
    await this.deps.port.askText(
      chatId, threadId, config ? `The new JSON for “${config.name}”:` : "The JSON of the new automation:", "{ … }"
    );
    this.inputs.set(this.key(chatId, threadId), {
      edit: config && { id: config.id, revision: config.revision },
      expiresAt: this.now() + INPUT_TTL_MS,
    });
  }

  cancelInput(chatId: number | string, threadId?: number): void {
    this.inputs.delete(this.key(chatId, threadId));
  }

  /** The JSON sent after New or Edit. A text without a brace is an ordinary message: the question is dropped. */
  async consumeInput(chatId: number | string, threadId: number | undefined, text: string): Promise<boolean> {
    const key = this.key(chatId, threadId);
    const input = this.inputs.get(key);
    if (!input) return false;
    this.inputs.delete(key);
    if (input.expiresAt < this.now() || !text.includes("{")) return false;
    try {
      const view = this.save(input.edit, text);
      await this.deps.port.sendHtml(chatId, view.html, view.keyboard, threadId);
    } catch (err) {
      // A typo can be corrected right away; a configuration that changed meanwhile must be opened again
      const again = !(err instanceof StaleControl);
      if (again) this.inputs.set(key, input);
      await this.deps.port.sendHtml(
        chatId,
        `<p>⚠️ Nothing was saved: ${esc(reasonOf(err))}</p><p>${again ? "Correct the JSON and send it again." : "Open it again with /automations."}</p>`,
        undefined,
        threadId
      );
    }
    return true;
  }

  // ------------------------------------------------------------------ buttons

  async handleCallback(ctx: Context, threadId?: number): Promise<void> {
    const chatId = ctx.chat?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;
    const [, act = "", arg = "", extra = ""] = (ctx.callbackQuery?.data ?? "").split(":");
    if (chatId === undefined || messageId === undefined) return;
    const toast = (text?: string, alert = false) =>
      ctx.answerCallbackQuery(text ? { text: text.slice(0, 180), show_alert: alert } : undefined).catch(() => undefined);

    let view: AutomationView;
    try {
      if (act === "n" || act === "e") {
        const config = act === "e" ? this.current(arg, Number(extra)) : null;
        await toast();
        await this.ask(chatId, threadId, config);
        return;
      }
      const done = this.act(act, arg, extra, { chatId, messageId });
      await toast(done.toast);
      if (done.run && this.deps.workflows && this.inspect(done.run.automationId).actions) {
        await this.deps.workflows.runs.showRun({ chatId, threadId }, messageId, done.run.id);
        return;
      }
      view = done.view;
    } catch (err) {
      await toast(`Nothing was done. ${reasonOf(err)}`, true);
      view = this.fallbackView(act, arg, extra);
    }
    if (!(await this.deps.port.editHtml(chatId, messageId, view.html, view.keyboard))) {
      await this.deps.port.sendHtml(chatId, view.html, view.keyboard, threadId);
    }
  }

  /** After a refused button: the automation as it is now, or the list when it cannot be shown. */
  private fallbackView(act: string, arg: string, extra: string): AutomationView {
    try {
      if (act === "c" || act === "y") return this.details(this.findRun(arg).config.id);
      return this.details(act === "ok" ? extra : arg);
    } catch {
      return this.list();
    }
  }

  private act(
    act: string, arg: string, extra: string, card: { chatId: number | string; messageId: number }
  ): { view: AutomationView; toast?: string; run?: Run } {
    const { controls, timeZone } = this.deps;
    const revision = Number(extra);
    switch (act) {
      case "l": return { view: this.list() };
      case "z": return { view: this.list(true) };
      case "o": return { view: this.details(arg) };
      case "h": return { view: renderHistory(this.inspect(arg), controls.history(arg), timeZone) };
      case "p":
        this.current(arg, revision);
        controls.change(arg, revision, "pause");
        return { view: this.details(arg), toast: "⏸ Paused" };
      case "t": {
        this.current(arg, revision);
        const run = controls.submit(arg, revision, true);
        return { view: this.details(arg), toast: "🧪 Preview started", run };
      }
      case "r": return { view: this.confirm("resume", arg, revision, card) };
      case "g": return { view: this.confirm("run", arg, revision, card) };
      case "x": return { view: this.confirm("retire", arg, revision, card) };
      case "ok": return this.confirmed(arg, card);
      case "c": {
        const { config, run } = this.findRun(arg);
        if (!canCancel(run)) throw new StaleControl("That run has already ended.");
        const after = controls.cancel(run.id);
        // A send may already be on its way: Controls decides how the run really ended
        return { view: this.details(config.id), toast: after.status === "cancelled" ? "⏹ Cancelled" : `Now: ${after.status}` };
      }
      case "y": {
        const { config, run } = this.findRun(arg);
        if (!canRetry(run, config) || run.attempts !== revision) throw new StaleControl("That run can't be retried now.");
        controls.retry(run.id);
        return { view: this.details(config.id), toast: "🔁 Queued again" };
      }
      default: throw new StaleControl("Unknown button.");
    }
  }

  private confirm(
    kind: ConfirmKind, id: string, revision: number, card: { chatId: number | string; messageId: number }
  ): AutomationView {
    const config = this.current(id, revision);
    if (kind === "resume" && config.enabled) throw new StaleControl("It is already active.");
    if (kind === "run" && (!config.enabled || config.mode !== "live")) throw new StaleControl("Only an active live automation runs now.");
    const now = this.now();
    for (const [token, entry] of this.confirmations) {
      if (entry.id === id || entry.expiresAt < now) this.confirmations.delete(token);
    }
    const token = randomBytes(9).toString("base64url");
    const details = this.inspect(id);
    this.confirmations.set(token, { kind, id, revision, next: details.next, ...card, expiresAt: now + CONFIRM_TTL_MS });
    return renderConfirm(kind, details, this.deps.timeZone, token);
  }

  private confirmed(token: string, card: { chatId: number | string; messageId: number }): { view: AutomationView; toast: string; run?: Run } {
    const entry = this.confirmations.get(token);
    this.confirmations.delete(token);
    if (!entry || entry.expiresAt < this.now() || entry.chatId !== card.chatId || entry.messageId !== card.messageId) {
      throw new StaleControl("This confirmation was used or has expired. Review it again.");
    }
    const { kind, id, revision } = entry;
    const config = this.current(id, revision);
    if (kind === "resume" && (config.enabled || JSON.stringify(entry.next) !== JSON.stringify(this.deps.controls.inspect(id).next))) {
      throw new StaleControl("Review the current schedule again.");
    }
    const run = kind === "run" ? this.deps.controls.submit(id, revision, false) : undefined;
    if (kind !== "run") this.deps.controls.change(id, revision, kind);
    return { view: this.details(id), toast: { resume: "✅ Active", run: "⚡ Started", retire: "🗄 Retired" }[kind], run };
  }
}
