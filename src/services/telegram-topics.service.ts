import { and, asc, eq } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { telegramTopics, type ProjectRow, type TelegramTopicRow } from "../db/schema.js";
import { newId, nowIso } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";

export type TelegramTopicKind = "general" | "reminders" | "alerts" | "jobs" | "project";
/** The topics every owner chat has (projects come and go) */
export type FixedTopicKind = Exclude<TelegramTopicKind, "project">;

/** Telegram Bot API allowed RGB colors for forum topic icons. */
export type TelegramTopicColor =
  | 0x6fb9f0
  | 0xffd67e
  | 0xcb86db
  | 0x8eee98
  | 0xff93b2
  | 0xfb6f5f;

const GENERAL_TOPIC_KEY = "general";
export const GENERAL_TOPIC_NAME = "💬 Generale";
const GENERAL_ICON_COLOR: TelegramTopicColor = 0x6fb9f0;

const REMINDERS_TOPIC_KEY = "reminders";
export const REMINDERS_TOPIC_NAME = "⏰ Reminders";
const REMINDERS_ICON_COLOR: TelegramTopicColor = 0xffd67e;

const JOBS_TOPIC_KEY = "jobs";
export const JOBS_TOPIC_NAME = "⚙️ Jobs";
const JOBS_ICON_COLOR: TelegramTopicColor = 0xcb86db;

const ALERTS_TOPIC_KEY = "alerts";
export const ALERTS_TOPIC_NAME = "🔔 Alerts";
const ALERTS_ICON_COLOR: TelegramTopicColor = 0xfb6f5f;

/** Fixed topics in sidebar order: key, name, icon color, log label */
const FIXED_TOPICS: Record<FixedTopicKind, { key: string; name: string; color: TelegramTopicColor; label: string; order: number }> = {
  general: { key: GENERAL_TOPIC_KEY, name: GENERAL_TOPIC_NAME, color: GENERAL_ICON_COLOR, label: "General", order: 0 },
  reminders: { key: REMINDERS_TOPIC_KEY, name: REMINDERS_TOPIC_NAME, color: REMINDERS_ICON_COLOR, label: "Reminders", order: 1 },
  alerts: { key: ALERTS_TOPIC_KEY, name: ALERTS_TOPIC_NAME, color: ALERTS_ICON_COLOR, label: "Alerts", order: 2 },
  jobs: { key: JOBS_TOPIC_KEY, name: JOBS_TOPIC_NAME, color: JOBS_ICON_COLOR, label: "Jobs", order: 3 },
};

const PROJECT_TOPIC_COLORS: readonly TelegramTopicColor[] = [
  0x6fb9f0,
  0x8eee98,
  0xcb86db,
  0xff93b2,
  0xfb6f5f,
];

/** Minimal subset of grammY's `Api` needed for forum topic lifecycle operations. */
export interface TelegramTopicsApi {
  createForumTopic(
    chat_id: number | string,
    name: string,
    other?: { icon_color?: TelegramTopicColor; icon_custom_emoji_id?: string }
  ): Promise<{ message_thread_id: number; name: string }>;
  editForumTopic?(
    chat_id: number | string,
    message_thread_id: number,
    other?: { name?: string; icon_custom_emoji_id?: string }
  ): Promise<true>;
  deleteForumTopic?(chat_id: number | string, message_thread_id: number): Promise<true>;
}

export interface EnsureTopicResult {
  topic: TelegramTopicRow;
  created: boolean;
}

export interface SyncTopicsResult {
  general: EnsureTopicResult;
  reminders: EnsureTopicResult;
  alerts: EnsureTopicResult;
  jobs: EnsureTopicResult;
  projects: Array<{ project: ProjectRow; topic: TelegramTopicRow; created: boolean }>;
}

export function projectTopicKey(projectSlug: string): string {
  return `project:${projectSlug}`;
}

export function formatProjectTopicName(project: Pick<ProjectRow, "slug" | "name">): string {
  const label = (project.name || project.slug).trim();
  const full = `📂 ${label}`;
  return full.length <= 128 ? full : `${full.slice(0, 127)}…`;
}

