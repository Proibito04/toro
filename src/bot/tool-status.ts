/**
 * Turns raw tool names (e.g. `read_whatsapp_chat`) into a friendly, Telegram-HTML
 * progress message shown while the brain is working:
 *
 *   ✓ Read WhatsApp chat
 *   📧 Searching emails…
 *   🧠 Searching memories…
 */

/** [in progress, done] */
const VERBS: Record<string, [string, string]> = {
  add: ["Adding", "Added"],
  append: ["Appending", "Appended"],
  approve: ["Approving", "Approved"],
  cancel: ["Cancelling", "Cancelled"],
  check: ["Checking", "Checked"],
  complete: ["Completing", "Completed"],
  continue: ["Continuing", "Continued"],
  create: ["Creating", "Created"],
  delete: ["Deleting", "Deleted"],
  download: ["Downloading", "Downloaded"],
  edit: ["Editing", "Edited"],
  fetch: ["Fetching", "Fetched"],
  find: ["Finding", "Found"],
  get: ["Fetching", "Fetched"],
  humanize: ["Humanizing", "Humanized"],
  link: ["Linking", "Linked"],
  list: ["Listing", "Listed"],
  move: ["Moving", "Moved"],
  query: ["Querying", "Queried"],
  read: ["Reading", "Read"],
  refresh: ["Refreshing", "Refreshed"],
  register: ["Registering", "Registered"],
  reject: ["Rejecting", "Rejected"],
  remove: ["Removing", "Removed"],
  resolve: ["Resolving", "Resolved"],
  restore: ["Restoring", "Restored"],
  run: ["Running", "Ran"],
  save: ["Saving", "Saved"],
  schedule: ["Scheduling", "Scheduled"],
  search: ["Searching", "Searched"],
  send: ["Sending", "Sent"],
  set: ["Setting", "Set"],
  snooze: ["Snoozing", "Snoozed"],
  start: ["Starting", "Started"],
  sync: ["Syncing", "Synced"],
  unlink: ["Unlinking", "Unlinked"],
  update: ["Updating", "Updated"],
  upload: ["Uploading", "Uploaded"],
  write: ["Writing", "Wrote"],
};

/** Names that read badly when built from verb + words. */
const OVERRIDES: Record<string, [string, string]> = {
  propose_send_email: ["Drafting an email", "Drafted an email"],
  propose_send_telegram_message: ["Drafting a Telegram message", "Drafted a Telegram message"],
  propose_send_whatsapp_message: ["Drafting a WhatsApp message", "Drafted a WhatsApp message"],
  propose_t3_thread: ["Preparing a T3 thread", "Prepared a T3 thread"],
  propose_codex_session: ["Preparing a Codex session", "Prepared a Codex session"],
  read_messages: ["Reading messages", "Read messages"],
  get_message_context: ["Loading message context", "Loaded message context"],
  read_reply_pairs: ["Sampling writing style replies", "Sampled writing style replies"],
  read_emails_batch: ["Reading emails", "Read emails"],
  humanize_message: ["Applying your writing style", "Applied your writing style"],
};

const WORDS: Record<string, string> = {
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  codex: "Codex",
  t3: "T3",
};

/** First keyword found in the tool name picks the icon. */
const ICONS: Array<[string, string]> = [
  ["whatsapp", "💬"],
  ["telegram", "✈️"],
  ["email", "📧"],
  ["memor", "🧠"],
  ["reminder", "⏰"],
  ["note", "🗒️"],
  ["task", "✅"],
  ["calendar", "📅"],
  ["contact", "👤"],
  ["goal", "🎯"],
  ["codex", "🤖"],
  ["t3", "🤖"],
  ["link", "🔗"],
  ["project", "📁"],
  ["pending_action", "📝"],
  ["conversation", "🗂️"],
  ["message", "💬"],
  ["style", "✍️"],
  ["humanize", "✍️"],
  ["search", "🔎"],
];

const DEFAULT_ICON = "⚙️";
const EXTERNAL_ICON = "🧩";

function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface ToolDescription {
  icon: string;
  active: string;
  done: string;
  /** Name of the external MCP server, for hub tools like `calendar__list_events`. */
  server?: string;
}

export function describeTool(fullName: string): ToolDescription {
  const sep = fullName.indexOf("__");
  const server = sep > 0 ? fullName.slice(0, sep) : undefined;
  const name = (server ? fullName.slice(sep + 2) : fullName).toLowerCase();

  const icon = server
    ? EXTERNAL_ICON
    : (ICONS.find(([key]) => name.includes(key))?.[1] ?? DEFAULT_ICON);

  const override = OVERRIDES[name];
  if (override) return { icon, active: override[0], done: override[1], server };

  const words = name.split(/[_\-\s]+/).filter(Boolean);
  const verb = words[0] ? VERBS[words[0]] : undefined;
  const rest = (verb ? words.slice(1) : words).map((w) => WORDS[w] ?? w).join(" ");

  if (verb) {
    const tail = rest ? ` ${rest}` : "";
    return { icon, active: `${verb[0]}${tail}`, done: `${verb[1]}${tail}`, server };
  }
  const label = capitalize(rest || fullName);
  return { icon, active: label, done: label, server };
}

