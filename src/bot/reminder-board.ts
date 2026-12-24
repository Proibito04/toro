import type { Context, InlineKeyboard } from "grammy";
import type { PendingActionRow, ProjectRow, ReminderRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import { senderLabel } from "../services/sender-contact.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import { categoryKey, categoryLabel, normalizeCategories, taggedTitle } from "../services/categories.js";
import { parseQuickReminder } from "../services/reminder-time.js";
import {
  isOpenReminder,
  reminderInputFromPayload,
  REMINDER_RECURRENCES,
  type ReminderRecurrence,
  type ReminderService,
} from "../services/reminder.service.js";
import type { Logger } from "../utils/logger.js";
import {
  categoryToken,
  formatCategories,
  datePickerKeyboard,
  formatDue,
  listPickerKeyboard,
  presetIso,
  renderBoard,
  renderCard,
  renderDoneView,
  renderItem,
  renderListFilter,
  renderProposal,
  type BoardData,
  type BoardProposal,
  type CardKind,
} from "./reminder-board.view.js";

/**
 * The ⏰ Reminders experience in Telegram, without AI in the loop:
 * - a pinned board that redraws itself on every change (from Telegram, the phone, MCP, the API);
 * - writing in the topic adds a TODO ("chiamare Rossi domani 15 #lavoro");
 * - due pings, "added" confirmations and TODO proposals are cards with buttons;
 * - every message redraws in place (open a TODO, pick a date or categories, go back).
 * All writes go through ReminderService, like the tools and the REST API.
 */

/** What the bot lends the board: sending, editing, pinning, the Reminders topic. */
export interface ReminderBoardPort {
  ownerChatId(): string | null;
  /** Sends rich HTML into the Reminders topic (creating it if needed) */
  sendToReminders(html: string, keyboard?: InlineKeyboard): Promise<{ messageId: number | null; threadId?: number }>;
  sendHtml(chatId: number | string, html: string, keyboard?: InlineKeyboard, threadId?: number): Promise<number | null>;
  editHtml(chatId: number | string, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<boolean>;
  deleteMessage(chatId: number | string, messageId: number): Promise<void>;
  pin(chatId: number | string, messageId: number, previousId?: number): Promise<boolean>;
  getPinnedBoardId(chatId: number | string): number | null;
  setPinnedBoardId(chatId: number | string, messageId: number): void;
  /** Opens Telegram's reply box with a prompt; returns the prompt's message id */
  askText(chatId: number | string, threadId: number | undefined, prompt: string, placeholder: string): Promise<number | null>;
  projectOfThread(chatId: number | string, threadId: number | undefined): ProjectRow | null;
}

type BoardMode = "list" | "lists" | "done" | "item" | "date" | "listpick";

type MessageState =
  | {
      type: "board";
      filter: string | null | undefined;
      mode: BoardMode;
      itemId?: string;
      projectId?: string;
      categoryPage?: number;
      heading?: string;
    }
  | { type: "card"; categoryPage?: number; kind: CardKind; reminderId: string; mode: "card" | "item" | "date" | "listpick" }
  | { type: "proposal"; actionId: string; mode: "card" | "date" };

type PendingInput =
  | { kind: "new"; listSlug: string | null; projectId: string | null }
  | { kind: "rename" | "notes" | "due" | "newlist"; reminderId: string }
  | { kind: "prop_title" | "prop_due"; actionId: string };

interface PendingInputEntry {
  input: PendingInput;
  /** The message to redraw once the text arrives */
  target: { chatId: number | string; messageId: number } | null;
  promptMessageId: number | null;
  expiresAt: number;
}

const MAX_STATES = 400;
const INPUT_TTL_MS = 15 * 60_000;

class UnreadableDate extends Error {}

export class ReminderBoardController {
  private readonly states = new Map<string, MessageState>();
  private readonly inputs = new Map<string, PendingInputEntry>();
  private syncTimer: NodeJS.Timeout | null = null;
  private syncDueAt = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private unsubscribers: Array<() => void> = [];

  constructor(
    private readonly deps: {
      reminderService: ReminderService;
      conversationService?: ConversationService;
      reminderLists: ReminderListCatalog;
      approvalService: ApprovalService;
      codexService: CodexService;
      logger: Logger;
      port: ReminderBoardPort;
      now?: () => Date;
    }
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  start(): void {
    this.unsubscribers.push(
      this.deps.reminderService.onChange(() => this.scheduleSync()),
      this.deps.approvalService.onChange(() => this.scheduleSync())
    );
    // Sections move with the clock (today -> overdue)
    this.tickTimer = setInterval(() => this.scheduleSync(0), 5 * 60_000);
    this.tickTimer.unref?.();
    this.scheduleSync(2000);
  }

  stop(): void {
    for (const u of this.unsubscribers) u();
    this.unsubscribers = [];
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.syncTimer) clearTimeout(this.syncTimer);
  }

  // ------------------------------------------------------------------ state

  private key(chatId: number | string, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  private setState(chatId: number | string, messageId: number, state: MessageState): void {
    const k = this.key(chatId, messageId);
    this.states.delete(k);
    this.states.set(k, state);
    if (this.states.size > MAX_STATES) {
      const oldest = this.states.keys().next().value;
      if (oldest) this.states.delete(oldest);
    }
  }

  private stateOf(chatId: number | string, messageId: number, threadId: number | undefined, hint: "board" | "card", reminderId?: string): MessageState {
    const known = this.states.get(this.key(chatId, messageId));
    if (known) return known;
    // Unknown after a restart: rebuild from where the message is
    if (hint === "board" || this.deps.port.getPinnedBoardId(chatId) === messageId) {
      const project = this.deps.port.projectOfThread(chatId, threadId);
      return project ? this.projectBoardState(project) : { type: "board", filter: undefined, mode: "list" };
    }
    return { type: "card", kind: "updated", reminderId: reminderId ?? "", mode: "card" };
  }

  private projectBoardState(project: ProjectRow): MessageState {
    return { type: "board", filter: undefined, mode: "list", projectId: project.id, heading: `📂 ${project.slug} · TODO` };
  }

  // ------------------------------------------------------------------ data

  private pendingProposals(): PendingActionRow[] {
    return this.deps.approvalService
      .listPendingActions(100)
      .filter((a) => a.actionType === "create_reminder" && a.status === "pending");
  }

  private proposalOf(action: PendingActionRow): BoardProposal {
    const p = JSON.parse(action.payloadJson) as Record<string, unknown>;
    const input = reminderInputFromPayload(p);
    const project = input.projectId ? this.deps.codexService.getProjectById(input.projectId) : null;
    return {
      categories: normalizeCategories([
        ...(project ? [categoryLabel(project.slug)] : []),
        ...(input.listSlug ? [this.deps.reminderLists.nameOf(input.listSlug)] : []),
        ...(input.categories ?? []),
      ]),
      id: action.id,
      title: String(p.title ?? "TODO"),
      dueAt: typeof p.dueAt === "string" && p.dueAt ? p.dueAt : null,
      sourceLabel: typeof p.sourceLabel === "string" ? p.sourceLabel : null,
      sourceMessageId: input.sourceMessageId,
      notes: typeof p.notes === "string" ? p.notes : "",
    };
  }

  private viewHelpers(): Pick<BoardData, "listName" | "now"> {
    return {
      now: this.now(),
      listName: (slug) => this.deps.reminderLists.nameOf(slug),
    };
  }

  private async render(state: MessageState): Promise<{ html: string; keyboard?: InlineKeyboard }> {
    const helpers = this.viewHelpers();
    if (state.type === "proposal") {
      const action = this.deps.approvalService.getAction(state.actionId);
      if (!action) return { html: "<p>This proposal is gone.</p>" };
      const proposal = this.proposalOf(action);
      if (state.mode === "date" && action.status === "pending") {
        return {
          html: renderProposal({ ...proposal, status: action.status }, helpers.now).html + "<p><i>Pick a time:</i></p>",
          keyboard: datePickerKeyboard("rp", action.id, helpers.now, proposal.dueAt),
        };
      }
      return renderProposal({ ...proposal, status: action.status }, helpers.now);
    }

    if (state.type === "card") {
      const r = this.deps.reminderService.get(state.reminderId);
      if (!r) return { html: "<p>This TODO is gone.</p>" };
      if (state.mode === "item") return renderItem(r, helpers);
      if (state.mode === "date") {
        return { html: renderItem(r, helpers).html + "<p><i>Pick a time:</i></p>", keyboard: datePickerKeyboard("ri", r.id, helpers.now, r.dueAt) };
      }
      if (state.mode === "listpick") {
        return { html: renderItem(r, helpers).html + "<p><i>Tocca una categoria per aggiungerla o rimuoverla.</i></p>", keyboard: listPickerKeyboard(r, await this.deps.reminderLists.lists(), state.categoryPage) };
      }
      return renderCard(r, state.kind, helpers);
    }

    // board
    if (state.mode === "item" || state.mode === "date" || state.mode === "listpick") {
      const r = state.itemId ? this.deps.reminderService.get(state.itemId) : null;
      if (r) {
        const item = renderItem(r, helpers);
        if (state.mode === "date") return { html: item.html + "<p><i>Pick a time:</i></p>", keyboard: datePickerKeyboard("ri", r.id, helpers.now, r.dueAt) };
        if (state.mode === "listpick") return { html: item.html + "<p><i>Tocca una categoria per aggiungerla o rimuoverla.</i></p>", keyboard: listPickerKeyboard(r, await this.deps.reminderLists.lists(), state.categoryPage) };
        return item;
      }
      state.mode = "list";
    }
    const selection = { category: state.filter, projectId: state.projectId };
    if (state.mode === "done") {
      const done = this.deps.reminderService.list({ status: "done", ...selection, limit: 15 });
      return renderDoneView(done, helpers.now);
    }
    const lists = await this.deps.reminderLists.lists();
    if (state.mode === "lists") return renderListFilter({ lists, filter: state.filter }, state.categoryPage);
    const reminders = this.deps.reminderService.list({ status: "open", ...selection, limit: 200 });
    const proposals = this.pendingProposals()
      .filter((a) => !state.projectId || a.projectId === state.projectId)
      .map((a) => this.proposalOf(a))
      .filter((p) => state.filter === undefined || (state.filter === null
        ? !p.categories?.length : p.categories?.some((name) => categoryKey(name) === state.filter)));
    return renderBoard({ ...helpers, reminders, proposals, lists, filter: state.filter, fixedList: !!state.projectId, heading: state.heading });
  }

  private async redraw(chatId: number | string, messageId: number, state: MessageState): Promise<void> {
    this.setState(chatId, messageId, state);
    const { html, keyboard } = await this.render(state);
    await this.deps.port.editHtml(chatId, messageId, html, keyboard);
  }

  // ------------------------------------------------------------------ pinned board

  /** Debounced redraw; an earlier request than the one waiting moves it forward. */
  scheduleSync(delayMs = 800): void {
    const dueAt = Date.now() + delayMs;
    if (this.syncTimer) {
      if (dueAt >= this.syncDueAt) return;
      clearTimeout(this.syncTimer);
    }
    this.syncDueAt = dueAt;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.syncBoards().catch((err) => this.deps.logger.debug({ err }, "Skipping reminders board sync"));
    }, delayMs);
    this.syncTimer.unref?.();
  }

  /** Redraws the pinned board and the open project views (posting the board the first time). */
  async syncBoards(): Promise<void> {
    const chatId = this.deps.port.ownerChatId();
    if (!chatId) return;
    const pinned = this.deps.port.getPinnedBoardId(chatId);
    if (pinned) {
      const state = this.stateOf(chatId, pinned, undefined, "board");
      // A board left on a TODO that is no longer open goes back to the list
      if (state.type === "board" && state.itemId && !this.isOpen(state.itemId) && state.mode !== "item") {
        state.mode = "list";
      }
      this.setState(chatId, pinned, state);
      const { html, keyboard } = await this.render(state);
      const ok = await this.deps.port.editHtml(chatId, pinned, html, keyboard);
      if (!ok) await this.postBoard(chatId);
    } else {
      await this.postBoard(chatId);
    }
    // The few most recent boards opened elsewhere (Generale, project topics) stay live too
    const pinnedNow = this.deps.port.getPinnedBoardId(chatId);
    const others = [...this.states.entries()]
      .filter(([k, st]) => st.type === "board" && st.mode === "list" && k.startsWith(`${chatId}:`) && Number(k.split(":")[1]) !== pinnedNow)
      .slice(-4);
    for (const [k, state] of others) {
      const { html, keyboard } = await this.render(state);
      await this.deps.port.editHtml(chatId, Number(k.split(":")[1]), html, keyboard);
    }
  }

  private isOpen(reminderId: string): boolean {
    const r = this.deps.reminderService.get(reminderId);
    return Boolean(r && isOpenReminder(r));
  }

  /** Posts the board at the bottom of the Reminders topic and pins it (the old one is removed). */
  async postBoard(chatId?: number | string): Promise<void> {
    const target = chatId ?? this.deps.port.ownerChatId();
    if (!target) return;
    const old = this.deps.port.getPinnedBoardId(target);
    const oldState = old ? this.states.get(this.key(target, old)) : undefined;
    const state: MessageState =
      oldState?.type === "board" ? { ...oldState, mode: "list", itemId: undefined } : { type: "board", filter: undefined, mode: "list" };
    const { html, keyboard } = await this.render(state);
    const sent = await this.deps.port.sendToReminders(html, keyboard);
    if (sent.messageId === null) return;
    this.setState(target, sent.messageId, state);
    await this.deps.port.pin(target, sent.messageId, old ?? undefined);
    this.deps.port.setPinnedBoardId(target, sent.messageId);
    if (old) {
      this.states.delete(this.key(target, old));
      await this.deps.port.deleteMessage(target, old);
    }
  }

  /** The project topic keeps its scope even when a task has several categories. */
  async sendProjectView(chatId: number | string, project: ProjectRow, threadId?: number): Promise<void> {
    const state = this.projectBoardState(project);
    const { html, keyboard } = await this.render(state);
    const messageId = await this.deps.port.sendHtml(chatId, html, keyboard, threadId);
    if (messageId !== null) this.setState(chatId, messageId, state);
  }

  // ------------------------------------------------------------------ cards

  async sendDueCard(reminder: ReminderRow): Promise<void> {
    const { html, keyboard } = renderCard(reminder, "due", this.viewHelpers());
    const sent = await this.deps.port.sendToReminders(html, keyboard);
    const chatId = this.deps.port.ownerChatId();
    if (sent.messageId !== null && chatId) {
      this.setState(chatId, sent.messageId, { type: "card", kind: "due", reminderId: reminder.id, mode: "card" });
    }
  }

  private async sendCard(chatId: number | string, threadId: number | undefined, r: ReminderRow, kind: CardKind): Promise<void> {
    const { html, keyboard } = renderCard(r, kind, this.viewHelpers());
    const messageId = await this.deps.port.sendHtml(chatId, html, keyboard, threadId);
    if (messageId !== null) this.setState(chatId, messageId, { type: "card", kind, reminderId: r.id, mode: "card" });
  }

  /** A TODO proposal (found in a chat, or suggested by Toro) as a card: to Reminders, or where given. */
  async sendProposalCard(action: PendingActionRow, where?: { chatId: number | string; threadId?: number }): Promise<void> {
    const { html, keyboard } = renderProposal({ ...this.proposalOf(action), status: action.status }, this.now());
    let chatId: number | string | null;
    let messageId: number | null;
    if (where) {
      chatId = where.chatId;
      messageId = await this.deps.port.sendHtml(where.chatId, html, keyboard, where.threadId);
    } else {
      chatId = this.deps.port.ownerChatId();
      messageId = (await this.deps.port.sendToReminders(html, keyboard)).messageId;
    }
    if (chatId && messageId !== null) this.setState(chatId, messageId, { type: "proposal", actionId: action.id, mode: "card" });
  }

  /** A live board (not pinned) in another topic, e.g. after ⏰ Reminders in Generale. */
  async sendBoardHere(chatId: number | string, threadId?: number): Promise<void> {
    const state: MessageState = { type: "board", filter: undefined, mode: "list" };
    const { html, keyboard } = await this.render(state);
    const messageId = await this.deps.port.sendHtml(chatId, html, keyboard, threadId);
    if (messageId !== null) this.setState(chatId, messageId, state);
  }

  // ------------------------------------------------------------------ quick add

  private async createFromText(text: string, defaults: { listSlug?: string | null; projectId?: string | null }): Promise<ReminderRow> {
    const parsed = parseQuickReminder(text, this.now());
    return this.deps.reminderService.create({
      title: parsed.title,
      dueAt: parsed.dueAt,
      recurrence: parsed.recurrence,
      categories: parsed.categories,
      listSlug: defaults.listSlug,
      projectId: defaults.projectId,
      source: "me",
    });
  }

  /**
   * What Edoardo writes in the Reminders topic (or after ➕ New) becomes TODOs: one line, one TODO
   * with a card to adjust it; several lines (a pasted list), one TODO per line and a short summary.
   */
  async quickAdd(
    chatId: number | string,
    threadId: number | undefined,
    text: string,
    defaults: { listSlug?: string | null; projectId?: string | null } = {}
  ): Promise<ReminderRow[]> {
    const lines = splitTodoLines(text);
    if (lines.length <= 1) {
      const reminder = await this.createFromText(lines[0] ?? text, defaults);
      await this.sendCard(chatId, threadId, reminder, "added");
      return [reminder];
    }
    const created: ReminderRow[] = [];
    for (const line of lines) created.push(await this.createFromText(line, defaults));
    const helpers = this.viewHelpers();
    const items = created.map((r) => `• ${escapeText(r.title)} ${escapeText(formatCategories(r.categories))}${r.dueAt ? ` · <i>${escapeText(formatDue(r.dueAt, helpers.now))}</i>` : ""}`);
    await this.deps.port.sendHtml(chatId, `<p>➕ Added ${created.length} TODOs:<br>${items.join("<br>")}</p>`, undefined, threadId);
    return created;
  }

  // ------------------------------------------------------------------ typed answers

  private inputKey(chatId: number | string, threadId?: number): string {
    return threadId !== undefined ? `${chatId}:t:${threadId}` : String(chatId);
  }

  private async ask(
    chatId: number | string,
    threadId: number | undefined,
    input: PendingInput,
    target: { chatId: number | string; messageId: number } | null,
    prompt: string,
    placeholder: string
  ): Promise<void> {
    const promptMessageId = await this.deps.port.askText(chatId, threadId, prompt, placeholder);
    this.inputs.set(this.inputKey(chatId, threadId), { input, target, promptMessageId, expiresAt: Date.now() + INPUT_TTL_MS });
  }

  hasPendingInput(chatId: number | string, threadId?: number): boolean {
    const entry = this.inputs.get(this.inputKey(chatId, threadId));
    return Boolean(entry && entry.expiresAt > Date.now());
  }

  cancelInput(chatId: number | string, threadId?: number): void {
    this.inputs.delete(this.inputKey(chatId, threadId));
  }

  private typedDate(text: string): string {
    const { dueAt } = parseQuickReminder(text, this.now());
    if (!dueAt) throw new UnreadableDate();
    return dueAt;
  }

  /** The text Edoardo typed after a ✏️ / 📝 / ⌨️ / ➕ button. True when it was for the board. */
  async consumeInput(chatId: number | string, threadId: number | undefined, text: string): Promise<boolean> {
    const k = this.inputKey(chatId, threadId);
    const entry = this.inputs.get(k);
    if (!entry) return false;
    this.inputs.delete(k);
    if (entry.expiresAt < Date.now()) return false;
    if (entry.promptMessageId) await this.deps.port.deleteMessage(chatId, entry.promptMessageId);

    const { input } = entry;
    const reminders = this.deps.reminderService;
    try {
      if (input.kind === "new") {
        await this.quickAdd(chatId, threadId, text, { listSlug: input.listSlug, projectId: input.projectId });
        return true;
      }
      if (input.kind === "rename") {
        const current = reminders.require(input.reminderId);
        reminders.update(current.id, taggedTitle(text, current.categories));
      }
      if (input.kind === "notes") reminders.update(input.reminderId, { notes: text === "-" ? "" : text });
      if (input.kind === "due") {
        reminders.update(input.reminderId, { dueAt: this.typedDate(text) });
      }
      if (input.kind === "newlist") {
        const added = normalizeCategories(text.split(/[,\n]|\s+(?=#)/u)).map(categoryLabel);
        const current = reminders.require(input.reminderId);
        reminders.update(current.id, { categories: [...current.categories, ...added] });
      }
      if (input.kind === "prop_title" || input.kind === "prop_due") {
        const action = this.deps.approvalService.getAction(input.actionId);
        if (action && action.status === "pending") {
          const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
          if (input.kind === "prop_title") {
            Object.assign(payload, taggedTitle(text, reminderInputFromPayload(payload).categories));
          } else {
            payload.dueAt = this.typedDate(text);
          }
          const due = typeof payload.dueAt === "string" && payload.dueAt ? ` (${payload.dueAt})` : "";
          this.deps.approvalService.updatePendingAction(action.id, payload, `TODO${due}: ${String(payload.title)}`);
        }
      }
    } catch (err) {
      const problem = err instanceof UnreadableDate
        ? `I could not read a date in “${escapeText(text)}”. Try e.g. <code>ven 15:30</code> or <code>20/12 9</code>.`
        : `⚠️ ${escapeText(err instanceof Error ? err.message : String(err))}`;
      await this.deps.port.sendHtml(chatId, `<p>${problem}</p>`, undefined, threadId);
      return true;
    }

    if (entry.target) {
      const state = this.states.get(this.key(entry.target.chatId, entry.target.messageId));
      if (state) {
        if (state.type === "card" || state.type === "proposal") state.mode = "card";
        else if (state.mode === "date" || state.mode === "listpick") state.mode = "item";
        await this.redraw(entry.target.chatId, entry.target.messageId, state);
      }
    }
    return true;
  }

  // ------------------------------------------------------------------ buttons

  /** Handles rb:/ri:/rp: callbacks. Returns false for other callbacks. */
  async handleCallback(ctx: Context, threadId: number | undefined): Promise<boolean> {
    const data = ctx.callbackQuery?.data ?? "";
    const [prefix, act, id, arg] = data.split(":");
    if (prefix !== "rb" && prefix !== "ri" && prefix !== "rp") return false;
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;
    if (chatId === undefined || messageId === undefined) {
      await ctx.answerCallbackQuery().catch(() => undefined);
      return true;
    }
    const toast = (text?: string) => ctx.answerCallbackQuery(text ? { text: text.slice(0, 180) } : undefined).catch(() => undefined);

    try {
      if (act === "msg" && (prefix === "ri" || prefix === "rp")) {
        const action = prefix === "rp" ? this.deps.approvalService.getAction(id) : null;
        const origin = prefix === "ri" ? this.deps.reminderService.get(id)
          : action?.actionType === "create_reminder" ? reminderInputFromPayload(JSON.parse(action.payloadJson)) : null;
        const message = origin?.sourceMessageId && this.deps.conversationService?.getMessage(origin.sourceMessageId);
        if (!message || message.role !== "member" || message.conversationId !== origin?.sourceConversationId) {
          await toast("The original message is no longer available.");
        } else {
          const who = senderLabel(message)?.slice(0, 60) || "Message";
          const preview = `${who} · ${formatDue(message.sentAt, this.now())}\n${message.content}`;
          const text = preview.length > 200 ? `${preview.slice(0, 199)}…` : preview;
          await ctx.answerCallbackQuery({ text, show_alert: true });
        }
      } else if (prefix === "rb") await this.onBoardButton(chatId, messageId, threadId, act ?? "", id, toast);
      else if (prefix === "ri") await this.onReminderButton(chatId, messageId, threadId, act ?? "", id ?? "", arg, toast);
      else await this.onProposalButton(chatId, messageId, threadId, act ?? "", id ?? "", arg, toast);
    } catch (err) {
      await toast(`⚠️ ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }

  private async onBoardButton(
    chatId: number,
    messageId: number,
    threadId: number | undefined,
    act: string,
    arg: string | undefined,
    toast: (t?: string) => Promise<unknown>
  ): Promise<void> {
    const state = this.stateOf(chatId, messageId, threadId, "board");
    if (state.type !== "board") return void toast();
    if (act === "f") {
      if (state.projectId) return void toast();
      const choice = (await this.deps.reminderLists.lists()).find((l) => categoryToken(l.slug) === arg);
      if (!choice && arg !== "all") return void toast("Categoria non disponibile. Aggiorna la bacheca.");
      state.filter = choice?.slug;
      state.mode = "list";
    } else if (act === "lists" && !state.projectId) {
      state.categoryPage = Number(arg) || 0;
      state.mode = "lists";
    } else if (act === "done") state.mode = "done";
    else if (act === "b") state.mode = "list";
    else if (act === "r") state.mode = "list";
    else if (act === "new") {
      await toast();
      const listSlug = state.filter === undefined ? null : state.filter;
      await this.ask(
        chatId,
        threadId,
        { kind: "new", listSlug, projectId: state.projectId ?? null },
        null,
        `➕ New TODO${listSlug ? ` · 🏷 ${this.deps.reminderLists.nameOf(listSlug)}` : ""}: write it, with a time if it has one.`,
        "es. chiamare Rossi domani 15 #lavoro #urgente"
      );
      return;
    }
    await toast();
    await this.redraw(chatId, messageId, state);
  }

  private async onReminderButton(
    chatId: number,
    messageId: number,
    threadId: number | undefined,
    act: string,
    reminderId: string,
    arg: string | undefined,
    toast: (t?: string) => Promise<unknown>
  ): Promise<void> {
    const reminders = this.deps.reminderService;
    const state = this.stateOf(chatId, messageId, threadId, "card", reminderId);
    const r = reminders.get(reminderId);
    if (!r) {
      await toast("This TODO is gone");
      return;
    }
    const showItem = () => {
      if (state.type === "board") {
        state.mode = "item";
        state.itemId = reminderId;
      } else if (state.type === "card") state.mode = "item";
    };
    const backToBase = () => {
      if (state.type === "board") {
        state.mode = "list";
        state.itemId = undefined;
      } else if (state.type === "card") state.mode = "card";
    };
    /** After a change: the board goes back to its list, a card shows the result */
    const afterChange = () => {
      if (state.type === "board") backToBase();
      else if (state.type === "card") state.mode = "card";
    };
    const ask = async (input: PendingInput, prompt: string, placeholder: string) => {
      await toast();
      await this.ask(chatId, threadId, input, { chatId, messageId }, prompt, placeholder);
    };

    switch (act) {
      case "o":
        showItem();
        await toast();
        break;
      case "back":
        if (state.type === "board" && (state.mode === "date" || state.mode === "listpick")) state.mode = "item";
        else if (state.type === "card" && (state.mode === "date" || state.mode === "listpick")) state.mode = "card";
        else backToBase();
        await toast();
        break;
      case "d": {
        const res = reminders.complete(reminderId);
        await toast(res.nextReminder?.dueAt ? `✅ Done · next ${formatDue(res.nextReminder.dueAt, this.now())}` : "✅ Done");
        if (res.nextReminder && state.type === "card") state.reminderId = res.nextReminder.id;
        afterChange();
        break;
      }
      case "u":
        reminders.reopen(reminderId);
        await toast("↩ Back on the list");
        afterChange();
        break;
      case "x":
        reminders.delete(reminderId);
        await toast("🗑 Deleted");
        afterChange();
        break;
      case "z": {
        const updated = reminders.snooze(reminderId, Number(arg) || 60);
        await toast(`⏰ ${formatDue(updated.dueAt!, this.now())}`);
        afterChange();
        break;
      }
      case "t":
        if (state.type === "board") {
          state.mode = "date";
          state.itemId = reminderId;
        } else if (state.type === "card") state.mode = "date";
        await toast();
        break;
      case "T": {
        const preset = presetIso(arg ?? "", this.now(), r.dueAt);
        if (!preset.found) {
          await toast("That option expired, pick again");
          break;
        }
        const updated = reminders.update(reminderId, { dueAt: preset.iso });
        await toast(updated.dueAt ? `📅 ${formatDue(updated.dueAt, this.now())}` : "📅 No date");
        if (state.type === "board") state.mode = "item";
        else afterChange();
        break;
      }
      case "k":
        await ask({ kind: "due", reminderId }, `📅 When is “${r.title}”?`, "es. ven 15:30 · 20/12 9 · tra 2 ore");
        return;
      case "l":
        if (state.type !== "proposal") state.categoryPage = Number(arg) || 0;
        if (state.type === "board") {
          state.mode = "listpick";
          state.itemId = reminderId;
        } else if (state.type === "card") state.mode = "listpick";
        await toast();
        break;
      case "L": {
        const choice = (await this.deps.reminderLists.lists()).find((l) => categoryToken(l.slug) === arg);
        if (!choice) return void toast("Categoria non disponibile. Aggiorna la bacheca.");
        const current = reminders.require(reminderId);
        const remove = current.categories.some((v) => categoryKey(v) === choice.slug);
        const categories = choice.slug === null ? [] : remove
          ? current.categories.filter((v) => categoryKey(v) !== choice.slug)
          : [...current.categories, choice.name];
        reminders.update(reminderId, { categories });
        if (state.type === "board" || state.type === "card") state.mode = "listpick";
        if (state.type === "board") state.itemId = reminderId;
        await toast(choice.slug === null ? "Senza categoria" : `${remove ? "−" : "+"} ${choice.name}`);
        break;
      }
      case "Ln":
        await ask({ kind: "newlist", reminderId }, "🏷 Aggiungi categorie con # o separate da virgole.", "#produce #urgente");
        return;
      case "e":
        await ask({ kind: "rename", reminderId }, `✏️ New title for “${r.title}”:`, r.title.slice(0, 64));
        return;
      case "n":
        await ask({ kind: "notes", reminderId }, `📝 Notes for “${r.title}” (send - to clear):`, "notes");
        return;
      case "p": {
        const order = REMINDER_RECURRENCES;
        const next = order[(order.indexOf(r.recurrence as ReminderRecurrence) + 1) % order.length]!;
        if (next !== "none" && !r.dueAt) {
          await toast("Give it a date first");
          break;
        }
        reminders.update(reminderId, { recurrence: next });
        await toast(next === "none" ? "🔁 Does not repeat" : `🔁 ${next}`);
        showItem();
        break;
      }
      default:
        await toast();
        return;
    }
    await this.redraw(chatId, messageId, state);
  }

  private async onProposalButton(
    chatId: number,
    messageId: number,
    threadId: number | undefined,
    act: string,
    actionId: string,
    arg: string | undefined,
    toast: (t?: string) => Promise<unknown>
  ): Promise<void> {
    const approvals = this.deps.approvalService;
    const action = approvals.getAction(actionId);
    const known = this.states.get(this.key(chatId, messageId));
    // Board buttons (✅ A / ❌ A) act on the proposal and redraw the board
    const isBoard = known?.type === "board" || this.deps.port.getPinnedBoardId(chatId) === messageId;
    const state: MessageState = isBoard
      ? this.stateOf(chatId, messageId, threadId, "board")
      : known?.type === "proposal"
        ? known
        : { type: "proposal", actionId, mode: "card" };
    if (!action) {
      await toast("This proposal is gone");
      return;
    }
    if (action.status !== "pending" && act !== "back") {
      await toast("Already handled");
      await this.redraw(chatId, messageId, state);
      return;
    }

    switch (act) {
      case "ok": {
        const res = await approvals.approveAction(actionId);
        await toast(res.executed ? "✅ Added" : (res.error ?? "Could not add it"));
        if (state.type === "proposal") state.mode = "card";
        break;
      }
      case "no":
        approvals.rejectAction(actionId);
        await toast("❌ Dismissed");
        if (state.type === "proposal") state.mode = "card";
        break;
      case "t":
        if (state.type === "proposal") state.mode = "date";
        await toast();
        break;
      case "back":
        if (state.type === "proposal") state.mode = "card";
        await toast();
        break;
      case "T": {
        const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
        const preset = presetIso(arg ?? "", this.now(), typeof payload.dueAt === "string" ? payload.dueAt : null);
        if (!preset.found) {
          await toast("That option expired, pick again");
          break;
        }
        payload.dueAt = preset.iso;
        approvals.updatePendingAction(actionId, payload, `TODO${preset.iso ? ` (${preset.iso})` : ""}: ${String(payload.title)}`);
        await toast(preset.iso ? `📅 ${formatDue(preset.iso, this.now())}` : "📅 No date");
        if (state.type === "proposal") state.mode = "card";
        break;
      }
      case "k":
        await toast();
        await this.ask(chatId, threadId, { kind: "prop_due", actionId }, { chatId, messageId }, "📅 When?", "es. ven 15:30 · 20/12 9");
        return;
      case "e": {
        await toast();
        const title = this.proposalOf(action).title;
        await this.ask(chatId, threadId, { kind: "prop_title", actionId }, { chatId, messageId }, `✏️ Title for “${title}”:`, title.slice(0, 64));
        return;
      }
      default:
        await toast();
        return;
    }
    await this.redraw(chatId, messageId, state);
  }
}

/** A pasted list: one TODO per line, without bullets, numbers or checkboxes (at most 30). */
export function splitTodoLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.)]|\[[ xX]?\])\s+/, "").trim())
    .filter((l) => l.length > 0)
    .slice(0, 30);
}

function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
