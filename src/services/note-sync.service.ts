import { createHash } from "node:crypto";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { notes } from "../db/schema.js";
import type { Logger } from "../utils/logger.js";
import { assertCalendarLinks, type CalendarService } from "./calendar.service.js";
import { DavError, hrefKey, indexResources, parsedOnce, type DavCollection, type DavObject } from "./dav/dav-client.js";
import { buildJournal, objectFileName, parseJournal, type JournalData } from "./dav/icalendar.js";
import type { DavStorageWatcher } from "./dav/storage-watcher.js";
import { toNote, type Note, type NoteService } from "./note.service.js";

/** Two-way VJOURNAL sync. Notes and tasks share one calendar and use CATEGORIES. */
interface SyncedFields {
  title: string;
  body: string;
  tags: string[];
  date: string;
}

export interface NoteSyncReport {
  skipped: boolean;
  /** Notes updated from the phone */
  pulled: number;
  /** Notes added on the phone */
  imported: number;
  /** Notes deleted here because they were deleted on the phone */
  deletedLocal: number;
  /** Phone copies updated from Toro */
  pushed: number;
  /** Phone copies created */
  created: number;
  /** Phone copies removed because the note was deleted in Toro */
  deletedRemote: number;
  errors: string[];
}

interface RemoteJournal extends DavObject {
  notebook: DavCollection;
  readonly journal: JournalData | null;
}

function isoSeconds(value: string | null): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  d.setUTCMilliseconds(0);
  return d.toISOString();
}

function fieldsOfNote(n: Note): SyncedFields {
  return { title: n.title, body: n.body, tags: n.tags, date: isoSeconds(n.date) };
}

export function hashNoteFields(n: Note): string {
  return createHash("sha1").update(JSON.stringify(fieldsOfNote(n))).digest("hex");
}

function emptyReport(skipped = false): NoteSyncReport {
  return { skipped, pulled: 0, imported: 0, deletedLocal: 0, pushed: 0, created: 0, deletedRemote: 0, errors: [] };
}

