import { InlineKeyboard } from "grammy";
import type { Automation } from "../automations/contracts.js";
import type { Draft, WorkflowReview } from "../automations/workflow/studio.js";
import type { ValidationIssue, WorkflowDefinition } from "../automations/workflow/types.js";
import { clip } from "../utils/text.js";
import { formatInstant } from "./automation-board.view.js";
import { escapeRichHtml as esc, revealHidden } from "./rich.js";
import {
  describeChanges, describeTrigger, isObject, showValue, stepName, type ActionLookup, type Json,
} from "./workflow-changes.js";
import { fullestThatFits, paginate, pieces, type WorkflowView } from "./workflow-port.js";

/** The messages that create, change, review and publish a workflow. */

const shown = (text: string) => esc(revealHidden(text));
const breaks = (html: string) => html.replace(/\n/g, "<br>");
const MAX_LISTED = 20;

export function draftName({ definition }: Pick<Draft, "definition">): string {
  const { name } = definition;
  return typeof name === "string" && name.trim() ? name.trim() : "Untitled workflow";
}

export interface DraftContext {
  actions: ActionLookup;
  timeZone: string;
  /** The saved workflow that the draft changes, as it is now */
  active: Automation | null;
  /** What the owner writes in this chat changes this draft */
  chatting?: boolean;
  link?: WorkflowView["link"];
}

/** What just happened to the draft. */
export interface DraftNews {
  /** What was done. Left out of a proposal, where nothing is done yet. */
  heading?: string;
  /** The assistant's own words */
  reply?: string;
  changes?: string[];
  /** Places changed on both sides, and whose version is used */
  conflicts?: string;
  issues?: ValidationIssue[];
  undo?: string;
}

const errorsOf = (issues: ValidationIssue[] = []) => issues.filter(({ severity }) => severity === "error");

function list(title: string, items: string[], max: number): string {
  if (!items.length) return "";
  const more = items.length - max;
  return `<h4>${title}</h4>\n<ul>${items.slice(0, max).map((item) => `<li>${shown(clip(item, 400))}</li>`).join("")}${
    more > 0 ? `<li><i>${more} more</i></li>` : ""}</ul>`;
}

function news({ heading, reply, changes = [], conflicts, issues }: DraftNews, max: number): string {
  return [
    heading ? `<p>${esc(heading)}</p>` : "",
    reply ? `<p>${breaks(esc(clip(reply, 1500)))}</p>` : "",
    list("What changed", changes, max),
    conflicts ? `<p>⚠️ ${shown(clip(conflicts, 400))}</p>` : "",
    list("Still to fix before you can enable it", errorsOf(issues).map(({ message }) => message), Math.min(max, 6)),
  ].filter(Boolean).join("\n");
}

function stepItem(step: unknown, actions: ActionLookup): string {
  if (!isObject(step)) return shown(clip(showValue(step), 160));
  const { action, instruction, requireApproval } = step;
  const name = clip(stepName(step, actions), 80);
  const facts = [
    typeof action === "string" && actions(action)?.aiAssisted && !/\bAI\b/.test(name) ? "AI" : "",
    requireApproval === true ? "asks you first" : "",
    typeof instruction === "string" ? clip(instruction, 160) : "",
  ].filter(Boolean);
  return `<b>${shown(name)}</b>${facts.map((fact) => ` · ${shown(fact)}`).join("")}`;
}

export function renderDraft(draft: Draft, context: DraftContext, said: DraftNews = {}): WorkflowView {
  const { id, revision, baseRevision, definition } = draft;
  const { actions, active, chatting, link } = context;
  const outdated = active !== null && active.revision !== baseRevision;
  const steps = Array.isArray(definition.checklist) ? definition.checklist : [];
  const html = fullestThatFits([50, 12, 4], (size) => [
    news(said, size),
    `<h3>📝 ${shown(clip(draftName(draft), 120))}</h3>`,
    `<p>Draft, version ${revision}. ${active
      ? `The saved workflow (revision ${baseRevision}) ${active.enabled ? "keeps running" : "stays as it is"} until you approve this one.`
      : "Nothing runs until you review and approve it."}</p>`,
    `<p>Runs: <b>${shown(clip(describeTrigger(definition.trigger), 300))}</b></p>`,
    steps.length ? `<ol>${steps.slice(0, size).map((step) => `<li>${stepItem(step, actions)}</li>`).join("")}</ol>` : "<p>No steps yet.</p>",
    steps.length > size ? `<p><i>${steps.length - size} more steps</i></p>` : "",
    outdated ? `<p>⚠️ The saved workflow is now at revision ${active.revision}. Move this draft onto it before you review it.</p>` : "",
    chatting ? "<p><i>Write the next change here, or close the chat.</i></p>" : "",
  ].filter(Boolean).join("\n"));

  const keyboard = new InlineKeyboard();
  if (said.undo) keyboard.text("↩️ Undo", `wf:u:${said.undo}`).row();
  if (outdated) keyboard.text(`⤴️ Move onto revision ${active.revision}`, `wf:b:${id}`).row();
  else keyboard.text("🔎 Simulate and review", `wf:r:${id}:${revision}`).row();
  if (chatting) keyboard.text("✖️ Close chat", `wf:q:${id}`);
  else keyboard.text("💬 Change it in chat", `wf:c:${id}`);
  keyboard.text("{ } JSON", `wf:j:${id}`).row()
    .text("🗑 Discard", `wf:x:${id}:${revision}`).text("‹ Drafts", "wf:l");
  return { html, keyboard, link };
}

