import { randomBytes } from "node:crypto";
import { InlineKeyboard, type Context } from "grammy";
import type { Automation, Controls } from "../automations/contracts.js";
import { MAX_WORKFLOW_JSON_BYTES } from "../automations/workflow/schema.js";
import type { Draft, Turn, WorkflowStudio } from "../automations/workflow/studio.js";
import type { Logger } from "../utils/logger.js";
import { reasonOf } from "./automation-board.js";
import { escapeRichHtml as esc } from "./rich.js";
import {
  describeChanges, isObject, mergeDefinitions, sameJson, type ActionLookup, type Json,
} from "./workflow-changes.js";
import {
  draftName, renderChat, renderDiscard, renderDraft, renderDrafts, renderJsonQuestion, renderNew, renderProposal,
  renderPublished, renderRefusedImport, renderReview, renderVersions, type DraftContext, type DraftNews,
} from "./workflow-drafts.view.js";
import { fitsPlain, placeKey, readTap, showAt, type Place, type Tap, type WorkflowPort, type WorkflowView } from "./workflow-port.js";

const CHAT_TTL_MS = 30 * 60_000;
const QUESTION_TTL_MS = 15 * 60_000;
/** The studio keeps this many turns of a conversation */
const MAX_TURNS = 200;
const MAX_REMEMBERED = 100;
/** Values are cut in a summary. The review shows them whole. */
const SUMMARY_CLIP = 160;

type Show = (view: WorkflowView) => Promise<void>;
/** `draftId` is null until the first answer creates the draft. */
interface Chat { draftId: string | null; expiresAt: number }
interface Question { base: Draft | null; expiresAt: number }
type Remembered =
  | { kind: "undo"; draftId: string; before: Json; after: Json }
  | { kind: "proposal"; base: Draft; proposed: Json; turns: Turn[] };
export interface JsonFile { fileName: string; mimeType?: string; sizeBytes?: number }

class Refused extends Error {}

function parseDefinition(text: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
  } catch {
    throw new Error("That is not valid JSON. Use straight quotes and no trailing commas. If Telegram cut it, send it as a .json file.");
  }
  if (!isObject(value)) throw new Error("Send one JSON object.");
  if (value.handler !== undefined && value.handler !== "workflow") {
    throw new Error("This is another kind of automation. Send it with /automations create {JSON}.");
  }
  return value;
}

/** A checklist in plain words. The studio turns its lines into steps. */
function isPlain({ checklist }: Json): boolean {
  return Array.isArray(checklist) && checklist.length > 0 && checklist.every((line) => typeof line === "string");
}

/**
 * Workflow drafts in Telegram: written in chat, imported as JSON, reviewed and published. The draft is
 * the one the web editor shows, so it can change at any moment. Every change is therefore compared with
 * the version it was made for: it is saved at once when that is still the current one, and shown for a
 * decision otherwise. Validation, simulation and publication stay in WorkflowStudio.
 */
export class WorkflowDraftsController {
  private readonly chats = new Map<string, Chat>();
  private readonly questions = new Map<string, Question>();
  private readonly turns = new Map<string, Promise<void>>();
  private readonly remembered = new Map<string, Remembered>();
  /** Drafts being simulated or published */
  private readonly busy = new Set<string>();

