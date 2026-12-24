import { InlineKeyboard } from "grammy";
import type { Automation } from "../automations/contracts.js";
import type { WorkflowMonitor } from "../automations/workflow/monitor.js";
import { clip } from "../utils/text.js";
import { canCancel, canRetry, RUN_STATUS } from "./automation-board.view.js";
import { escapeRichHtml as esc, revealHidden, richHtmlToPlainText } from "./rich.js";
import { stepName, type ActionLookup } from "./workflow-changes.js";
import { fitsPlain, fullestThatFits, type WorkflowView } from "./workflow-port.js";

/** The checklist of a run and the card that asks to approve one of its actions. */

export type RunDetails = ReturnType<WorkflowMonitor["inspect"]>;
type RunStep = RunDetails["steps"][number];
type Approval = NonNullable<RunDetails["approval"]>;

export interface RunContext {
  config: Automation;
  actions: ActionLookup;
  link?: WorkflowView["link"];
}

/** Enough of a version to recognize it in a button. The decision itself uses the whole version. */
export const VERSION_TOKEN = 20;
export const versionToken = ({ version }: Pick<Approval, "version">) => version.slice(0, VERSION_TOKEN);

/** The owner reads exactly what is there, also when a name or a text hides something. */
const shown = (text: string) => esc(revealHidden(text));

const MARK: Record<string, string> = {
  pending: "○", running: "●", succeeded: "✓", skipped: "–", failed: "✗", cancelled: "✗",
  waiting_for_approval: "✋", waiting_for_input: "❓", waiting_for_login: "🔑", uncertain: "⚠️",
};

function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

const words = (code: string) => code.replace(/_/g, " ");

function stepLine(step: RunStep, actions: ActionLookup): string {
  const { status, aiUsed, durationMs, result, error } = step;
  const facts = [
    aiUsed ? "AI" : "",
    durationMs === null ? "" : duration(durationMs),
    result ? clip(revealHidden(result).replace(/\s+/g, " "), 80) : "",
    error ? words(error) : "",
  ].filter(Boolean);
  const name = `${MARK[status] ?? "○"} ${shown(clip(stepName(step, actions), 80))}`;
  return [status === "running" ? `<b>${name}</b>` : name, ...facts.map((fact) => `<i>${esc(fact)}</i>`)].join(" · ");
}

function place(details: RunDetails, stepId: string, actions: ActionLookup): string {
  const index = details.steps.findIndex((step) => step.stepId === stepId);
  return index < 0 ? stepId : `step ${index + 1}, “${clip(stepName(details.steps[index]!, actions), 80)}”`;
}

function stateOf(details: RunDetails, { config, actions }: RunContext): { label: string; note?: string } {
  const { run, steps, input, paused } = details;
  const { label, hint } = RUN_STATUS[run.status];
  const current = steps.find(({ status }) => status !== "succeeded" && status !== "skipped");
  const at = (stepId = current?.stepId) => stepId ? place(details, stepId, actions) : "the end";
  if (input) return { label: "❓ Waiting for your answer", note: `It resumes at ${at(input.stepId)}.` };
  if (paused) {
    return run.status === "review"
      ? { label: "⏸ Paused", note: `It resumes at ${at()}.` }
      : { label: "⏸ Pausing", note: "It stops after the current step." };
  }
  switch (run.status) {
    case "queued": return { label, note: !config.enabled && !run.preview ? "Held until you activate the automation." : undefined };
    case "waiting_for_approval": return { label, note: "Nothing happens until you decide." };
    case "waiting_for_login": return { label, note: hint };
    case "uncertain":
      return { label, note: `It is unknown whether ${at()} went through. Check its destination, then record the outcome in the web app. Toro does not repeat it.` };
    case "failed":
    case "review": {
      const reason = run.result ? `Reason: ${words(run.result)}. ` : "";
      return { label, note: reason + (run.revision === config.revision ? "" : "The automation changed, so this run cannot continue.") };
    }
    default: return { label };
  }
}

const CHOICES: Record<string, string> = { retry: "🔁 Try the step again", skip: "⏭ Skip the step", cancel: "⏹ Cancel the run" };
/** Beyond this a button is hard to read, so the options are also listed above */
const MAX_BUTTON = 40;