export function renderDrafts(drafts: Draft[], timeZone: string): WorkflowView {
  const keyboard = new InlineKeyboard();
  const some = drafts.slice(0, MAX_LISTED);
  for (const draft of some) keyboard.text(clip(draftName(draft), 40), `wf:o:${draft.id}`).row();
  keyboard.text("➕ New", "wf:n").text("‹ All automations", "au:l");
  const items = some.map((draft) =>
    `<li><b>${shown(clip(draftName(draft), 80))}</b><br>${draft.automationId ? `changes revision ${draft.baseRevision}` : "new"} · edited ${esc(formatInstant(draft.updatedAt, timeZone))}</li>`);
  return {
    html: [
      "<h3>📝 Workflow drafts</h3>",
      items.length ? `<ul>${items.join("")}</ul>` : "<p>No draft yet.</p>",
      drafts.length > MAX_LISTED ? `<p><i>${drafts.length - MAX_LISTED} more are in the web app.</i></p>` : "",
    ].filter(Boolean).join("\n"),
    keyboard,
  };
}

export function renderNew(link?: WorkflowView["link"]): WorkflowView {
  return {
    html: "<h3>➕ New automation</h3>\n<p>Describe it in your own words, or import a checklist or a complete workflow as JSON. You get a draft: nothing runs before you review and approve it.</p>",
    keyboard: new InlineKeyboard().text("💬 Describe it", "wf:nc").text("{ } Import JSON", "wf:nj").row().text("‹ All automations", "au:l"),
    link,
  };
}

export function renderChat(draft: Draft | null): WorkflowView {
  return {
    html: draft
      ? `<h3>💬 ${shown(clip(draftName(draft), 120))}</h3>\n<p>Write what to change. Every change is saved in the draft and can be undone.</p>`
      : "<h3>💬 New automation</h3>\n<p>What should it do, and when? For example:</p>\n<blockquote>Every Friday at 18:00, summarize the emails I have not answered and send me the summary here.</blockquote>",
    keyboard: new InlineKeyboard().text("✖️ Close chat", draft ? `wf:q:${draft.id}` : "wf:q"),
  };
}

const CHECKLIST_EXAMPLE = JSON.stringify({ checklist: [
  "Read the unread emails of this week", "Summarize them by priority", "Send me the summary on Telegram",
] }, null, 2);

/** `json` is left out when it was sent as a file. */
export function renderJsonQuestion(draft: Draft | null, json?: string): WorkflowView {
  const how = "as a message, or as a .json file if it is long (Telegram cuts messages at 4,096 characters)";
  return {
    html: draft
      ? [
          `<h3>{ } ${shown(clip(draftName(draft), 120))}</h3>`,
          `<p>Send back the whole JSON with your changes, ${how}.</p>`,
          json === undefined ? "<p>The current JSON is in the file above.</p>" : `<pre>${esc(json)}</pre>`,
        ].join("\n")
      : `<h3>{ } Import a workflow</h3>\n<p>Send its JSON ${how}. A checklist in plain words works too:</p>\n<pre>${esc(CHECKLIST_EXAMPLE)}</pre>`,
    keyboard: new InlineKeyboard().text("Cancel", "in_cancel"),
  };
}

/** The draft changed while the assistant, or the owner, was preparing these changes. */
export function renderProposal(draft: Draft, said: DraftNews, token: string): WorkflowView {
  return {
    html: fullestThatFits([50, 12, 4], (size) => [
      `<h3>⚖️ ${shown(clip(draftName(draft), 120))} changed in the meantime</h3>`,
      "<p>Your other changes are safe, and nothing was applied yet. Applying this would make these changes to the current draft:</p>",
      news({ ...said, heading: undefined }, size),
    ].join("\n")),
    keyboard: new InlineKeyboard().text("✅ Apply", `wf:ap:${token}`).text("Keep mine", `wf:kp:${token}`),
  };
}