  constructor(
    private readonly deps: {
      studio: Pick<WorkflowStudio, "list" | "get" | "save" | "discard" | "versions" | "assist" | "validate" | "simulate" | "publish">;
      controls: Pick<Controls, "inspect">;
      port: WorkflowPort;
      logger: Pick<Logger, "warn">;
      actions: ActionLookup;
      timeZone: string;
      webOrigin: string | null;
      now?: () => number;
    }
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ------------------------------------------------------------------ views

  private link(draftId?: string): WorkflowView["link"] {
    const { webOrigin } = this.deps;
    return webOrigin ? { text: "🌐 Open the web editor", url: `${webOrigin}/#/automations${draftId ? `/${draftId}` : ""}` } : undefined;
  }

  private activeOf({ automationId }: Draft): Automation | null {
    return automationId ? this.deps.controls.inspect(automationId).config : null;
  }

  private context(draft: Draft, to?: Place): DraftContext {
    const { actions, timeZone } = this.deps;
    return {
      actions, timeZone, active: this.activeOf(draft), link: this.link(draft.id),
      chatting: to && this.chatAt(to)?.draftId === draft.id,
    };
  }

  private view(to: Place, draft: Draft, said?: DraftNews): WorkflowView {
    return renderDraft(draft, this.context(draft, to), said);
  }

  private changes(before: Json, after: Json): string[] {
    return describeChanges(before, after, { clip: SUMMARY_CLIP, actions: this.deps.actions });
  }

  // ------------------------------------------------------------------ work that takes a while

  /**
   * Handlers do not wait for this: the bot must keep answering while the assistant thinks. `status` is
   * the message that turns into the result.
   */
  private async work(to: Place, status: Promise<number | null>, draftId: string | null, task: (show: Show) => Promise<void>): Promise<void> {
    const { port, logger } = this.deps;
    let messageId = await status.catch(() => null);
    const show: Show = async (view) => { messageId = await showAt(port, to, messageId, view); };
    try {
      await task(show);
    } catch (err) {
      logger.warn({ err, draftId }, "A workflow draft request failed");
      await show(this.failure(`⚠️ ${reasonOf(err)}`, draftId))
        .catch((error) => logger.warn({ err: error }, "Could not show a workflow draft error"));
    }
  }

  private failure(text: string, draftId: string | null): WorkflowView {
    const [label, data] = draftId ? ["📝 Open the draft", `wf:o:${draftId}`] : ["📝 Drafts", "wf:l"];
    return { html: `<p>${esc(text)}</p>`, keyboard: new InlineKeyboard().text(label!, data!) };
  }

  /** One request at a time in each chat, so that every change starts from the result of the one before. */
  private enqueue(to: Place, waiting: string, draftId: () => string | null, task: (show: Show) => Promise<void>): void {
    const key = placeKey(to);
    const status = this.deps.port.send(to, { html: `<p>${waiting}</p>` });
    status.catch(() => undefined);
    const turn: Promise<void> = (this.turns.get(key) ?? Promise.resolve()).then(() => this.work(to, status, draftId(), task)).finally(() => {
      if (this.turns.get(key) === turn) this.turns.delete(key);
    });
    this.turns.set(key, turn);
  }

  // ------------------------------------------------------------------ changes

  private remember(change: Remembered): string {
    const token = randomBytes(9).toString("base64url");
    this.remembered.set(token, change);
    while (this.remembered.size > MAX_REMEMBERED) this.remembered.delete(this.remembered.keys().next().value!);
    return token;
  }

  private take<K extends Remembered["kind"]>(token: string, kind: K): Extract<Remembered, { kind: K }> {
    const change = this.remembered.get(token);
    this.remembered.delete(token);
    if (change?.kind !== kind) throw new Refused("That button was already used, or Toro has restarted since.");
    return change as Extract<Remembered, { kind: K }>;
  }

  /** `before` is the current draft. The studio refuses the change if it is no longer. */
  private async save(to: Place, before: Draft, definition: Json, said: DraftNews, turns: Turn[] = []): Promise<WorkflowView> {
    // Saving the same thing again would only throw away its review
    if (!turns.length && sameJson(before.definition, definition)) return this.view(to, before, said);
    const draft = await this.deps.studio.save({
      id: before.id, revision: before.revision, definition,
      ...(turns.length ? { conversation: [...before.conversation, ...turns].slice(-MAX_TURNS) } : {}),
    });
    const changes = this.changes(before.definition, draft.definition);
    const undo = changes.length
      ? this.remember({ kind: "undo", draftId: draft.id, before: before.definition, after: draft.definition }) : undefined;
    return this.view(to, draft, { changes, undo, ...said });
  }

  /** Every new version of a definition comes through here, whoever wrote it. */
  private async propose(
    to: Place, show: Show, base: Draft | null, proposed: Json, said: DraftNews, turns: Turn[] = []
  ): Promise<string> {
    const { studio } = this.deps;
    if (!base) {
      const draft = await studio.save({ definition: proposed, conversation: turns });
      await show(this.view(to, draft, said));
      return draft.id;
    }
    const now = await studio.get(base.id);
    if (now.revision === base.revision) {
      await show(await this.save(to, now, proposed, said, turns));
      return now.id;
    }
    // The owner edited the draft in the meantime, here or in the web app
    const { definition, conflicts } = mergeDefinitions(base.definition, now.definition, proposed, "theirs");
    const changes = this.changes(now.definition, definition);
    if (!changes.length) {
      await show(await this.save(to, now, now.definition, said, turns));
      return now.id;
    }
    const token = this.remember({ kind: "proposal", base: now, proposed: definition, turns });
    await show(renderProposal(now, {
      ...said, changes,
      conflicts: conflicts.length ? `You also changed: ${conflicts.join(", ")}. Applying replaces your version there.` : undefined,
    }, token));
    return now.id;
  }

  private async undo(tap: Tap, token: string): Promise<void> {
    const { studio, port } = this.deps;
    const change = this.take(token, "undo");
    const now = await studio.get(change.draftId);
    // Taking back only this change keeps whatever was edited after it
    const { definition } = mergeDefinitions(change.after, now.definition, change.before, "mine");
    if (sameJson(now.definition, definition)) throw new Refused("Later edits already replaced that change.");
    const view = await this.save(tap.to, now, definition, { heading: "↩️ Undone. Edits made after it are still there." });
    await tap.toast("↩️ Undone");
    await showAt(port, tap.to, tap.messageId, view);
  }

  // ------------------------------------------------------------------ chat

  private chatAt(to: Place): Chat | undefined {
    const chat = this.chats.get(placeKey(to));
    return chat && chat.expiresAt >= this.now() ? chat : undefined;
  }

  private openChat(to: Place, draftId: string | null): Chat {
    this.deps.port.claimText(to);
    const chat = { draftId, expiresAt: this.now() + CHAT_TTL_MS };
    this.chats.set(placeKey(to), chat);
    return chat;
  }

  /** `/automations new …`: the description is already there. */
  describe(to: Place, text: string): void {
    this.instruct(to, this.openChat(to, null), text);
  }

  private instruct(to: Place, chat: Chat, message: string): void {
    const { studio } = this.deps;
    this.enqueue(to, "💭 Working on it…", () => chat.draftId, async (show) => {
      const base = chat.draftId ? await studio.get(chat.draftId) : null;
      const { definition, reply, summary, validation } = await studio.assist({
        definition: base?.definition ?? {}, conversation: base?.conversation ?? [], message,
      });
      // The same form the web editor saves
      const turns: Turn[] = [
        { role: "user", text: message },
        { role: "assistant", text: summary ? `${reply}\n\nChanges: ${summary}` : reply },
      ];
      if (!base) {
        // The card should already say that this chat goes on with the new draft
        const draft = await studio.save({ definition, conversation: turns });
        chat.draftId = draft.id;
        return show(this.view(to, draft, { reply, issues: validation.issues }));
      }
      await this.propose(to, show, base, definition, { reply, issues: validation.issues }, turns);
    });
  }

  /** Drops the open question and closes the chat, because the next text is for something else. */
  cancelInput(to: Place): void {
    this.questions.delete(placeKey(to));
    this.chats.delete(placeKey(to));
  }

  /** What the owner wrote, if a question or a chat about a draft is open here. */
  async consumeText(to: Place, text: string): Promise<boolean> {
    const key = placeKey(to);
    const question = this.openQuestion(key);
    // A text without brackets is not an answer to "send me the JSON"
    if (question && /[{}[\]]/.test(text)) {
      await this.importText(to, question, text);
      return true;
    }
    this.questions.delete(key);
    const chat = this.chatAt(to);
    if (!chat) {
      this.chats.delete(key);
      return false;
    }
    chat.expiresAt = this.now() + CHAT_TTL_MS;
    if (/^(```(json)?\s*)?\{/i.test(text) && !text.startsWith("{{")) await this.importText(to, chat, text);
    else this.instruct(to, chat, text);
    return true;
  }

  // ------------------------------------------------------------------ JSON

  private openQuestion(key: string): Question | undefined {
    const question = this.questions.get(key);
    return question && question.expiresAt >= this.now() ? question : undefined;
  }

  private async askJson(to: Place, draft: Draft | null): Promise<void> {
    const { port } = this.deps;
    const json = draft ? JSON.stringify(draft.definition, null, 2) : undefined;
    let view = renderJsonQuestion(draft, json);
    if (draft && json && !fitsPlain(view.html)) {
      await port.sendFile(to, { filename: `${draftName(draft).replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 60)}.json`, content: Buffer.from(json) });
      view = renderJsonQuestion(draft);
    }
    await port.send(to, view);
    await port.askText(to, draft ? `The new JSON for “${draftName(draft).slice(0, 100)}”:` : "The JSON of the workflow:", "{ … }");
    this.questions.set(placeKey(to), { base: draft, expiresAt: this.now() + QUESTION_TTL_MS });
  }

  /** `/automations create {…}` */
  async importNew(to: Place, text: string): Promise<void> {
    await this.importText(to, { base: null, expiresAt: 0 }, text);
  }

  /** After a mistake the question stays open, so the JSON can be corrected and sent again. */
  private async importText(to: Place, source: Question | Chat, text: string): Promise<void> {
    let definition: Json;
    try {
      definition = parseDefinition(text);
    } catch (err) {
      await this.deps.port.send(to, { html: `<p>⚠️ Nothing was saved. ${esc(reasonOf(err))}</p>` });
      return;
    }
    const chat = "draftId" in source ? source : null;
    const asked = "base" in source ? source.base : null;
    if (!chat) this.questions.delete(placeKey(to));
    const plain = isPlain(definition);
    this.enqueue(to, plain ? "💭 Turning the checklist into steps…" : "🔎 Checking the workflow…",
      () => chat?.draftId ?? asked?.id ?? null,
      async (show) => {
        const { studio } = this.deps;
        const base = chat?.draftId ? await studio.get(chat.draftId) : asked;
        // Plain lines replace only the steps: a draft keeps its name, its schedule and its rules
        const validation = await studio.validate({ definition: plain ? { ...base?.definition, ...definition } : definition });
        const proposed = plain ? validation.definition && { ...validation.definition } : definition;
        if (!proposed || validation.securityIssues.length) return show(renderRefusedImport(validation.issues));
        const id = await this.propose(to, show, base, proposed, {
          heading: base ? "✅ The JSON is in the draft." : "✅ Imported as a draft.", issues: validation.issues,
        });
        if (chat) chat.draftId = id;
      });
  }

  /** A .json file sent while a question or a chat about a draft is open. False when it is for something else. */
  async consumeFile(to: Place, { fileName, mimeType, sizeBytes = 0 }: JsonFile, download: () => Promise<Buffer>): Promise<boolean> {
    const source = this.openQuestion(placeKey(to)) ?? this.chatAt(to);
    if (!source || !(/\.json$/i.test(fileName) || mimeType === "application/json")) return false;
    try {
      const tooLong = new Error(`A workflow can have up to ${MAX_WORKFLOW_JSON_BYTES / 1024} KiB.`);
      if (sizeBytes > MAX_WORKFLOW_JSON_BYTES) throw tooLong;
      const data = await download();
      if (data.length > MAX_WORKFLOW_JSON_BYTES) throw tooLong;
      await this.importText(to, source, data.toString("utf8").replace(/^\uFEFF/, ""));
    } catch (err) {
      await this.deps.port.send(to, { html: `<p>⚠️ Nothing was saved. ${esc(reasonOf(err))}</p>` });
    }
    return true;
  }

  // ------------------------------------------------------------------ review and publication

  private async review(tap: Tap, draft: Draft): Promise<void> {
    const { studio, port } = this.deps;
    const { to } = tap;
    if (this.busy.has(draft.id)) return tap.toast("It is already being checked.");
    this.busy.add(draft.id);
    await tap.toast();
    const status = port.send(to, { html: "<p>🔎 Simulating… Nothing is sent or changed.</p>" });
    void this.work(to, status, draft.id, async (show) => {
      const review = await studio.simulate(draft.id, { revision: draft.revision });
      const pages = renderReview(review, draft, this.context(draft));
      if (!pages) {
        return show({ ...this.failure("This workflow is too long to review in a chat. Review and enable it in the web app.", draft.id), link: this.link(draft.id) });
      }
      const [first, ...rest] = pages;
      await show(first!);
      // If one of these does not arrive, neither does the button on the last one
      for (const page of rest) await port.send(to, page);
    }).finally(() => this.busy.delete(draft.id));
  }

  private async publish(tap: Tap): Promise<void> {
    const { studio, port, controls, timeZone } = this.deps;
    const { to, messageId, args: [draftId = "", revision, reviewId] } = tap;
    if (this.busy.has(draftId)) return tap.toast("Already on it.");
    this.busy.add(draftId);
    await tap.toast("Publishing…");
    void this.work(to, port.removeButtons(to, messageId).then(() => null), draftId, async (show) => {
      let config: Automation;
      try {
        config = await studio.publish(draftId, { revision: Number(revision), reviewId });
      } catch (err) {
        return show(this.failure(`⚠️ Nothing was published. ${reasonOf(err)}`, draftId));
      }
      for (const [key, chat] of this.chats) if (chat.draftId === draftId) this.chats.delete(key);
      await show(renderPublished(config, controls.inspect(config.id).next, timeZone));
    }).finally(() => this.busy.delete(draftId));
  }

  // ------------------------------------------------------------------ saved workflows

  /** The definition a saved workflow has now, and the drafts already made from it. */
  private async saved(automationId: string) {
    const { config } = this.deps.controls.inspect(automationId);
    const versions = await this.deps.studio.versions(automationId);
    const drafts = this.deps.studio.list().filter((draft) => draft.automationId === automationId && draft.baseRevision === config.revision);
    const at = (revision: number | null): Json => {
      const version = versions.find((entry) => entry.revision === revision);
      if (!version) throw new Refused("That revision no longer exists.");
      return { ...version.definition };
    };
    return { config, versions, drafts, at };
  }

  /** Puts a draft made from an older revision on top of the current one. */
  private async move(tap: Tap, draft: Draft): Promise<WorkflowView> {
    const { studio } = this.deps;
    if (!draft.automationId) throw new Refused("This draft is not based on a saved workflow.");
    const { config, at } = await this.saved(draft.automationId);
    if (draft.baseRevision === config.revision) return this.view(tap.to, draft);
    const current = at(config.revision);
    const { definition, conflicts } = mergeDefinitions(at(draft.baseRevision), draft.definition, current, "mine");
    const moved = await studio.save({ automationId: config.id, definition, conversation: draft.conversation });
    await studio.discard(draft.id, { revision: draft.revision });
    for (const chat of this.chats.values()) if (chat.draftId === draft.id) chat.draftId = moved.id;
    return this.view(tap.to, moved, {
      heading: `⤴️ The draft is now based on revision ${config.revision}. Compared with it:`,
      changes: this.changes(current, definition),
      conflicts: conflicts.length ? `Both had changed: ${conflicts.join(", ")}. The draft keeps your version there.` : undefined,
    });
  }

  // ------------------------------------------------------------------ buttons

  count(): number {
    return this.deps.studio.list().length;
  }

  private list(): WorkflowView {
    return renderDrafts(this.deps.studio.list(), this.deps.timeZone);
  }

  async sendList(to: Place): Promise<void> {
    await this.deps.port.send(to, this.list());
  }

  private newMenu(to: Place): WorkflowView {
    // Leave the previous conversation before asking how to start a new draft.
    this.deps.port.claimText(to);
    return renderNew(this.link());
  }

  async sendMenu(to: Place): Promise<void> {
    await this.deps.port.send(to, this.newMenu(to));
  }

  async handleCallback(ctx: Context, threadId?: number): Promise<void> {
    const tap = readTap(ctx, threadId);
    if (!tap) return;
    const { port, studio } = this.deps;
    try {
      const view = await this.act(tap);
      if (!view) return;
      await tap.toast();
      await showAt(port, tap.to, tap.messageId, view);
    } catch (err) {
      await tap.toast(`Nothing was done. ${reasonOf(err)}`, true);
      // An old button: show the draft as it is now
      const draftId = tap.args[0] ?? "";
      if (!draftId.startsWith("draft_")) return;
      const view = await (async () => this.view(tap.to, await studio.get(draftId)))().catch(() => this.list());
      await showAt(port, tap.to, tap.messageId, view);
    }
  }

  /** The view that takes the place of the message, or nothing when the button did something else. */
  private async act(tap: Tap): Promise<WorkflowView | void> {
    const { studio, port } = this.deps;
    const { to, act, args: [id = "", extra = ""] } = tap;
    /** The draft, if the button still speaks about this version of it. */
    const current = async () => {
      const draft = await studio.get(id);
      if (draft.revision !== Number(extra)) throw new Refused("The draft changed. This is the current one.");
      return draft;
    };
    switch (act) {
      case "l": return this.list();
      case "n": return this.newMenu(to);
      case "o": return this.view(to, await studio.get(id));
      case "nc":
      case "c": {
        const draft = act === "c" ? await studio.get(id) : null;
        this.openChat(to, draft?.id ?? null);
        await tap.toast();
        await port.send(to, renderChat(draft));
        return;
      }
      case "q": {
        const chat = this.chatAt(to);
        // The button of an older chat must not close the one that is open now
        if (chat && (chat.draftId ?? "") === id) this.chats.delete(placeKey(to));
        await tap.toast("Chat closed");
        return id ? this.view(to, await studio.get(id)) : { html: "<p>Chat closed.</p>", keyboard: new InlineKeyboard().text("📝 Drafts", "wf:l") };
      }
      case "nj":
      case "j": {
        const draft = act === "j" ? await studio.get(id) : null;
        await tap.toast();
        return this.askJson(to, draft);
      }
      case "r": return this.review(tap, await current());
      case "ok": return this.publish(tap);
      case "u": return this.undo(tap, id);
      case "ap": {
        const { base, proposed, turns } = this.take(id, "proposal");
        await tap.toast();
        await this.propose(to, async (view) => { await showAt(port, to, tap.messageId, view); }, base, proposed, { heading: "✅ Applied." }, turns);
        return;
      }
      case "kp": {
        const { base } = this.take(id, "proposal");
        return this.view(to, await studio.get(base.id), { heading: "Your version stays as it is." });
      }
      case "x": return renderDiscard(await current());
      case "xx": {
        const draft = await current();
        await studio.discard(draft.id, { revision: draft.revision });
        for (const [key, chat] of this.chats) if (chat.draftId === draft.id) this.chats.delete(key);
        await tap.toast("🗑 Discarded");
        return this.list();
      }
      case "e": {
        const { config, drafts: [draft], at } = await this.saved(id);
        return this.view(to, draft ?? (await studio.save({ automationId: id, definition: at(config.revision) })));
      }
      case "v": {
        const { config, versions } = await this.saved(id);
        return renderVersions(config, versions);
      }
      case "vr": {
        const { config, drafts, at } = await this.saved(id);
        const definition = at(Number(extra));
        const draft = drafts.find((entry) => sameJson(entry.definition, definition)) ?? (await studio.save({ automationId: id, definition }));
        return this.view(to, draft, {
          heading: `↩️ Revision ${extra} is now a draft. Compared with revision ${config.revision}:`, changes: this.changes(at(config.revision), definition),
        });
      }
      case "b": return this.move(tap, await studio.get(id));
      default: throw new Refused("Unknown button.");
    }
  }
}