export function pickProjectTopicColor(projectSlug: string): TelegramTopicColor {
  let hash = 0;
  for (let i = 0; i < projectSlug.length; i++) {
    hash = (hash * 31 + projectSlug.charCodeAt(i)) >>> 0;
  }
  return PROJECT_TOPIC_COLORS[hash % PROJECT_TOPIC_COLORS.length];
}

/** Private-chat topic deep link as documented by the Telegram Bot API. */
export function buildTelegramTopicLink(
  botUsername: string | null | undefined,
  threadId: number
): string | null {
  const clean = botUsername?.trim().replace(/^@/, "");
  if (!clean) return null;
  return `https://t.me/${clean}/${threadId}`;
}

/** True when Telegram reports that a previously saved topic no longer exists. */
export function isStaleThreadError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("message thread not found") ||
    msg.includes("topic_id_invalid") ||
    msg.includes("topic_deleted") ||
    msg.includes("thread not found")
  );
}

/** True when the bot or chat does not have private-chat forum topics enabled. */
export function isTopicsUnsupportedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("chat is not a forum") ||
    msg.includes("not a forum") ||
    msg.includes("topics_not_enabled") ||
    msg.includes("forum topics are not enabled")
  );
}

/**
 * Manages Telegram private-chat subtopics ("Threaded Mode"):
 * - One fixed subtopic for reminders, unanswered-message follow-ups, and reminder proposals
 * - One persistent subtopic per followed project (always open so you can chat directly about it)
 */
export class TelegramTopicsService {
  private readonly inflight = new Map<string, Promise<EnsureTopicResult>>();

  constructor(
    private readonly database: ToroDatabase,
    private readonly logger: Logger
  ) {}

  getTopicByKey(chatId: number | string, topicKey: string): TelegramTopicRow | null {
    return (
      this.database.db
        .select()
        .from(telegramTopics)
        .where(
          and(eq(telegramTopics.chatId, String(chatId)), eq(telegramTopics.topicKey, topicKey))
        )
        .get() ?? null
    );
  }

  getGeneralTopic(chatId: number | string): TelegramTopicRow | null {
    return this.getTopicByKey(chatId, GENERAL_TOPIC_KEY);
  }

  getRemindersTopic(chatId: number | string): TelegramTopicRow | null {
    return this.getTopicByKey(chatId, REMINDERS_TOPIC_KEY);
  }

  getJobsTopic(chatId: number | string): TelegramTopicRow | null {
    return this.getTopicByKey(chatId, JOBS_TOPIC_KEY);
  }

  getAlertsTopic(chatId: number | string): TelegramTopicRow | null {
    return this.getTopicByKey(chatId, ALERTS_TOPIC_KEY);
  }

  getFixedTopic(chatId: number | string, kind: FixedTopicKind): TelegramTopicRow | null {
    return this.getTopicByKey(chatId, FIXED_TOPICS[kind].key);
  }

  getProjectTopic(chatId: number | string, projectSlug: string): TelegramTopicRow | null {
    return this.getTopicByKey(chatId, projectTopicKey(projectSlug));
  }

  getTopicByThreadId(chatId: number | string, threadId: number): TelegramTopicRow | null {
    return (
      this.database.db
        .select()
        .from(telegramTopics)
        .where(and(eq(telegramTopics.chatId, String(chatId)), eq(telegramTopics.threadId, threadId)))
        .get() ?? null
    );
  }

  /** Lists all tracked subtopics for a chat (fixed ones in sidebar order, then projects alphabetically). */
  listTopics(chatId: number | string): TelegramTopicRow[] {
    const rows = this.database.db
      .select()
      .from(telegramTopics)
      .where(eq(telegramTopics.chatId, String(chatId)))
      .orderBy(asc(telegramTopics.name))
      .all();
    const order = (kind: string) => FIXED_TOPICS[kind as FixedTopicKind]?.order ?? 9;
    return rows.sort((a, b) => {
      const diff = order(a.kind) - order(b.kind);
      if (diff !== 0) return diff;
      return (a.projectSlug ?? a.name).localeCompare(b.projectSlug ?? b.name);
    });
  }