export function renderDiscard(draft: Draft): WorkflowView {
  return {
    html: `<h3>Discard this draft?</h3>\n<p>${shown(clip(draftName(draft), 200))}</p>\n<p>${draft.automationId ? "The saved workflow stays as it is." : "It is not saved anywhere else."}</p>`,
    keyboard: new InlineKeyboard().text("🗑 Discard", `wf:xx:${draft.id}:${draft.revision}`).text("Keep it", `wf:o:${draft.id}`),
  };
}

export function renderVersions(
  config: Automation, versions: Array<{ revision: number; definition: WorkflowDefinition }>, link?: WorkflowView["link"]
): WorkflowView {
  const keyboard = new InlineKeyboard();
  const some = versions.slice(0, 10);
  for (const { revision } of some) {
    if (revision !== config.revision) keyboard.text(`↩️ Bring back revision ${revision}`, `wf:vr:${config.id}:${revision}`).row();
  }
  keyboard.text("‹ Back", `au:o:${config.id}`);
  return {
    html: [
      `<h3>🗂 ${shown(clip(config.name, 120))}</h3>`,
      `<ul>${some.map(({ revision, definition }) =>
        `<li><b>Revision ${revision}</b>${revision === config.revision ? " · current" : ""}<br>${shown(clip(describeTrigger(definition.trigger), 160))} · ${definition.checklist.length} steps</li>`).join("")}</ul>`,
      versions.length > some.length ? `<p><i>${versions.length - some.length} older ones are in the web app.</i></p>` : "",
      "<p>An earlier revision comes back as a draft that you review like any other change.</p>",
    ].filter(Boolean).join("\n"),
    keyboard, link,
  };
}

function nextRuns(next: string[], trigger: unknown, fallback: string): string[] {
  const zone = isObject(trigger) && typeof trigger.timezone === "string" ? trigger.timezone : fallback;
  return next.slice(0, 3).map((iso) => formatInstant(iso, zone));
}

export function renderPublished(config: Automation, next: string[], timeZone: string): WorkflowView {
  const keyboard = new InlineKeyboard();
  if (config.trigger.kind === "manual") keyboard.text("⚡ Run now", `au:g:${config.id}:${config.revision}`).row();
  const [first] = nextRuns(next, config.trigger, timeZone);
  return {
    html: `<h3>✅ ${shown(clip(config.name, 120))} is active</h3>\n<p>Revision ${config.revision}. ${
      first ? `Next run: <b>${esc(first)}</b>` : shown(describeTrigger(config.trigger))}</p>`,
    keyboard: keyboard.text("🔁 Open", `au:o:${config.id}`),
  };
}

export function renderRefusedImport(issues: ValidationIssue[]): WorkflowView {
  const messages = errorsOf(issues).map(({ message }) => message);
  return {
    html: `<p>⚠️ Nothing was saved.</p>\n${list("Why", messages.length ? messages : ["The checklist could not be read."], 12)}`,
    keyboard: new InlineKeyboard().text("{ } Try again", "wf:nj").text("💬 Describe it", "wf:nc"),
  };
}

// ------------------------------------------------------------------ review

/** The longest a block can be. A longer value goes on in the next bullet: a review leaves nothing out. */
const BLOCK = 1500;
const MAX_REVIEW_MESSAGES = 8;

function bullets(items: string[]): string[] {
  const groups: string[][] = [];
  let size = 0;
  for (const item of items.flatMap((text) => pieces(revealHidden(text), BLOCK))) {
    if (!groups.length || size + item.length > BLOCK) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1)!.push(item);
    size += item.length;
  }
  return groups.map((group) => `<ul>${group.map((item) => `<li>${breaks(esc(item))}</li>`).join("")}</ul>`);
}

const section = (title: string, items: string[]) => items.length ? [`<h4>${title}</h4>`, ...bullets(items)] : [];

const FIELDS: Record<string, string> = {
  when: "only if", output: "result saved as", requireApproval: "asks you first", onError: "if it fails", maxRetries: "retries",
};
const CHOICES: Record<string, string> = { ask_owner: "asks you", fail: "stops", continue: "goes on" };
const CHANNELS: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp" };

/**
 * Everything the owner approves, in as few messages as possible. Only the last one has buttons, so an
 * approval always follows the whole review. Null when it is too long to read in a chat.
 */
