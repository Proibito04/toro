import { InlineKeyboard } from "grammy";
import type { Automation, Definition, Run, RunStatus } from "../automations/contracts.js";
import { describeMailFilter } from "../automations/mail-filter.js";
import { escapeRichHtml as esc } from "./rich.js";
import { describeTrigger, isObject, showValue, stepName, type ActionLookup } from "./workflow-changes.js";

/** The `/automations` messages. Every value comes from saved data, so everything is escaped here. */

export interface AutomationView {
  html: string;
  keyboard: InlineKeyboard;
}
export interface AutomationDetails {
  config: Automation;
  warning?: string;
  next: string[];
  last: Run | null;
  /** Set for a workflow whose runs, versions and drafts have their own screens here */
  actions?: ActionLookup;
}
export type ConfirmKind = "resume" | "run" | "retire";

const MAX_LISTED = 40;
const MAX_HISTORY = 10;

export const RUN_STATUS: Record<RunStatus, { label: string; hint?: string }> = {
  queued: { label: "⏳ Queued" },
  running: { label: "🔄 Running" },
  waiting_for_login: { label: "🔑 Waiting for sign-in", hint: "Open the Toro app on Android to sign in. The run then continues by itself." },
  waiting_for_approval: { label: "✋ Waiting for approval", hint: "Decide on its card. /pending shows it again." },
  review: { label: "🔎 Needs review", hint: "Check the reason first, then retry." },
  uncertain: { label: "⚠️ Outcome unknown", hint: "It may have gone through and cannot be retried. Verify the external outcome and settle this run from the dashboard or owner API." },
  failed: { label: "❌ Failed", hint: "Nothing more happens until you retry." },
  cancelled: { label: "⏹ Cancelled" },
  succeeded: { label: "✅ Done" },
  rejected: { label: "🚫 Rejected by you" },
  expired: { label: "⌛ Approval expired" },
};

const CANCELLABLE: RunStatus[] = ["queued", "running", "waiting_for_login", "waiting_for_approval"];
const RETRYABLE: RunStatus[] = ["failed", "review"];

export function canCancel(run: Pick<Run, "status">): boolean {
  return CANCELLABLE.includes(run.status);
}

/** A preview is started again, not retried, and an uncertain run may already have had its effect. */
export function canRetry(run: Pick<Run, "status" | "preview" | "revision">, config: Automation): boolean {
  return RETRYABLE.includes(run.status) && !run.preview && config.enabled && !config.retired
    && config.revision === run.revision;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** With the zone name, so the hour around a daylight-saving change is clear. */
export function formatInstant(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  }).format(date);
}

function zoneOf(config: Automation, fallback: string): string {
  return config.trigger.kind === "cron" ? config.trigger.timezone : fallback;
}

function stateLabel(config: Automation): string {
  return config.retired ? "🗄 Retired" : config.enabled ? "🟢 Active" : "⏸ Paused";
}

function modeLabel(mode: Definition["mode"]): string {
  return mode === "live" ? "🔴 Live" : "🧪 Preview";
}

function triggerLabel({ trigger }: Definition): string {
  switch (trigger.kind) {
    case "manual":
      return "Only when you start it";
    case "mail":
      return `${trigger.filter ? "New" : "Every new"} email in ${trigger.account}${trigger.filter ? ` where ${describeMailFilter(trigger.filter)}` : ""}`;
    case "cron":
      return `${trigger.expression} (${trigger.timezone}), ${
        trigger.misfire === "once" ? "one catch-up run after downtime" : "missed runs are skipped"}`;
    default:
      return "Unknown trigger";
  }
}

