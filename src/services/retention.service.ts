import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { Logger } from "../utils/logger.js";
import { pruneSenderPhones } from "./sender-contact.service.js";
import { pruneEmailCache } from "./email.service.js";
import { deleteWhatsAppDownloads } from "./whatsapp-media.js";

const RUN_EVERY_MS = 6 * 3600_000;

export interface RetentionResult {
  cutoff: string;
  messages: number;
  /** Chats left without messages (not linked to a project), deleted with their context */
  conversations: number;
  /** Chats that keep their row but had their context cleared (no messages left) */
  contexts: number;
  attentionItems: number;
  triageRuns: number;
  pendingActions: number;
  linkRequests: number;
  /** Cached emails, of every account and folder */
  emails: number;
  /** WhatsApp files downloaded from the deleted messages */
  downloads: number;
}

/**
 * Deletes everything older than RETENTION_DAYS: messages of every chat and email sender, those left
 * empty (with their context), cached emails, and the bookkeeping that came from them. Memories, reminders, goals, the blacklist and
 * chat<->project links are kept. Runs at start and every 6 hours.
 */
export class RetentionService {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly database: ToroDatabase,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now
  ) {}

  start(): void {
    if (this.timer) return;
    this.run();
    this.timer = setInterval(() => this.run(), RUN_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  run(): RetentionResult {
    const cutoff = new Date(this.now() - this.config.RETENTION_DAYS * 24 * 3600_000).toISOString();
    const sql = this.database.sqlite;
    try {
      let downloadMetadata: Array<{ metadataJson: string | null }> = [];
      const result = sql.transaction((): Omit<RetentionResult, "downloads"> => {
        downloadMetadata = sql
          .prepare(`SELECT metadata_json AS metadataJson FROM messages WHERE sent_at < ? AND metadata_json LIKE '%"savedPath"%'`)
          .all(cutoff) as Array<{ metadataJson: string | null }>;
        const messages = sql.prepare(`DELETE FROM messages WHERE sent_at < ?`).run(cutoff).changes;
        pruneSenderPhones(this.database);
        const conversations = sql
          .prepare(
            `DELETE FROM conversations
             WHERE source IN ('telegram_user', 'whatsapp', 'email')
               AND updated_at < ?
               AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)
               AND NOT EXISTS (SELECT 1 FROM project_links pl WHERE pl.conversation_id = conversations.id)`
          )
          .run(cutoff).changes;
        const contexts = sql
          .prepare(
            `UPDATE conversations SET summary = NULL, summary_until = NULL, summary_updated_at = NULL
             WHERE summary IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)`
          )
          .run().changes;
        const attentionItems = sql
          .prepare(`DELETE FROM attention_items WHERE status NOT IN ('pending', 'open') AND updated_at < ?`)
          .run(cutoff).changes;
        const triageRuns = sql.prepare(`DELETE FROM triage_runs WHERE created_at < ?`).run(cutoff).changes;
        const pendingActions = sql
          .prepare(`DELETE FROM pending_actions WHERE status != 'pending' AND created_at < ?`)
          .run(cutoff).changes;
        const linkRequests = sql
          .prepare(`DELETE FROM link_requests WHERE status != 'open' AND created_at < ?`)
          .run(cutoff).changes;
        const emails = pruneEmailCache(this.database, cutoff);
        sql.prepare(`DELETE FROM chatgpt_requests WHERE expires_at < ?`).run(cutoff);
        return { cutoff, messages, conversations, contexts, attentionItems, triageRuns, pendingActions, linkRequests, emails };
      })();
      // Files go only once their messages are gone for good
      const downloads = deleteWhatsAppDownloads(sql.name, downloadMetadata.map((d) => d.metadataJson));

      const total = Object.entries(result)
        .filter(([k]) => k !== "cutoff")
        .reduce((n, [, v]) => n + (v as number), downloads);
      if (total > 0) {
        this.logger.info(
          `[retention] older than ${this.config.RETENTION_DAYS} days (before ${cutoff.slice(0, 10)}): deleted ${result.messages} message(s), ${result.conversations} empty chat(s), cleared ${result.contexts} context(s), ${result.emails} cached email(s), ${downloads} downloaded WhatsApp file(s), plus ${result.attentionItems + result.triageRuns + result.pendingActions + result.linkRequests} old log rows`
        );
      } else {
        this.logger.debug(`[retention] nothing older than ${this.config.RETENTION_DAYS} days`);
      }
      return { ...result, downloads };
    } catch (err) {
      this.logger.error({ err }, "[retention] cleanup failed");
      return {
        cutoff,
        messages: 0,
        conversations: 0,
        contexts: 0,
        attentionItems: 0,
        triageRuns: 0,
        pendingActions: 0,
        linkRequests: 0,
        emails: 0,
        downloads: 0,
      };
    }
  }
}