function formatStep(toolNames: string[], state: "active" | "done"): string[] {
  const counts = new Map<string, number>();
  for (const n of toolNames) counts.set(n, (counts.get(n) ?? 0) + 1);

  return [...counts].map(([name, count]) => {
    const d = describeTool(name);
    const times = count > 1 ? ` ×${count}` : "";
    const server = d.server ? ` <i>(${escapeHtml(d.server)})</i>` : "";
    return state === "done"
      ? `✓ ${escapeHtml(d.done)}${times}${server}`
      : `${d.icon} ${escapeHtml(d.active)}${times}${server}…`;
  });
}

/**
 * Renders the progress of a brain turn as Telegram HTML. `steps` holds the tool
 * names of each step in order; the last step is the one currently running.
 */
export function formatToolProgress(steps: string[][]): string {
  const lines: string[] = [];
  steps.forEach((step, i) => {
    lines.push(...formatStep(step, i === steps.length - 1 ? "active" : "done"));
  });
  return lines.join("\n");
}

export interface TurnToolStep {
  toolName: string;
  target?: string;
  status: "running" | "done" | "failed";
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

export interface TurnProgressState {
  phaseIcon: string;
  phase: string;
  phaseStartedAt: number;
  turnStartedAt: number;
  steps: TurnToolStep[];
  projectSlug?: string;
}

const TARGET_KEYS = [
  "chat_query",
  "project_slug",
  "project_query",
  "query",
  "account_slug",
  "session_id",
  "title",
  "subject",
  "to",
  "external_chat_id",
  "jid",
];

function clipInline(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatShortElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Picks a short human-friendly target from tool arguments (e.g. chat name or search query). */
export function extractToolTarget(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  for (const key of TARGET_KEYS) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return clipInline(val, 36);
    }
  }
  return undefined;
}

/** Plain-language one-line description of a tool call for `/jobs` and logs. */
export function describeToolCall(
  fullName: string,
  state: "active" | "done",
  target?: string
): string {
  const d = describeTool(fullName);
  const base = state === "done" ? d.done : d.active;
  const targetPart = target ? ` (${target})` : "";
  const serverPart = d.server ? ` [${d.server}]` : "";
  return `${base}${targetPart}${serverPart}`;
}

/**
 * Renders the full live status of a brain turn as Telegram rich HTML so the user
 * always sees the exact phase (context loading, thinking, running tools,
 * analyzing results) and elapsed time — never stuck on a finished tool name.
 * Tool steps form a checklist: ticked when done, unticked while running, ❌ on failure.
 */
export function formatTurnStatus(state: TurnProgressState, now: number = Date.now()): string {
  const blocks: string[] = [];

  if (state.projectSlug) {
    blocks.push(`<p>📂 <b>${escapeHtml(state.projectSlug)}</b></p>`);
  }

  // Show recent tool steps (keep message compact if many calls happen)
  const hiddenCount = Math.max(0, state.steps.length - 8);
  if (hiddenCount > 0) {
    blocks.push(`<p><i>… ${hiddenCount} earlier step(s) done</i></p>`);
  }

  let hasRunningTool = false;
  const items: string[] = [];
  for (const step of state.steps.slice(-8)) {
    const d = describeTool(step.toolName);
    const target = step.target ? ` <i>(${escapeHtml(step.target)})</i>` : "";
    const server = d.server ? ` <i>[${escapeHtml(d.server)}]</i>` : "";

    if (step.status === "running") {
      hasRunningTool = true;
      const elapsed = now - step.startedAt;
      const elapsedTag = elapsed >= 5000 ? ` <i>(${formatShortElapsed(elapsed)})</i>` : "";
      items.push(
        `<li><input type="checkbox">${d.icon} ${escapeHtml(d.active)}${target}${server}…${elapsedTag}</li>`
      );
    } else if (step.status === "done") {
      const dur = step.finishedAt ? step.finishedAt - step.startedAt : 0;
      const durTag = dur >= 2000 ? ` <i>(${formatShortElapsed(dur)})</i>` : "";
      items.push(
        `<li><input type="checkbox" checked>${escapeHtml(d.done)}${target}${server}${durTag}</li>`
      );
    } else {
      const errNote = step.error ? ` — <i>${escapeHtml(clipInline(step.error, 60))}</i>` : "";
      items.push(`<li>❌ ${escapeHtml(d.done)}${target}${server}${errNote}</li>`);
    }
  }
  if (items.length > 0) blocks.push(`<ul>${items.join("")}</ul>`);

  if (!hasRunningTool && state.phase) {
    const phaseElapsed = now - state.phaseStartedAt;
    const elapsedTag =
      phaseElapsed >= 5000 ? ` <i>(${formatShortElapsed(phaseElapsed)})</i>` : "";
    blocks.push(`<p>${state.phaseIcon} ${escapeHtml(state.phase)}${elapsedTag}</p>`);
  }

  const totalElapsed = now - state.turnStartedAt;
  if (totalElapsed >= 15_000) {
    blocks.push(`<footer>Working ${formatShortElapsed(totalElapsed)} · /jobs for details</footer>`);
  }

  return blocks.join("");
}
