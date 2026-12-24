import { Keyboard, type Api } from "grammy";
import type { StoredAttachment } from "../services/attachment.service.js";

/** Telegram Bot API refuses downloads above 20 MB. */
export const TELEGRAM_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** Telegram Bot API limits `input_field_placeholder` to 1-64 characters. */
const MAX_INPUT_PLACEHOLDER_LENGTH = 64;

export const PROJECT_MODE_BUTTONS = {
  status: "📊 Status",
  switchProject: "🔀 Switch",
  exit: "🚪 Exit",
} as const;

export type ProjectModeShortcut = "status" | "switch" | "exit";

/** Builds the text shown inside Telegram's message input box while in project mode. */
export function formatProjectInputPlaceholder(
  projectSlug: string,
  branch?: string | null
): string {
  const prefix = "📂 ";
  const suffix = " · /exit";
  const rawBranch = branch?.trim();
  const full = rawBranch
    ? `${prefix}${projectSlug} (${rawBranch})${suffix}`
    : `${prefix}${projectSlug}${suffix}`;
  if (full.length <= MAX_INPUT_PLACEHOLDER_LENGTH) return full;

  if (rawBranch) {
    // " (" + ")" = 3 chars
    const branchBudget =
      MAX_INPUT_PLACEHOLDER_LENGTH - prefix.length - projectSlug.length - 3 - suffix.length;
    if (branchBudget >= 6) {
      return `${prefix}${projectSlug} (${rawBranch.slice(0, branchBudget - 1)}…)${suffix}`;
    }
  }

  const withoutBranch = `${prefix}${projectSlug}${suffix}`;
  if (withoutBranch.length <= MAX_INPUT_PLACEHOLDER_LENGTH) return withoutBranch;
  const slugBudget = MAX_INPUT_PLACEHOLDER_LENGTH - prefix.length - suffix.length - 1;
  return `${prefix}${projectSlug.slice(0, Math.max(1, slugBudget))}…${suffix}`;
}

/** Compact persistent 1-row bottom bar + input-field placeholder for project mode. */
export function buildProjectModeKeyboard(
  projectSlug: string,
  branch?: string | null
): Keyboard {
  return new Keyboard()
    .text(PROJECT_MODE_BUTTONS.status)
    .text(PROJECT_MODE_BUTTONS.switchProject)
    .text(PROJECT_MODE_BUTTONS.exit)
    .resized()
    .persistent()
    .placeholder(formatProjectInputPlaceholder(projectSlug, branch));
}

/** Matches text sent by tapping one of the project-mode bottom bar buttons. */
export function parseProjectModeShortcut(text: string): ProjectModeShortcut | null {
  const trimmed = text.trim();
  if (trimmed === PROJECT_MODE_BUTTONS.status) return "status";
  if (trimmed === PROJECT_MODE_BUTTONS.switchProject) return "switch";
  if (trimmed === PROJECT_MODE_BUTTONS.exit) return "exit";
  return null;
}

export interface IncomingTelegramFile {
  fileId: string;
  fileName: string;
  mimeType?: string;
  sizeBytes?: number;
}

/** Updates are handled one after the other, so a download that stalls would silence the whole bot. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Lines of a worker's progress that are shown */
const PROGRESS_LINES = 5;