/** Everything a configuration can do. The review, the details and the list of changes all use it. */
export function configRows(def: Definition, actions?: ActionLookup): Array<[label: string, value: string]> {
  const rows = (values: object): Array<[string, string]> => Object.entries(values).map(([key, value]) => [
    key,
    typeof value === "string" ? value : JSON.stringify(value),
  ]);
  if (def.handler === "workflow") {
    const { description, checklist, parameters } = def.parameters;
    return [
      ["Name", def.name],
      ...(description ? rows({ Description: description }) : []),
      ["Mode", modeLabel(def.mode)],
      ["When", describeTrigger(def.trigger)],
      ...(Array.isArray(checklist) ? checklist : []).map((step, index): [string, string] => [
        `Step ${index + 1}`, isObject(step) ? stepName(step, actions) : showValue(step),
      ]),
      ...(isObject(parameters) ? rows(parameters) : []),
    ];
  }
  return [
    ["Name", def.name],
    ["Runs", `${def.handler} v${def.version}`],
    ["Mode", modeLabel(def.mode)],
    ["When", triggerLabel(def)],
    ...rows(def.parameters),
  ];
}

/** "label: before → after" for each setting that differs. */
export function configChanges(before: Definition, after: Definition): string[] {
  const old = new Map(configRows(before));
  const now = new Map(configRows(after));
  return [...new Set([...old.keys(), ...now.keys()])]
    .filter((label) => old.get(label) !== now.get(label))
    .map((label) => `${label}: ${old.get(label) ?? "none"} → ${now.get(label) ?? "none"}`);
}

/** What Edit shows and expects back: the settings without Toro's own bookkeeping. */
export function definitionJson({ name, handler, version, mode, trigger, parameters }: Definition): string {
  return JSON.stringify({ name, handler, version, mode, trigger, parameters }, null, 2);
}

function configList(def: Definition, actions?: ActionLookup): string {
  return `<ul>${configRows(def, actions).map(([label, value]) => `<li>${esc(label)}: <b>${esc(value)}</b></li>`).join("")}</ul>`;
}

function nextList({ config, next }: AutomationDetails, timeZone: string): string {
  if (config.trigger.kind !== "cron") return "";
  if (next.length === 0) return "<h4>Next runs</h4><p>⚠️ This schedule has no upcoming run.</p>";
  return `<h4>Next runs</h4><ol>${next.slice(0, 3)
    .map((iso) => `<li>${esc(formatInstant(iso, zoneOf(config, timeZone)))}</li>`).join("")}</ol>`;
}

function runLines(run: Run, config: Automation, timeZone: string): string {
  const { label, hint } = RUN_STATUS[run.status];
  const facts = [
    formatInstant(run.createdAt, zoneOf(config, timeZone)),
    `attempts: ${run.attempts}`,
    ...(run.step ? [`step: ${clip(run.step, 60)}`] : []),
    ...(run.result ? [`result: ${clip(run.result, 160)}`] : []),
    ...(run.revision !== config.revision ? [`revision ${run.revision}`] : []),
  ];
  let held = hint;
  if (run.status === "queued" && !config.enabled && !run.preview) held = "Held until you activate the automation.";
  if (RETRYABLE.includes(run.status) && !canRetry(run, config)) {
    if (config.retired || config.revision !== run.revision) held = "This revision is no longer active.";
    else if (run.preview) held = "Check the reason, then start a new preview.";
    else held = "Check the reason and review the automation before resuming.";
  }
  return `<b>${label}</b>${run.preview ? " · 🧪 Preview" : ""}<br>${facts.map(esc).join(" · ")}${held ? `<br><i>${esc(held)}</i>` : ""}`;
}

function runButtons(keyboard: InlineKeyboard, run: Run, { config, actions }: Pick<AutomationDetails, "config" | "actions">, suffix = ""): void {
  if (actions) {
    keyboard.text(`☰ Open run${suffix}`, `wr:o:${run.id}`).row();
    return;
  }
  if (canCancel(run)) keyboard.text(`⏹ Cancel run${suffix}`, `au:c:${run.id}`).row();
  // The attempt count ties the button to the failure it was shown for
  if (canRetry(run, config)) keyboard.text(`🔁 Retry run${suffix}`, `au:y:${run.id}:${run.attempts}`).row();
}