/** `moved`: the same checklist continues in a newer message. */
export function renderRun(details: RunDetails, context: RunContext, { moved = false } = {}): WorkflowView {
  const { run, steps, input, paused, approval } = details;
  const { config, actions, link } = context;
  const { label, note } = stateOf(details, context);
  const done = steps.filter(({ status }) => status === "succeeded" || status === "skipped").length;
  const choices = input?.options ?? [];
  const current = steps.findIndex(({ status }) => status !== "succeeded" && status !== "skipped");
  const listChoices = choices.some((choice) => !CHOICES[choice] && choice.length > MAX_BUTTON);

  const html = fullestThatFits([24, 8, 3], (size) => {
    const middle = current < 0 ? steps.length : current;
    const from = Math.max(0, Math.min(middle - Math.floor(size / 2), steps.length - size));
    const after = steps.length - from - size;
    return [
      `<h3>${shown(config.name)}</h3>`,
      `<p>${done} of ${steps.length} complete · <b>${label}</b>${run.preview ? " · 🧪 Preview" : ""}</p>`,
      `<p>${[
        ...(from > 0 ? [`<i>${from} earlier steps</i>`] : []),
        ...steps.slice(from, from + size).map((step) => stepLine(step, actions)),
        ...(after > 0 ? [`<i>${after} more steps</i>`] : []),
      ].join("<br>")}</p>`,
      input ? `<blockquote>${shown(input.question)}</blockquote>` : "",
      listChoices ? `<ol>${choices.map((choice) => `<li>${shown(clip(choice, 120))}</li>`).join("")}</ol>` : "",
      note ? `<p>${esc(note)}</p>` : "",
      moved ? "<p><i>Continues in a newer message.</i></p>" : "",
    ].filter(Boolean).join("\n");
  });
  if (moved) return { html };

  const keyboard = new InlineKeyboard();
  choices.forEach((choice, index) => {
    const text = CHOICES[choice] ?? `${listChoices ? `${index + 1}. ` : ""}${clip(revealHidden(choice), MAX_BUTTON)}`;
    keyboard.text(text, `wr:q:${run.id}:${input!.id}:${index}`).row();
  });
  if (input && !choices.length) keyboard.text("✍️ Answer", `wr:t:${run.id}:${input.id}`).row();
  if (approval) keyboard.text("✋ Review and decide", `wr:v:${run.id}`).row();
  if (paused && run.status === "review") keyboard.text("▶️ Resume", `wr:u:${run.id}`);
  else if (!paused && (run.status === "running" || run.status === "queued")) keyboard.text("⏸ Pause", `wr:p:${run.id}`);
  else if (!paused && !input && canRetry(run, config)) keyboard.text("🔁 Retry", `wr:y:${run.id}:${run.attempts}`);
  if (canCancel(run) || run.status === "review") keyboard.text("⏹ Cancel", `wr:c:${run.id}`);
  keyboard.row().text("🔄 Refresh", `wr:o:${run.id}`).text("‹ Automation", `au:o:${config.id}`);
  return { html, keyboard, link };
}

export function renderCancel(details: RunDetails, context: RunContext): WorkflowView {
  const { run } = details;
  return {
    html: `<h3>Cancel this run?</h3>\n<p>${shown(context.config.name)}</p>\n<p>The remaining steps do not run. An action that has already started may still complete.</p>`,
    keyboard: new InlineKeyboard().text("⏹ Cancel the run", `wr:k:${run.id}`).text("Keep it", `wr:o:${run.id}`),
  };
}

// ------------------------------------------------------------------ approvals

/** `step`: approving gives permission and puts the step back in the queue. Anything else is sent on approval. */
export const isPermission = ({ actionType }: Approval) => actionType === "workflow_step";

export type ApprovalState =
  | "open" | "approving" | "rejecting" | "authorized" | "delivered" | "rejected" | "failed" | "uncertain" | "gone";

