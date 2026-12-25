import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { NoteStatusFilter } from "../contracts/note.js";
import type { ToroDatabase } from "../db/client.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { notes, projects, type NoteRow } from "../db/schema.js";
import { InvalidInputError, NotFoundError } from "../utils/errors.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";
import { clip, errorMessage } from "../utils/text.js";
import { categoryKey, normalizeCategories, selectCategories } from "./categories.js";
import { normalizeJournalDate } from "./dav/icalendar.js";

/**
 * Edoardo's notes are VJOURNAL entries on the same calendar as events and tasks.
 * Tags correspond to CATEGORIES. The REST API, the MCP/brain tools and the sync all go through
 * this service; every change is announced to listeners (the sync pushes it to the phone).
 *
 * Notes are Edoardo's own writing. Facts Toro keeps about him are memories (memory.service.ts).
 */

type NoteStatus = "active" | "deleted";
/** me = Edoardo in a chat with Toro · app = his phone's notes app · toro = written by Toro */
export type NoteSource = "me" | "app" | "toro" | "telegram" | "whatsapp" | "email" | "api" | "mcp";

export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  /** null = uncategorized */
  notebookSlug: string | null;
  projectId: string | null;
  /** Journal date (YYYY-MM-DD or ISO date-time); null = a plain note */
  date: string | null;
  status: NoteStatus;
  source: NoteSource;
  sourceLabel: string | null;
  sourceConversationId: string | null;
  deletedAt: string | null;
  davHref: string | null;
  davEtag: string | null;
  davUid: string | null;
  davSyncedHash: string | null;
  createdAt: string;
  updatedAt: string;
}

interface NoteInput {
  title?: string;
  body?: string;
  tags?: string[];
  /** Legacy category alias */
  notebookSlug?: string | null;
  projectId?: string | null;
  date?: string | null;
  source?: NoteSource;
  sourceLabel?: string | null;
  sourceConversationId?: string | null;
}

interface NotePatch {
  title?: string;
  body?: string;
  tags?: string[];
  notebookSlug?: string | null;
  projectId?: string | null;
  /** null removes the date */
  date?: string | null;
}

interface NoteFilter {
  /** Default "active" */
  status?: NoteStatusFilter;
  /** undefined = every category, null = uncategorized */
  notebookSlug?: string | null;
  projectId?: string;
  tag?: string;
  /** Full-text search in title, body and tags (best matches first) */
  query?: string;
  /** true = only journal entries (with a date), false = only plain notes */
  dated?: boolean;
  limit?: number;
}

type NoteChangeKind = "created" | "updated" | "deleted" | "restored" | "external";

export interface NoteChange {
  kind: NoteChangeKind;
  noteId: string | null;
  /** local = made in this process by Edoardo/Toro; sync = applied from the phone by the CalDAV sync */
  origin: "local" | "sync";
}

/** Bad input (empty note, unreadable date, unknown project): a 400 over the API */
export class NoteInputError extends InvalidInputError {}

export class NoteNotFoundError extends NotFoundError {
  constructor(id: string) {
    super(`Note not found: ${id}`);
  }
}

const PROJECT_NOTEBOOK_PREFIX = "notes-project-";

/** Legacy alias of a project's note category. */
export function projectNotebookSlug(projectSlug: string): string {
  return `${PROJECT_NOTEBOOK_PREFIX}${projectSlug}`;
}

export function projectSlugOfNotebook(notebookSlug: string | null | undefined): string | null {
  return notebookSlug?.startsWith(PROJECT_NOTEBOOK_PREFIX)
    ? notebookSlug.slice(PROJECT_NOTEBOOK_PREFIX.length) || null
    : null;
}

/** What to call a note in a list: its title, else the start of its first line. */
export function noteDisplayTitle(note: Pick<Note, "title" | "body">): string {
  if (note.title.trim()) return note.title.trim();
  const firstLine = note.body.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!firstLine) return "(empty note)";
  return clip(firstLine, 80);
}

function normalizeDate(value: string | null | undefined): string | null {
  try {
    return normalizeJournalDate(value);
  } catch (err) {
    throw new NoteInputError(errorMessage(err));
  }
}