  saveTopic(input: {
    chatId: number | string;
    topicKey: string;
    kind: TelegramTopicKind;
    projectSlug?: string | null;
    threadId: number;
    name: string;
    pinnedMessageId?: number | null;
  }): TelegramTopicRow {
    const chatStr = String(input.chatId);
    const ts = nowIso();
    const existing = this.getTopicByKey(chatStr, input.topicKey);
    if (existing) {
      this.database.db
        .update(telegramTopics)
        .set({
          threadId: input.threadId,
          name: input.name,
          projectSlug: input.projectSlug ?? null,
          pinnedMessageId:
            input.pinnedMessageId !== undefined ? input.pinnedMessageId : existing.pinnedMessageId,
          updatedAt: ts,
        })
        .where(eq(telegramTopics.id, existing.id))
        .run();
      return this.getTopicByKey(chatStr, input.topicKey)!;
    }

    const row: TelegramTopicRow = {
      id: newId("top"),
      chatId: chatStr,
      topicKey: input.topicKey,
      kind: input.kind,
      projectSlug: input.projectSlug ?? null,
      threadId: input.threadId,
      name: input.name,
      pinnedMessageId: input.pinnedMessageId ?? null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(telegramTopics).values(row).run();
    return row;
  }

  setPinnedMessageId(
    chatId: number | string,
    topicKey: string,
    messageId: number | null
  ): TelegramTopicRow | null {
    const existing = this.getTopicByKey(chatId, topicKey);
    if (!existing) return null;
    this.database.db
      .update(telegramTopics)
      .set({ pinnedMessageId: messageId, updatedAt: nowIso() })
      .where(eq(telegramTopics.id, existing.id))
      .run();
    return this.getTopicByKey(chatId, topicKey);
  }

  deleteTopicRecord(chatId: number | string, topicKey: string): boolean {
    const res = this.database.db
      .delete(telegramTopics)
      .where(and(eq(telegramTopics.chatId, String(chatId)), eq(telegramTopics.topicKey, topicKey)))
      .run();
    return res.changes > 0;
  }

  private async ensureSingle(
    chatId: number | string,
    topicKey: string,
    createFn: () => Promise<EnsureTopicResult>
  ): Promise<EnsureTopicResult> {
    const existing = this.getTopicByKey(chatId, topicKey);
    if (existing) return { topic: existing, created: false };

    const lockKey = `${chatId}:${topicKey}`;
    const running = this.inflight.get(lockKey);
    if (running) {
      const res = await running;
      return { topic: res.topic, created: false };
    }

    const promise = createFn().finally(() => {
      this.inflight.delete(lockKey);
    });
    this.inflight.set(lockKey, promise);
    return promise;
  }

  /** Opens a fixed topic (General, Reminders, Alerts, Jobs) once per chat. */
  async ensureFixedTopic(
    api: TelegramTopicsApi,
    chatId: number | string,
    kind: FixedTopicKind
  ): Promise<EnsureTopicResult> {
    const spec = FIXED_TOPICS[kind];
    return this.ensureSingle(chatId, spec.key, async () => {
      const created = await api.createForumTopic(chatId, spec.name, { icon_color: spec.color });
      const row = this.saveTopic({
        chatId,
        topicKey: spec.key,
        kind,
        projectSlug: null,
        threadId: created.message_thread_id,
        name: created.name || spec.name,
      });
      this.logger.info(
        { chatId: String(chatId), threadId: row.threadId, name: row.name },
        `Opened Telegram ${spec.label} subtopic`
      );
      return { topic: row, created: true };
    });
  }

  /** Drops a stale fixed-topic record (e.g. deleted in Telegram) and opens a fresh topic. */
  async recreateFixedTopic(
    api: TelegramTopicsApi,
    chatId: number | string,
    kind: FixedTopicKind
  ): Promise<EnsureTopicResult> {
    this.deleteTopicRecord(chatId, FIXED_TOPICS[kind].key);
    return this.ensureFixedTopic(api, chatId, kind);
  }

  ensureGeneralTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.ensureFixedTopic(api, chatId, "general");
  }

  ensureRemindersTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.ensureFixedTopic(api, chatId, "reminders");
  }

  ensureAlertsTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.ensureFixedTopic(api, chatId, "alerts");
  }

  ensureJobsTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.ensureFixedTopic(api, chatId, "jobs");
  }

  async ensureProjectTopic(
    api: TelegramTopicsApi,
    chatId: number | string,
    project: Pick<ProjectRow, "slug" | "name">
  ): Promise<EnsureTopicResult> {
    const key = projectTopicKey(project.slug);
    return this.ensureSingle(chatId, key, async () => {
      const topicName = formatProjectTopicName(project);
      const created = await api.createForumTopic(chatId, topicName, {
        icon_color: pickProjectTopicColor(project.slug),
      });
      const row = this.saveTopic({
        chatId,
        topicKey: key,
        kind: "project",
        projectSlug: project.slug,
        threadId: created.message_thread_id,
        name: created.name || topicName,
      });
      this.logger.info(
        { chatId: String(chatId), project: project.slug, threadId: row.threadId, name: row.name },
        "Opened Telegram project subtopic"
      );
      return { topic: row, created: true };
    });
  }

  recreateGeneralTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.recreateFixedTopic(api, chatId, "general");
  }

  recreateRemindersTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.recreateFixedTopic(api, chatId, "reminders");
  }

  recreateAlertsTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.recreateFixedTopic(api, chatId, "alerts");
  }

  recreateJobsTopic(api: TelegramTopicsApi, chatId: number | string): Promise<EnsureTopicResult> {
    return this.recreateFixedTopic(api, chatId, "jobs");
  }

  /** Drops a stale project topic record and creates a fresh topic for the project. */
  async recreateProjectTopic(
    api: TelegramTopicsApi,
    chatId: number | string,
    project: Pick<ProjectRow, "slug" | "name">
  ): Promise<EnsureTopicResult> {
    this.deleteTopicRecord(chatId, projectTopicKey(project.slug));
    return this.ensureProjectTopic(api, chatId, project);
  }

  /** Explicitly deletes a topic from Telegram and removes its DB mapping. */
  async deleteTopic(
    api: TelegramTopicsApi,
    chatId: number | string,
    topicKey: string
  ): Promise<TelegramTopicRow | null> {
    const existing = this.getTopicByKey(chatId, topicKey);
    if (!existing) return null;
    if (api.deleteForumTopic) {
      await api.deleteForumTopic(chatId, existing.threadId).catch((err) => {
        if (!isStaleThreadError(err)) {
          this.logger.warn(
            { err, chatId: String(chatId), threadId: existing.threadId, topicKey },
            "Failed to delete Telegram forum topic (removing local record anyway)"
          );
        }
      });
    }
    this.deleteTopicRecord(chatId, topicKey);
    return existing;
  }

  /** Ensures the fixed subtopics (General, Reminders, Alerts, Jobs) plus one per followed project are open. */
  async syncTopics(
    api: TelegramTopicsApi,
    chatId: number | string,
    followedProjects: ProjectRow[]
  ): Promise<SyncTopicsResult> {
    const general = await this.ensureGeneralTopic(api, chatId);
    const reminders = await this.ensureRemindersTopic(api, chatId);
    const alerts = await this.ensureAlertsTopic(api, chatId);
    const jobs = await this.ensureJobsTopic(api, chatId);
    const seen = new Set<string>();
    const projects: SyncTopicsResult["projects"] = [];
    for (const project of followedProjects) {
      if (seen.has(project.slug)) continue;
      seen.add(project.slug);
      const res = await this.ensureProjectTopic(api, chatId, project);
      projects.push({ project, topic: res.topic, created: res.created });
    }
    return { general, reminders, alerts, jobs, projects };
  }
}