/** `drafts`: how many workflow drafts there are, where they can be edited. */
export function renderList(items: AutomationDetails[], timeZone: string, retired = false, drafts?: number): AutomationView {
  const shown = items.filter(({ config }) => config.retired === retired);
  const retiredCount = items.filter(({ config }) => config.retired).length;
  const blocks = [`<h3>${retired ? "🗄 Retired automations" : "🔁 Automations"}</h3>`];
  if (shown.length === 0) {
    blocks.push(retired ? "<p>None.</p>" : `<p>No automation yet.${drafts === undefined ? " A new one starts paused and in preview." : ""}</p>`);
  } else {
    blocks.push(`<ul>${shown.slice(0, MAX_LISTED).map(({ config, next, last }) => {
      const parts = [stateLabel(config), modeLabel(config.mode)];
      if (config.enabled && next[0]) parts.push(`next ${formatInstant(next[0], zoneOf(config, timeZone))}`);
      if (last) parts.push(`last run: ${RUN_STATUS[last.status].label}`);
      return `<li><b>${esc(config.name)}</b><br>${parts.map(esc).join(" · ")}</li>`;
    }).join("")}</ul>`);
    if (shown.length > MAX_LISTED) blocks.push(`<p><i>${shown.length - MAX_LISTED} more are not shown.</i></p>`);
  }
  const keyboard = new InlineKeyboard();
  for (const { config } of shown.slice(0, MAX_LISTED)) keyboard.text(clip(config.name, 40), `au:o:${config.id}`).row();
  if (retired) keyboard.text("‹ All automations", "au:l");
  else {
    keyboard.text("➕ New", drafts === undefined ? "au:n" : "wf:n");
    if (drafts) keyboard.text(`📝 Drafts (${drafts})`, "wf:l");
    keyboard.text("🔄 Refresh", "au:l");
    if (retiredCount > 0) keyboard.row().text(`🗄 Retired (${retiredCount})`, "au:z");
  }
  return { html: blocks.join("\n"), keyboard };
}

/** `heading` and `changes` explain what was just saved. */
export function renderDetails(
  details: AutomationDetails,
  timeZone: string,
  saved?: { heading: string; changes?: string[] }
): AutomationView {
  const { config, last, actions } = details;
  const blocks: string[] = [];
  if (saved) blocks.push(`<p>${esc(saved.heading)}</p>`);
  if (saved?.changes?.length) blocks.push(`<ul>${saved.changes.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`);
  blocks.push(
    `<h3>${esc(config.name)}</h3>`,
    `<p>${stateLabel(config)} · revision ${config.revision} · <code>${esc(config.id)}</code></p>`,
    configList(config, actions),
    details.warning ? `<p>⚠️ ${esc(details.warning)}</p>` : "",
    config.retired ? "" : nextList(details, timeZone),
    last ? `<h4>Last run</h4><p>${runLines(last, config, timeZone)}</p>` : "<p>It has not run yet.</p>"
  );

  const keyboard = new InlineKeyboard();
  const ref = `${config.id}:${config.revision}`;
  if (last) runButtons(keyboard, last, details);
  if (!config.retired) {
    if (config.enabled) keyboard.text("⏸ Pause", `au:p:${ref}`);
    else keyboard.text("▶️ Review and activate", `au:r:${ref}`);
    keyboard.text("🧪 Preview", `au:t:${ref}`).row();
    // In preview mode every run is a preview, and a paused automation takes no new work
    if (config.enabled && config.mode === "live") keyboard.text("⚡ Run now", `au:g:${ref}`).row();
    if (actions) keyboard.text("✏️ Edit", `wf:e:${config.id}`).text("🗂 Versions", `wf:v:${config.id}`);
    else keyboard.text("✏️ Edit", `au:e:${ref}`);
    keyboard.text("🗄 Retire", `au:x:${ref}`).row();
  }
  keyboard.text("🕓 History", `au:h:${config.id}`).text("🔄 Refresh", `au:o:${config.id}`).row()
    .text("‹ All automations", "au:l");
  return { html: blocks.filter(Boolean).join("\n"), keyboard };
}

const CONFIRM: Record<ConfirmKind, { title: string; button: string }> = {
  resume: { title: "Activate this automation?", button: "✅ Activate" },
  run: { title: "Run it now?", button: "⚡ Run live" },
  retire: { title: "Retire this automation?", button: "🗄 Retire" },
};