export function renderReview(review: WorkflowReview, draft: Draft, context: DraftContext): WorkflowView[] | null {
  const { simulation, next, previous, reviewId } = review;
  const { actions, timeZone, link } = context;
  const definition: Json = { ...review.definition };
  const { validation, review: uses } = simulation;
  const steps = Array.isArray(definition.checklist) ? definition.checklist.filter(isObject) : [];
  const nameOf = (stepId: string) => {
    const index = steps.findIndex(({ id }) => id === stepId);
    return index < 0 ? stepId : `${index + 1}. ${stepName(steps[index]!, actions)}`;
  };
  const settings = (value: unknown) => isObject(value) ? Object.entries(value) : [];
  const { onError, onAmbiguity, maxRetries, preventDuplicates } = isObject(definition.policy) ? definition.policy : {};
  const told = settings(definition.notifications).flatMap(([event, on]) => on === true ? [event.replace(/^on/, "").toLowerCase()] : []);
  const problems = errorsOf(validation.issues);
  const warnings = validation.issues.filter(({ severity }) => severity !== "error");

  const blocks = [
    `<h3>🔎 ${shown(clip(draftName({ definition }), 200))}</h3>`,
    `<p>${previous ? `This replaces revision ${draft.baseRevision}, which stays in place until you approve.` : "This is a new workflow."} It was only simulated: nothing was sent or changed.</p>`,
    ...section("⚠️ Fix this first", problems.map(({ message }) => message)),
    ...section("When", [describeTrigger(definition.trigger), ...nextRuns(next, definition.trigger, timeZone).map((at) => `Next: ${at}`)]),
    ...(previous ? section("What changes", describeChanges({ ...previous }, definition, { actions })) : []),
    "<h4>Steps</h4>",
    ...steps.flatMap((step, index) => {
      const { id, action, title: _title, ...fields } = step;
      const result = simulation.steps.find(({ stepId }) => stepId === id);
      const info = typeof action === "string" ? actions(action) : undefined;
      const facts = [
        info?.label, info?.aiAssisted || result?.aiUsed ? "uses AI" : "", uses.approvalSteps.includes(String(id)) ? "✋ asks you every time" : "",
      ].filter(Boolean);
      return [
        `<p><b>${index + 1}. ${shown(clip(stepName(step, actions), 200))}</b><br>${shown(facts.join(" · ") || showValue(action))}</p>`,
        ...bullets([
          ...Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => `${FIELDS[key] ?? key}: ${showValue(value)}`),
          ...(result?.status === "skipped" ? [`Skipped in the simulation${result.skippedReason ? `: ${result.skippedReason}` : ""}`] : []),
          ...(result?.issues ?? []),
        ]),
      ];
    }),
    ...section("Sends to", uses.recipients.map(({ channel, recipient, requiresApproval }) =>
      `${CHANNELS[channel] ?? channel}: ${recipient === "owner" && channel === "telegram" ? "you" : recipient}, ${requiresApproval ? "✋ asks you every time" : "without asking"}`)),
    ...section("Uses", [
      ...uses.accounts.map((account) => `Account: ${account}`),
      ...uses.sites.map((site) => `Site: ${site}`),
      ...uses.dataAccessed.map((data) => `Data: ${data.replace(/_/g, " ")}`),
      ...uses.expectedFiles.map((file) => `File: ${file}`),
    ]),
    ...section("AI decides", uses.aiDecisions.map(({ stepId }) => nameOf(stepId))),
    ...section("Asks for your approval", uses.approvalSteps.length ? uses.approvalSteps.map(nameOf) : ["Never: no step needs it."]),
    ...section("Parameters", settings(definition.parameters).map(([key, value]) => `${key}: ${showValue(value)}`)),
    ...section("Rules", [
      `When a step fails: ${CHOICES[String(onError)] ?? "asks you"}`,
      `When something is ambiguous: ${CHOICES[String(onAmbiguity)] ?? "asks you"}`,
      ...(maxRetries === undefined ? [] : [`Retries: ${showValue(maxRetries)}`]),
      ...(preventDuplicates === undefined ? [] : [`Avoids sending twice: ${showValue(preventDuplicates)}`]),
      `Tells you about: ${told.join(", ") || "nothing"}`,
    ]),
    ...section("Good to know", warnings.map(({ message }) => message)),
    reviewId
      ? `<p>Approving publishes exactly this and ${next.length ? "starts its schedule" : "makes it ready to run"}.</p>`
      : "<p>It cannot be enabled yet.</p>",
  ];

  const pages = paginate(blocks);
  if (pages.length > MAX_REVIEW_MESSAGES) return null;
  const keyboard = new InlineKeyboard();
  if (reviewId) keyboard.text("✅ Approve and enable", `wf:ok:${draft.id}:${review.revision}:${reviewId}`).row();
  keyboard.text("💬 Change it in chat", `wf:c:${draft.id}`).text("‹ Draft", `wf:o:${draft.id}`);
  return pages.map((html, index) => index === pages.length - 1 ? { html, keyboard, link } : { html });
}
