import { Keyboard } from "grammy";
import type { TelegramTopicRow } from "../db/schema.js";

/** Telegram Bot API limits `input_field_placeholder` to 1-64 characters. */
const MAX_PLACEHOLDER_LENGTH = 64;

export const TOPIC_BUTTONS = {
  // Generale
  projects: "📂 Projects",
  briefing: "📋 Briefing",
  // Jobs
  jobs: "⚙️ Jobs",
  pending: "⏳ Pending",
  // Reminders
  reminders: "⏰ Reminders",
  goals: "🎯 Goals",
  // Alerts
  alerts: "🔔 Alerts",
  // Project
  todo: "✅ TODO",
  status: "📊 Status",
  sessions: "🤖 Sessions",
  clear: "🧹 Clear",
} as const;

export type TopicShortcut =
  | "projects"
  | "briefing"
  | "jobs"
  | "pending"
  | "reminders"
  | "goals"
  | "alerts"
  | "todo"
  | "status"
  | "sessions"
  | "clear";

function clipPlaceholder(text: string): string {
  return text.length <= MAX_PLACEHOLDER_LENGTH
    ? text
    : `${text.slice(0, MAX_PLACEHOLDER_LENGTH - 1)}…`;
}

export function buildGeneralTopicKeyboard(): Keyboard {
  return new Keyboard()
    .text(TOPIC_BUTTONS.projects)
    .text(TOPIC_BUTTONS.jobs)
    .text(TOPIC_BUTTONS.briefing)
    .resized()
    .persistent()
    .placeholder(clipPlaceholder("💬 Generale · chiedi qualsiasi cosa a Toro"));
}

export function buildRemindersTopicKeyboard(): Keyboard {
  return new Keyboard()
    .text(TOPIC_BUTTONS.reminders)
    .text(TOPIC_BUTTONS.goals)
    .text(TOPIC_BUTTONS.briefing)
    .resized()
    .persistent()
    .placeholder(clipPlaceholder("⏰ Scrivi un TODO · es. chiamare Rossi domani 15"));
}

export function buildAlertsTopicKeyboard(): Keyboard {
  return new Keyboard()
    .text(TOPIC_BUTTONS.alerts)
    .text(TOPIC_BUTTONS.reminders)
    .text(TOPIC_BUTTONS.briefing)
    .resized()
    .persistent()
    .placeholder(clipPlaceholder("🔔 Alerts · messaggi in attesa di risposta"));
}

export function buildJobsTopicKeyboard(): Keyboard {
  return new Keyboard()
    .text(TOPIC_BUTTONS.jobs)
    .text(TOPIC_BUTTONS.pending)
    .text(TOPIC_BUTTONS.clear)
    .resized()
    .persistent()
    .placeholder(clipPlaceholder("⚙️ Jobs · controlla job attivi e pending"));
}

export function buildProjectTopicKeyboard(projectSlug: string, branch?: string | null): Keyboard {
  const b = branch?.trim();
  const name = b ? `${projectSlug} (${b})` : projectSlug;
  return new Keyboard()
    .text(TOPIC_BUTTONS.status)
    .text(TOPIC_BUTTONS.todo)
    .text(TOPIC_BUTTONS.sessions)
    .text(TOPIC_BUTTONS.clear)
    .resized()
    .persistent()
    .placeholder(clipPlaceholder(`📂 Scrivi cosa ti serve · ${name}`));
}

export function buildKeyboardForTopic(
  topic: Pick<TelegramTopicRow, "kind" | "projectSlug">,
  opts?: { branch?: string | null }
): Keyboard {
  if (topic.kind === "general") return buildGeneralTopicKeyboard();
  if (topic.kind === "reminders") return buildRemindersTopicKeyboard();
  if (topic.kind === "alerts") return buildAlertsTopicKeyboard();
  if (topic.kind === "jobs") return buildJobsTopicKeyboard();
  return buildProjectTopicKeyboard(topic.projectSlug ?? "project", opts?.branch);
}

/** Matches text sent by tapping one of the per-topic persistent bottom bar buttons. */
export function parseTopicShortcut(text: string): TopicShortcut | null {
  const trimmed = text.trim();
  if (trimmed === TOPIC_BUTTONS.projects) return "projects";
  if (trimmed === TOPIC_BUTTONS.briefing) return "briefing";
  if (trimmed === TOPIC_BUTTONS.jobs) return "jobs";
  if (trimmed === TOPIC_BUTTONS.pending) return "pending";
  if (trimmed === TOPIC_BUTTONS.reminders) return "reminders";
  if (trimmed === TOPIC_BUTTONS.goals) return "goals";
  if (trimmed === TOPIC_BUTTONS.alerts) return "alerts";
  if (trimmed === TOPIC_BUTTONS.todo) return "todo";
  if (trimmed === TOPIC_BUTTONS.status) return "status";
  if (trimmed === TOPIC_BUTTONS.sessions) return "sessions";
  if (trimmed === TOPIC_BUTTONS.clear) return "clear";
  return null;
}