function changedCount(r: NoteSyncReport): number {
  return r.pulled + r.imported + r.deletedLocal + r.pushed + r.created + r.deletedRemote;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface NoteSyncOptions {
  intervalMs: number;
  /** Watches Radicale's storage folder for instant phone changes (optional) */
  watcher?: DavStorageWatcher;
}

export class NoteSyncService {
  private timer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private unwatch: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private running: Promise<NoteSyncReport> | null = null;
  private again = false;
  private dirty = true;
  private lastError: string | null = null;
  private lastCtag: string | null = null;
  private lastLocalStamp: string | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly noteService: NoteService,
    private readonly calendarService: CalendarService,
    private readonly logger: Logger,
    private readonly options: NoteSyncOptions
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    // Local edits (tools, API) go to the phone right away
    this.unsubscribe = this.noteService.onChange((change) => {
      if (change.origin === "local") this.requestSync();
    });
    this.timer = setInterval(() => void this.syncNow().catch(() => undefined), this.options.intervalMs);
    this.timer.unref?.();
    this.unwatch = this.options.watcher?.onChange(() => this.requestSync()) ?? null;
    void this.syncNow({ force: true }).catch(() => undefined);
    this.logger.info(
      { intervalMs: this.options.intervalMs, watch: this.options.watcher?.dir ?? null },
      "[notes] Note <-> phone notebook sync started"
    );
  }

  stop(): void {
    this.stopped = true;
    this.again = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.unwatch?.();
    this.unwatch = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Sync soon (something changed); coalesces with a running sync. */
  requestSync(): void {
    if (this.stopped) return;
    this.dirty = true;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.stopped) void this.syncNow().catch(() => undefined);
    }, 300);
    this.debounceTimer.unref?.();
  }

  async syncNow(options: { force?: boolean } = {}): Promise<NoteSyncReport> {
    if (options.force) this.dirty = true;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.runSync()
      .then((report) => {
        if (this.lastError) this.logger.info("[notes] Phone sync working again");
        this.lastError = null;
        if (changedCount(report) > 0 || report.errors.length > 0) {
          this.logger.info({ report }, "[notes] Note sync done");
        }
        return report;
      })
      .catch((err: unknown) => {
        const message = errorText(err);
        // Log a failing server once, not every check
        if (message !== this.lastError) this.logger.warn({ err: message }, "[notes] Note sync failed");
        this.lastError = message;
        this.dirty = true;
        throw err;
      })
      .finally(() => {
        this.running = null;
        if (this.again && !this.stopped) {
          this.again = false;
          this.requestSync();
        }
      });
    return this.running;
  }

  // ------------------------------------------------------------- helpers

  private setLink(id: string, link: { davHref?: string | null; davEtag?: string | null; davUid?: string | null; davSyncedHash?: string | null }): void {
    this.database.db.update(notes).set(link).where(eq(notes.id, id)).run();
  }

  private clearLink(id: string): void {
    this.setLink(id, { davHref: null, davEtag: null, davUid: null, davSyncedHash: null });
  }

  private linkedNotes(): Note[] {
    return this.database.db.select().from(notes).where(isNotNull(notes.davHref)).all().map(toNote);
  }

  private changesOf(n: Note) {
    return { title: n.title, body: n.body, categories: n.tags, date: n.date, toroNoteId: n.id };
  }

  // ------------------------------------------------------------- sync

  private async runSync(): Promise<NoteSyncReport> {
    const calendar = await this.calendarService.primaryCalendar(true);
    const localStamp = this.noteService.lastUpdatedAt();
    if (!this.dirty && calendar.ctag && calendar.ctag === this.lastCtag && localStamp === this.lastLocalStamp) return emptyReport(true);
    const externalLocalChange = this.lastLocalStamp !== null && localStamp !== this.lastLocalStamp && !this.dirty;
    this.dirty = false;

    const report = emptyReport();
    const remote: RemoteJournal[] = (await this.calendarService.listJournalObjects(calendar)).map((obj) => {
      const journal = parsedOnce(() => parseJournal(obj.data));
      return { ...obj, notebook: calendar, get journal() { return journal(); } };
    });
    const findRemote = indexResources(remote);

    // ---- 1. Pull what changed on the phone
    const linked = this.linkedNotes();
    assertCalendarLinks(calendar, linked.map((n) => n.davHref));
    const linkedKeys = new Set(linked.map(row => hrefKey(row.davHref!)));
    const claimed = new Set<string>();
    for (const n of linked) {
      try {
        let obj = findRemote(n.davHref!);
        if (!obj) {
          // The phone may rename the resource while preserving its UID
          obj = remote.find(
            (o) =>
              !claimed.has(o.href) &&
              !linkedKeys.has(hrefKey(o.href)) &&
              o.journal &&
              (o.journal.toroNoteId === n.id || (n.davUid !== null && o.journal.uid === n.davUid))
          );
          if (obj) {
            claimed.add(obj.href);
            this.setLink(n.id, { davHref: obj.href, davEtag: null, davUid: obj.journal!.uid || n.davUid });
            this.pullOne(this.noteService.require(n.id), obj, report, true);
          } else {
            if (n.status === "active") {
              this.noteService.delete(n.id, "sync");
              report.deletedLocal++;
            }
            this.clearLink(n.id);
          }
          continue;
        }
        this.pullOne(n, obj, report, false);
      } catch (err) {
        report.errors.push(`pull ${n.id}: ${errorText(err)}`);
      }
    }

    // ---- 2. Notes added on the phone become notes
    linkedKeys.clear();
    for (const row of this.linkedNotes()) linkedKeys.add(hrefKey(row.davHref!));
    for (const obj of remote) {
      if (claimed.has(obj.href) || linkedKeys.has(hrefKey(obj.href))) continue;
      try {
        this.importOne(obj, report);
      } catch (err) {
        report.errors.push(`import ${obj.href}: ${errorText(err)}`);
      }
    }

    // Snapshot after synchronous pull/import so external edits arriving during async pushes are not missed
    const syncedLocalStamp = this.noteService.lastUpdatedAt();

    // ---- 3. Push what changed in Toro
    for (const n of this.linkedNotes()) {
      try {
        const obj = findRemote(n.davHref!);
        if (!obj) continue; // vanished meanwhile: next sync
        if (n.status === "deleted") await this.deleteRemote(n, report);
        else await this.pushOne(n, obj, report);
      } catch (err) {
        report.errors.push(`push ${n.id}: ${errorText(err)}`);
      }
    }
    const unlinkedActive = this.database.db
      .select()
      .from(notes)
      .where(and(isNull(notes.davHref), eq(notes.status, "active")))
      .all()
      .map(toNote);
    for (const n of unlinkedActive) {
      try {
        await this.createRemote(n, calendar, report);
      } catch (err) {
        report.errors.push(`create ${n.id}: ${errorText(err)}`);
      }
    }

    this.lastCtag = report.errors.length ? null : calendar.ctag;
    this.lastLocalStamp = syncedLocalStamp;
    if (externalLocalChange || report.pulled + report.imported + report.deletedLocal > 0) {
      // Rows changed outside this process's events (phone, stdio MCP)
      this.noteService.notify({ kind: "external", noteId: null, origin: "sync" });
    }
    return report;
  }

  private pullOne(n: Note, obj: RemoteJournal, report: NoteSyncReport, movedOnPhone: boolean): void {
    if (!movedOnPhone && obj.etag && obj.etag === n.davEtag) return;
    const journal = obj.journal;
    if (!journal) return;
    if (journal.invalidDate) throw new Error("Unreadable journal date");

    // Deleted in Toro: the push step removes it from the phone, whatever changed there
    if (n.status === "deleted") {
      this.setLink(n.id, { davEtag: obj.etag });
      return;
    }

    const localChanged = Boolean(n.davSyncedHash) && hashNoteFields(n) !== n.davSyncedHash;
    if (localChanged) {
      const remoteTime = journal.lastModified ? Date.parse(journal.lastModified) : 0;
      if (Date.parse(n.updatedAt) > remoteTime) {
        // Toro's edit is newer: keep it (the push step overwrites the phone copy), but follow a move
        this.setLink(n.id, { davEtag: obj.etag });
        return;
      }
    }

    if (journal.status === "cancelled") {
      this.noteService.delete(n.id, "sync");
      this.clearLink(n.id);
      report.deletedLocal++;
      return;
    }

    if (!journal.title.trim() && !journal.body.trim()) {
      // Emptied on the phone: a note with nothing in it is a deleted note
      this.noteService.delete(n.id, "sync");
      this.clearLink(n.id);
      report.deletedLocal++;
      return;
    }

    report.pulled++;
    this.noteService.update(
      n.id,
      { title: journal.title, body: journal.body, tags: journal.categories, date: journal.date },
      "sync"
    );
    // The note now matches the phone: nothing to push back
    this.setLink(n.id, {
      davEtag: obj.etag,
      davUid: journal.uid || n.davUid,
      davSyncedHash: hashNoteFields(this.noteService.require(n.id)),
    });
  }

  private importOne(obj: RemoteJournal, report: NoteSyncReport): void {
    const journal = obj.journal;
    if (!journal || journal.status === "cancelled") return;

    // It still names its note (e.g. the link was lost): link them again
    if (journal.toroNoteId) {
      const known = this.noteService.get(journal.toroNoteId);
      if (known && !known.davHref) {
        this.setLink(known.id, { davHref: obj.href, davEtag: null, davUid: journal.uid || null, davSyncedHash: hashNoteFields(known) });
        this.pullOne(this.noteService.require(known.id), obj, report, true);
        return;
      }
    }

    if (!journal.title.trim() && !journal.body.trim()) return;
    const note = this.noteService.create(
      {
        title: journal.title,
        body: journal.body,
        tags: journal.categories,
        date: journal.date,
        source: "app",
        sourceLabel: `Phone · ${obj.notebook.displayName}`,
      },
      "sync"
    );
    this.setLink(note.id, {
      davHref: obj.href,
      davEtag: obj.etag,
      davUid: journal.uid || null,
      davSyncedHash: hashNoteFields(this.noteService.require(note.id)),
    });
    report.imported++;
  }

  private async pushOne(n: Note, obj: RemoteJournal, report: NoteSyncReport): Promise<void> {
    const localHash = hashNoteFields(n);
    if (localHash === n.davSyncedHash || obj.journal?.invalidDate) return;
    const data = buildJournal(obj.data, obj.journal?.uid || n.davUid || n.id, this.changesOf(n));
    try {
      const etag = await this.calendarService.client.putObject(n.davHref!, data, "text/calendar", {
        ifMatch: n.davEtag ?? obj.etag ?? "*",
      });
      this.setLink(n.id, { davEtag: etag, davSyncedHash: localHash });
      report.pushed++;
    } catch (err) {
      if (err instanceof DavError && err.status === 412) {
        this.dirty = true;
        return; // edited on the phone meanwhile: next sync
      }
      if (err instanceof DavError && err.status === 404) {
        this.clearLink(n.id);
        return;
      }
      throw err;
    }
  }

  private async deleteRemote(n: Note, report: NoteSyncReport): Promise<void> {
    try {
      await this.calendarService.client.deleteObject(n.davHref!, n.davEtag ?? undefined);
    } catch (err) {
      if (err instanceof DavError && err.status === 412) {
        this.dirty = true;
        return; // changed again on the phone: next sync
      }
      throw err;
    }
    this.clearLink(n.id);
    report.deletedRemote++;
  }

  private async createRemote(n: Note, notebook: DavCollection, report: NoteSyncReport): Promise<void> {
    const href = `${notebook.href.replace(/\/*$/, "/")}${objectFileName(n.id, "ics")}`;
    const data = buildJournal(null, n.id, this.changesOf(n));
    try {
      const etag = await this.calendarService.client.putObject(href, data, "text/calendar");
      this.setLink(n.id, { davHref: href, davEtag: etag, davUid: n.id, davSyncedHash: hashNoteFields(n) });
      report.created++;
    } catch (err) {
      // Already there (e.g. a restored database): link it, the next sync reconciles
      if (err instanceof DavError && err.status === 412) {
        const obj = await this.calendarService.client.getObject(href);
        if (!obj || parseJournal(obj.data)?.uid !== n.id) throw new Error(`Another calendar item occupies ${href}`);
        this.setLink(n.id, { davHref: href, davEtag: null, davUid: n.id, davSyncedHash: hashNoteFields(n) });
        this.dirty = true;
        return;
      }
      throw err;
    }
  }
}
