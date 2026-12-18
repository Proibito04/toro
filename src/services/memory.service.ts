import { and, asc, desc, eq, lte } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import {
  goals,
  memories,
  reminders,
  type GoalRow,
  type MemoryRow,
  type ReminderRow,
} from "../db/schema.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { ReminderService } from "./reminder.service.js";
import type { SenderContactService } from "./sender-contact.service.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";

export type MemoryCategory = "fact" | "preference" | "context" | "decision" | "person" | "project";
export type GoalStatus = "active" | "paused" | "completed" | "archived";
export type GoalPriority = "low" | "medium" | "high";

export interface MemoryItem extends Omit<MemoryRow, "tagsJson"> {
  tags: string[];
}

function toMemoryItem(row: MemoryRow): MemoryItem {
  const { tagsJson, ...rest } = row;
  return {
    ...rest,
    tags: safeJsonParse<string[]>(tagsJson, []),
  };
}

export class MemoryService {
  /** Edoardo's TODOs: the dedicated reminder service (one instance per database handle) */
  readonly reminders: ReminderService;

  constructor(private readonly database: ToroDatabase, senders?: SenderContactService) {
    this.reminders = new ReminderService(database, senders);
  }

  // ---- Memories ----

  saveMemory(input: {
    title: string;
    content: string;
    category?: MemoryCategory;
    tags?: string[];
    projectId?: string | null;
    sourceConversationId?: string | null;
    pinned?: boolean;
  }): MemoryItem {
    const ts = nowIso();
    const row: MemoryRow = {
      id: newId("mem"),
      category: input.category ?? "context",
      title: input.title,
      content: input.content,
      tagsJson: JSON.stringify(input.tags ?? []),
      projectId: input.projectId ?? null,
      sourceConversationId: input.sourceConversationId ?? null,
      pinned: input.pinned ?? false,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(memories).values(row).run();
    return toMemoryItem(row);
  }

  deleteMemory(id: string): boolean {
    const res = this.database.db.delete(memories).where(eq(memories.id, id)).run();
    return res.changes > 0;
  }

  listMemories(filter?: {
    category?: string;
    projectId?: string;
    pinnedOnly?: boolean;
    limit?: number;
  }): MemoryItem[] {
    const conditions = [];
    if (filter?.category) conditions.push(eq(memories.category, filter.category));
    if (filter?.projectId) conditions.push(eq(memories.projectId, filter.projectId));
    if (filter?.pinnedOnly) conditions.push(eq(memories.pinned, true));

    const query =
      conditions.length > 0
        ? this.database.db
            .select()
            .from(memories)
            .where(and(...conditions))
        : this.database.db.select().from(memories);

    return query
      .orderBy(desc(memories.pinned), desc(memories.updatedAt))
      .limit(filter?.limit ?? 50)
      .all()
      .map(toMemoryItem);
  }

  searchMemories(query: string, options?: { projectId?: string; limit?: number }): MemoryItem[] {
    const limit = options?.limit ?? 15;
    const ftsQuery = toSafeFtsQuery(query, "OR");
    if (!ftsQuery) return this.listMemories({ projectId: options?.projectId, limit });

    const clauses = ["memories_fts MATCH ?"];
    const params: unknown[] = [ftsQuery];
    if (options?.projectId) {
      clauses.push("m.project_id = ?");
      params.push(options.projectId);
    }
    params.push(limit);

    const rows = this.database.sqlite
      .prepare(
        `
        SELECT
          m.id,
          m.category,
          m.title,
          m.content,
          m.tags_json AS tagsJson,
          m.project_id AS projectId,
          m.source_conversation_id AS sourceConversationId,
          m.pinned,
          m.created_at AS createdAt,
          m.updated_at AS updatedAt
        FROM memories_fts
        JOIN memories m ON m.id = memories_fts.memory_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY m.pinned DESC, bm25(memories_fts)
        LIMIT ?
      `
      )
      .all(...params) as Array<Omit<MemoryRow, "pinned"> & { pinned: number }>;

    return rows.map((r) => toMemoryItem({ ...r, pinned: Boolean(r.pinned) }));
  }

  // ---- Goals ----

  createGoal(input: {
    title: string;
    description?: string;
    priority?: GoalPriority;
    targetDate?: string | null;
    projectId?: string | null;
  }): GoalRow {
    const ts = nowIso();
    const row: GoalRow = {
      id: newId("goal"),
      title: input.title,
      description: input.description ?? "",
      status: "active",
      priority: input.priority ?? "medium",
      targetDate: input.targetDate ?? null,
      progressNotes: "",
      projectId: input.projectId ?? null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(goals).values(row).run();
    return row;
  }

  updateGoal(
    id: string,
    patch: {
      title?: string;
      description?: string;
      status?: GoalStatus;
      priority?: GoalPriority;
      targetDate?: string | null;
      progressNotes?: string;
    }
  ): GoalRow | null {
    const existing = this.database.db.select().from(goals).where(eq(goals.id, id)).get();
    if (!existing) return null;

    this.database.db
      .update(goals)
      .set({
        title: patch.title ?? existing.title,
        description: patch.description ?? existing.description,
        status: patch.status ?? existing.status,
        priority: patch.priority ?? existing.priority,
        targetDate: patch.targetDate !== undefined ? patch.targetDate : existing.targetDate,
        progressNotes: patch.progressNotes ?? existing.progressNotes,
        updatedAt: nowIso(),
      })
      .where(eq(goals.id, id))
      .run();

    return this.database.db.select().from(goals).where(eq(goals.id, id)).get() ?? null;
  }

  listGoals(filter?: { status?: GoalStatus; projectId?: string; limit?: number }): GoalRow[] {
    const conditions = [];
    if (filter?.status) conditions.push(eq(goals.status, filter.status));
    if (filter?.projectId) conditions.push(eq(goals.projectId, filter.projectId));

    const query =
      conditions.length > 0
        ? this.database.db
            .select()
            .from(goals)
            .where(and(...conditions))
        : this.database.db.select().from(goals);

    return query.orderBy(desc(goals.updatedAt)).limit(filter?.limit ?? 50).all();
  }

  // ---- Second-Brain Context Digest ----

  buildContextDigest(query?: string, projectId?: string): string {
    const pinned = this.listMemories({ pinnedOnly: true, limit: 8 });
    const relevant = query ? this.searchMemories(query, { projectId, limit: 8 }) : [];
    const projectMems = projectId ? this.listMemories({ projectId, limit: 8 }) : [];
    const activeGoals = this.listGoals({ status: "active", projectId, limit: 10 });
    const pendingReminders = this.reminders.list({ status: "open", projectId, limit: 10 });

    const seenMemIds = new Set<string>();
    const combinedMemories: MemoryItem[] = [];
    for (const m of [...pinned, ...projectMems, ...relevant]) {
      if (!seenMemIds.has(m.id)) {
        seenMemIds.add(m.id);
        combinedMemories.push(m);
      }
    }

    const lines: string[] = [];

    if (combinedMemories.length > 0) {
      lines.push("## Relevant Memories & Context");
      for (const m of combinedMemories.slice(0, 12)) {
        const tagStr = m.tags.length > 0 ? ` [${m.tags.join(", ")}]` : "";
        lines.push(`- (${m.category}${m.pinned ? ", pinned" : ""}) ${m.title}${tagStr}: ${m.content}`);
      }
    }

    if (activeGoals.length > 0) {
      lines.push("\n## Active Goals");
      for (const g of activeGoals) {
        const due = g.targetDate ? ` (target: ${g.targetDate})` : "";
        lines.push(
          `- [${g.id}] (${g.priority}) ${g.title}${due}${g.description ? ` — ${g.description}` : ""}`
        );
      }
    }

    if (pendingReminders.length > 0) {
      lines.push("\n## Open Reminders (TODOs)");
      for (const r of pendingReminders) {
        const source = r.contactId && r.sourceLabel ? ` [${r.sourceLabel}]` : "";
        lines.push(`- [${r.id}] ${r.dueAt ?? "no date"} — ${r.title}${r.categories.map((c) => ` #${c}`).join("")}${source}${r.notes ? ` (${r.notes})` : ""}`);
      }
    }

    return lines.length > 0 ? lines.join("\n") : "(No saved memories, goals, or reminders yet.)";
  }
}