function heading(approval: Approval, state: ApprovalState): { title: string; note: string } {
  const permission = isPermission(approval);
  switch (state) {
    case "open":
      return permission
        ? { title: "✋ Authorize this step?", note: "Once you authorize it, the step goes back in the queue and runs with exactly this content." }
        : { title: "✋ Approve and send this?", note: "Approving sends exactly this, once." };
    case "approving": return { title: permission ? "⏳ Authorizing…" : "⏳ Sending…", note: "" };
    case "rejecting": return { title: "⏳ Rejecting…", note: "" };
    case "authorized": return { title: "✅ Authorized", note: "The step is queued. Its result will appear in the checklist." };
    case "delivered": return { title: "✅ Delivered", note: "" };
    case "rejected": return { title: "🚫 Rejected", note: "This action was not carried out, and the run ended." };
    case "failed": return { title: "❌ Not sent", note: "Sending did not start. You can retry from the checklist." };
    case "uncertain":
      return { title: "⚠️ Outcome unknown", note: "It may have been sent. Check the conversation, then record the outcome in the web app. Toro does not send it again by itself." };
    case "gone": return { title: "ℹ️ No longer waiting for you", note: "It changed or was already handled. This button did nothing." };
  }
}

/** What the owner decides on, word for word. A step without a message is described by its complete inputs. */
export function reviewText({ channel, text, caption, previewText }: Approval): { label: string; content: string } {
  const message = channel === "whatsapp" || channel === "telegram" ? caption ?? text : undefined;
  return message === undefined
    ? { label: "Details", content: revealHidden(previewText) }
    : { label: caption === undefined ? "Message" : "Caption", content: revealHidden(message) };
}

const CHANNELS: Record<string, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };

/** `above`: the text did not fit here and was sent just before this card. */
export function renderApproval(
  details: RunDetails, approval: Approval, context: RunContext,
  options: { state?: ApprovalState; above?: boolean; problem?: string } = {}
): WorkflowView {
  const { state = "open", above = false, problem } = options;
  const { run } = details;
  const { title, note } = heading(approval, state);
  const { label, content } = reviewText(approval);
  const channel = CHANNELS[approval.channel];
  // For a message the first line names the person or group behind the address
  const summary = channel ? approval.previewText.split("\n", 1)[0]! : "";
  const html = [
    `<h3>${title}</h3>`,
    problem ? `<p>⚠️ ${esc(problem)}</p>` : "",
    `<p><b>${shown(context.config.name)}</b> · ${shown(place(details, approval.stepId, context.actions))}</p>`,
    summary ? `<p>${shown(summary)}</p>` : "",
    channel ? `<p>${channel} to: ${approval.recipient === "owner" ? "you (owner)" : `<code>${shown(approval.recipient ?? "")}</code>`}</p>` : "",
    above ? `<p>${label}: in the message above, exactly as it is.</p>`
      : content.trim() ? `<h4>${label}</h4>\n<pre>${esc(content)}</pre>` : `<p>No ${label.toLowerCase()}.</p>`,
    approval.attachmentName
      ? `<h4>File</h4>\n<p><b>${shown(approval.attachmentName)}</b><br>${approval.sizeBytes ?? "?"} bytes<br>SHA-256 <code>${esc(approval.attachmentSha256 ?? "")}</code></p>`
      : "",
    note ? `<p>${esc(note)}</p>` : "",
  ].filter(Boolean).join("\n");

  const ref = `${run.id}:${versionToken(approval)}`;
  const keyboard = new InlineKeyboard();
  if (state === "approving" || state === "rejecting") return { html };
  if (state === "open") {
    keyboard.text(isPermission(approval) ? "✅ Authorize" : "✅ Approve and send", `wr:a:${ref}`).text("❌ Reject", `wr:x:${ref}`).row();
    if (approval.attachmentName) keyboard.text("📎 Send me the file to check", `wr:f:${ref}`).row();
  }
  keyboard.text("☰ Checklist", `wr:m:${run.id}`);
  return { html, keyboard, link: context.link };
}

/** Whether the card shows the text exactly, also if Telegram refuses the rich version. */
export function showsWhole({ html }: WorkflowView, content: string): boolean {
  return fitsPlain(html) && richHtmlToPlainText(html).includes(content.trim());
}