export async function downloadTelegramFile(
  api: Api,
  token: string,
  fileId: string,
  timeoutMs = DOWNLOAD_TIMEOUT_MS
): Promise<Buffer> {
  const file = await api.getFile(fileId);
  if (!file.file_path) {
    throw new Error("Telegram did not return a download path for this file");
  }
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Telegram file download failed (HTTP ${res.status})`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Files sent without a caption wait here until the next text message,
 * which then carries them into the brain turn.
 */
export class PendingAttachmentBuffer {
  private readonly byChat = new Map<string, StoredAttachment[]>();

  add(chatId: number | string, items: StoredAttachment[]): StoredAttachment[] {
    const key = String(chatId);
    const next = [...(this.byChat.get(key) ?? []), ...items].slice(-10);
    this.byChat.set(key, next);
    return next;
  }

  take(chatId: number | string): StoredAttachment[] {
    const key = String(chatId);
    const items = this.byChat.get(key) ?? [];
    this.byChat.delete(key);
    return items;
  }

  /** Puts files back (e.g. when the turn that took them failed). */
  restore(chatId: number | string, items: StoredAttachment[]): void {
    if (items.length === 0) return;
    const key = String(chatId);
    this.byChat.set(key, [...items, ...(this.byChat.get(key) ?? [])].slice(-10));
  }

  count(chatId: number | string): number {
    return this.byChat.get(String(chatId))?.length ?? 0;
  }

  clear(chatId: number | string): void {
    this.byChat.delete(String(chatId));
  }
}

/**
 * Telegram delivers an album as separate messages sharing a media_group_id
 * (caption only on one of them): collect them briefly and handle them as one.
 */
export class MediaGroupCollector<T> {
  private readonly groups = new Map<
    string,
    { items: T[]; captions: string[]; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly delayMs = 1500) {}

  add(
    key: string,
    item: T,
    caption: string,
    onComplete: (items: T[], caption: string) => void
  ): void {
    const existing = this.groups.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      if (caption) existing.captions.push(caption);
    }
    const group = existing ?? { items: [item], captions: caption ? [caption] : [], timer: undefined as never };
    group.timer = setTimeout(() => {
      this.groups.delete(key);
      onComplete(group.items, group.captions.join("\n").trim());
    }, this.delayMs);
    this.groups.set(key, group);
  }
}

/**
 * One Telegram message per running Codex worker, edited (throttled) with the
 * latest commands it runs, and deleted when the worker reports back.
 */
export function createWorkerProgressReporter(
  api: Api,
  chatId: number | string,
  options: { minEditIntervalMs?: number; messageThreadId?: number } = {}
): {
  update: (label: string, update: string) => void;
  finish: (label: string) => Promise<void>;
} {
  const minInterval = options.minEditIntervalMs ?? 3000;
  const threadOpts =
    options.messageThreadId !== undefined
      ? { message_thread_id: options.messageThreadId }
      : undefined;
  const workers = new Map<
    string,
    {
      messageId: Promise<number | null>;
      lines: string[];
      lastEdit: number;
      timer: ReturnType<typeof setTimeout> | null;
    }
  >();

  const render = (label: string, lines: string[]) =>
    [`⚙️ Codex worker running — ${label}`, ...lines.map((l) => `• ${l}`)].join("\n");

  const pretty = (update: string) =>
    (update.startsWith("cmd: ") ? `$ ${update.slice(5)}` : update).slice(0, 160);

  return {
    update(label, update) {
      const line = pretty(update);
      const existing = workers.get(label);
      if (!existing) {
        workers.set(label, {
          messageId: api
            .sendMessage(chatId, render(label, [line]), threadOpts)
            .then((m) => m.message_id)
            .catch(() => null),
          lines: [line],
          lastEdit: Date.now(),
          timer: null,
        });
        return;
      }
      existing.lines = [...existing.lines, line].slice(-PROGRESS_LINES);
      if (existing.timer) return;
      const wait = Math.max(0, minInterval - (Date.now() - existing.lastEdit));
      existing.timer = setTimeout(() => {
        existing.timer = null;
        existing.lastEdit = Date.now();
        const text = render(label, existing.lines);
        void existing.messageId.then((id) =>
          id === null ? undefined : api.editMessageText(chatId, id, text).catch(() => undefined)
        );
      }, wait);
    },

    async finish(label) {
      const w = workers.get(label);
      if (!w) return;
      workers.delete(label);
      if (w.timer) clearTimeout(w.timer);
      const id = await w.messageId;
      if (id !== null) await api.deleteMessage(chatId, id).catch(() => undefined);
    },
  };
}