/** What exactly is about to happen, for one revision. `token` is the single-use confirmation. */
export function renderConfirm(kind: ConfirmKind, details: AutomationDetails, timeZone: string, token: string): AutomationView {
  const { config, actions } = details;
  const { title, button } = CONFIRM[kind];
  const keyboard = new InlineKeyboard();
  const blocks = [`<h3>${title}</h3>`, `<p>Revision ${config.revision}</p>`, configList(config, actions)];
  if (details.warning) blocks.push(`<p>⚠️ ${esc(details.warning)}</p>`);
  if (kind === "retire") {
    blocks.push("<p>It stops for good, and its queued runs and open approvals can no longer act. The history stays.</p>");
  } else {
    blocks.push(config.mode === "live"
      ? `<p>🔴 <b>Live</b>: it works with real accounts and documents. ${config.handler === "workflow"
          ? "It asks you before every step that needs your approval." : "A message still needs your approval each time."}</p>`
      : "<p>🧪 <b>Preview</b>: it only reports what it would do.</p>");
    if (kind === "resume") blocks.push(nextList(details, timeZone));
  }
  const dead = kind === "resume" && (details.warning || (config.trigger.kind === "cron" && details.next.length === 0));
  if (!dead) keyboard.text(`${button} revision ${config.revision}`, `au:ok:${token}:${config.id}`).row();
  keyboard.text("Cancel", `au:o:${config.id}`);
  return { html: blocks.filter(Boolean).join("\n"), keyboard };
}

export function renderHistory(details: Pick<AutomationDetails, "config" | "actions">, runs: Run[], timeZone: string): AutomationView {
  const { config } = details;
  const shown = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_HISTORY);
  const keyboard = new InlineKeyboard();
  shown.forEach((run, index) => runButtons(keyboard, run, details, ` ${index + 1}`));
  keyboard.text("🔄 Refresh", `au:h:${config.id}`).text("‹ Back", `au:o:${config.id}`);
  return {
    html: `<h3>🕓 ${esc(config.name)}</h3>\n${shown.length
      ? `<ol>${shown.map((run) => `<li>${runLines(run, config, timeZone)}</li>`).join("")}</ol>`
      : "<p>It has not run yet.</p>"}`,
    keyboard,
  };
}

const EXAMPLES: Definition[] = [
  {
    name: "Daily check", handler: "heartbeat", version: 1, mode: "preview",
    trigger: { kind: "cron", expression: "0 9 * * *", timezone: "Europe/Rome", misfire: "once" },
    parameters: {},
  },
  {
    name: "Mail check", handler: "heartbeat", version: 1, mode: "preview",
    trigger: {
      kind: "mail", account: "MAILBOX",
      filter: {
        and: [
          { field: "from", op: "is", value: "someone@example.com" },
          { or: [{ field: "subject", op: "is", value: "Update" }, { field: "subject", op: "contains", value: "notice" }] },
        ],
      },
    },
    parameters: {},
  },
  {
    name: "Manual check", handler: "heartbeat", version: 1, mode: "preview",
    trigger: { kind: "manual" },
    parameters: {},
  },
];

export function renderNewHelp(): string {
  return [
    "<h3>➕ New automation</h3>",
    "<p>Copy one, change it and send it back as JSON. It is saved paused.</p>",
    "<p>A mail filter looks at from, to, cc, subject or body with is, is_not, contains, not_contains, starts_with or ends_with. Combine conditions with and / or.</p>",
    ...EXAMPLES.map((def) => `<pre>${esc(definitionJson(def))}</pre>`),
  ].join("\n");
}

export function renderEditHelp(config: Automation): string {
  return [
    `<h3>✏️ ${esc(config.name)} · revision ${config.revision}</h3>`,
    "<p>Send back the whole JSON with your changes. Saving pauses the automation until you activate the new revision.</p>",
    `<pre>${esc(definitionJson(config))}</pre>`,
  ].join("\n");
}