export function toNote(row: NoteRow): Note {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    tags: safeJsonParse<string[]>(row.tagsJson, []),
    notebookSlug: row.notebookSlug,
    projectId: row.projectId,
    date: row.noteDate,
    status: row.status === "deleted" ? "deleted" : "active",
    source: row.source as NoteSource,
    sourceLabel: row.sourceLabel,
    sourceConversationId: row.sourceConversationId,
    deletedAt: row.deletedAt,
    davHref: row.davHref,
    davEtag: row.davEtag,
    davUid: row.davUid,
    davSyncedHash: row.davSyncedHash,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class NoteService {
  private readonly listeners = new Set<(change: NoteChange) => void>();

  constructor(private readonly database: ToroDatabase) {}

  onChange(listener: (change: NoteChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Announce a change (also used by the sync after writing rows directly). */
  notify(change: NoteChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // a broken listener must not break a note write
      }
    }
  }

  private classification(input: NotePatch, current?: Note) {
    const { categories, slug, projectId } = selectCategories(this.database.sqlite, "note",
      { categories: input.tags, slug: input.notebookSlug, projectId: input.projectId },
      current && { categories: current.tags, slug: current.notebookSlug, projectId: current.projectId }
    );
    const tagsJson = JSON.stringify(categories);
    // Clearing the project of a saved note means no project, also when another tag names one. The app and the phone
    // sync send every tag with each edit, so tags that did not change do not link it again. A new note has nothing
    // to clear: its tags can still choose the project.
    const keysOf = (tags: string[]) => tags.map(categoryKey).sort();
    const unlinked = current?.projectId === null && input.projectId === undefined &&
      isDeepStrictEqual(keysOf(categories), keysOf(current.tags));
    if (unlinked || (current && input.projectId === null)) {
      return { tagsJson, notebookSlug: categories[0] ? categoryKey(categories[0]) : null, projectId: null };
    }
    return { tagsJson, notebookSlug: slug, projectId };
  }

  private row(id: string): NoteRow | null {
    return this.database.db.select().from(notes).where(eq(notes.id, id)).get() ?? null;
  }

  get(id: string): Note | null {
    const row = this.row(id);
    return row ? toNote(row) : null;
  }

  require(id: string): Note {
    const note = this.get(id);
    if (!note) throw new NoteNotFoundError(id);
    return note;
  }

  /** The project can be removed while a chat works on it. The note would then lose it without anyone noticing. */
  private requireProject(id: string): void {
    if (!this.database.db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).get()) {
      throw new NoteInputError("Unknown project. It may have been removed.");
    }
  }

  create(input: NoteInput, origin: NoteChange["origin"] = "local"): Note {
    const title = input.title?.trim() ?? "";
    const body = input.body?.replace(/\s+$/, "") ?? "";
    if (!title && !body.trim()) throw new NoteInputError("A note needs a title or a body");
    if (input.projectId != null) this.requireProject(input.projectId);
    const ts = nowIso();
    const row: NoteRow = {
      id: newId("note"),
      title,
      body,
      ...this.classification(input),
      noteDate: normalizeDate(input.date),
      status: "active",
      source: input.source ?? "me",
      sourceLabel: input.sourceLabel ?? null,
      sourceConversationId: input.sourceConversationId ?? null,
      deletedAt: null,
      davHref: null,
      davEtag: null,
      davUid: null,
      davSyncedHash: null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(notes).values(row).run();
    this.notify({ kind: "created", noteId: row.id, origin });
    return toNote(row);
  }

  list(filter: NoteFilter = {}): Note[] {
    // An unknown project is an error (D2), not a project without notes
    if (filter.projectId !== undefined) this.requireProject(filter.projectId);
    const conditions: SQL[] = [];
    const status = filter.status ?? "active";
    if (status !== "all") conditions.push(eq(notes.status, status));
    if (filter.notebookSlug === null) conditions.push(sql`json_array_length(${notes.tagsJson}) = 0`);
    else if (filter.notebookSlug) {
      const key = categoryKey(projectSlugOfNotebook(filter.notebookSlug) ?? filter.notebookSlug);
      conditions.push(sql`EXISTS (SELECT 1 FROM json_each(${notes.tagsJson}) WHERE category_key(value) = ${key})`);
    }
    if (filter.projectId !== undefined) conditions.push(eq(notes.projectId, filter.projectId));
    if (filter.dated === true) conditions.push(sql`${notes.noteDate} IS NOT NULL`);
    if (filter.dated === false) conditions.push(sql`${notes.noteDate} IS NULL`);
    const tag = normalizeCategories(filter.tag ? [filter.tag] : [])[0];
    if (tag) {
      conditions.push(sql`EXISTS (SELECT 1 FROM json_each(${notes.tagsJson}) WHERE category_key(value) = ${categoryKey(tag)})`);
    }
    const limit = filter.limit ?? 100;

    const query = filter.query?.trim();
    if (query) {
      const fts = toSafeFtsQuery(query, "OR");
      if (fts) {
        // Filter before limiting, so a busy notebook cannot hide matches in another.
        return this.database.db.select(getTableColumns(notes)).from(notes)
          .innerJoin(sql`notes_fts`, sql`notes_fts.note_id = ${notes.id}`)
          .where(and(...conditions, sql`notes_fts MATCH ${fts}`))
          .orderBy(sql`notes_fts.rank`).limit(limit).all().map(toNote);
      }
      const like = `%${query.toLowerCase()}%`;
      conditions.push(sql`(lower(${notes.title}) LIKE ${like} OR lower(${notes.body}) LIKE ${like})`);
    }

    const where = this.database.db.select().from(notes).where(and(...conditions));
    // rowid: notes written in the same millisecond keep the order they were written in
    return where.orderBy(desc(notes.updatedAt), sql`rowid DESC`).limit(limit).all().map(toNote);
  }

  update(id: string, patch: NotePatch, origin: NoteChange["origin"] = "local"): Note {
    const existing = this.require(id);
    if (patch.projectId != null) this.requireProject(patch.projectId);
    const set: Partial<NoteRow> = { updatedAt: nowIso() };
    if (patch.title !== undefined) set.title = patch.title.trim();
    if (patch.body !== undefined) set.body = patch.body.replace(/\s+$/, "");
    if ((set.title ?? existing.title) === "" && !(set.body ?? existing.body).trim()) {
      throw new NoteInputError("A note needs a title or a body");
    }
    if (patch.date !== undefined) set.noteDate = normalizeDate(patch.date);
    if (patch.tags !== undefined || patch.notebookSlug !== undefined || patch.projectId !== undefined) {
      Object.assign(set, this.classification(patch, existing));
    }
    this.database.db.update(notes).set(set).where(eq(notes.id, id)).run();
    this.notify({ kind: "updated", noteId: id, origin });
    return this.require(id);
  }

  /** Adds text at the end of a note, on a new line (e.g. one more item of a shopping list). */
  append(id: string, text: string, origin: NoteChange["origin"] = "local"): Note {
    const addition = text.replace(/\s+$/, "");
    if (!addition.trim()) throw new NoteInputError("Nothing to append");
    const existing = this.require(id);
    const body = existing.body ? `${existing.body}\n${addition}` : addition;
    return this.update(id, { body }, origin);
  }

  /** Deletes a note (kept as deleted, so restore() can undo it; the phone copy is removed). */
  delete(id: string, origin: NoteChange["origin"] = "local"): Note {
    const existing = this.require(id);
    if (existing.status === "deleted") return existing;
    const ts = nowIso();
    this.database.db.update(notes).set({ status: "deleted", deletedAt: ts, updatedAt: ts }).where(eq(notes.id, id)).run();
    this.notify({ kind: "deleted", noteId: id, origin });
    return this.require(id);
  }

  restore(id: string, origin: NoteChange["origin"] = "local"): Note {
    const existing = this.require(id);
    if (existing.status === "active") return existing;
    this.database.db.update(notes).set({ status: "active", deletedAt: null, updatedAt: nowIso() }).where(eq(notes.id, id)).run();
    this.notify({ kind: "restored", noteId: id, origin });
    return this.require(id);
  }

  /** Legacy clients see a count for each category, including secondary ones. */
  notebooksInUse(): Array<{ notebookSlug: string | null; count: number }> {
    return this.database.sqlite.prepare(`
      SELECT CASE WHEN j.value IS NOT NULL THEN category_key(j.value) END AS notebookSlug, count(*) AS count
      FROM notes n LEFT JOIN json_each(n.tags_json) j
      WHERE n.status = 'active'
      GROUP BY notebookSlug ORDER BY notebookSlug
    `).all() as Array<{ notebookSlug: string | null; count: number }>;
  }

  /** Latest change time of any note: lets another process (stdio MCP) be noticed by the sync. */
  lastUpdatedAt(): string | null {
    const row = this.database.db.select({ at: sql<string | null>`max(${notes.updatedAt})` }).from(notes).get();
    return row?.at ?? null;
  }
}
