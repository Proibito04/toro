import { closeSync, constants, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { newId, nowIso } from "../../utils/ids.js";
import { NavigationStop } from "../navigation/budget.js";
import { checkDirectory, readDocument } from "../private-files.js";

const MAX_BYTES = 10 * 1024 * 1024;

/**
 * armed: about to press. Nothing left the browser, because the page's own request is always intercepted.
 * requested: the portal may have been asked. staged: the whole file is here. The rest is final.
 */
type State = "armed" | "requested" | "staged" | "verified" | "rejected" | "no_effect" | "archived";

/** Remembers every press of a download control, so that a restart can tell what became of the last one. */
export class StagedDownloads {
  private readonly directory: string;

  constructor(private readonly sqlite: Database.Database, root: string) {
    this.directory = path.join(root, "staged");
  }

  /** Call it immediately before the press. */
  arm(runId: string): string {
    const id = newId("doc");
    const ts = nowIso();
    this.sqlite.prepare(`INSERT INTO automation_learning_downloads (id, run_id, state, created_at, updated_at) VALUES (?, ?, 'armed', ?, ?)`)
      .run(id, runId, ts, ts);
    return id;
  }

  settle(id: string, state: Exclude<State, "armed">): void {
    this.sqlite.prepare("UPDATE automation_learning_downloads SET state = ?, updated_at = ? WHERE id = ?").run(state, nowIso(), id);
    if (["rejected", "no_effect", "archived"].includes(state)) rmSync(this.file(id), { force: true });
  }

  stage(id: string, bytes: Buffer): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    checkDirectory(this.directory);
    const partial = `${this.file(id)}.part`;
    rmSync(partial, { force: true });
    const fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(partial, this.file(id));
    this.settle(id, "staged");
  }

  /**
   * What an earlier attempt of this run left behind: a document to check, or nothing. Throws when the portal may
   * have been asked and no document arrived, because pressing again is then not known to be safe.
   */
  open(runId: string): { id: string; bytes: Buffer } | null {
    const row = this.sqlite.prepare(`SELECT id, state FROM automation_learning_downloads
      WHERE run_id = ? AND state IN ('armed', 'requested', 'staged', 'verified')`).get(runId) as { id: string; state: State } | undefined;
    if (!row) return null;
    if (row.state === "armed") {
      this.settle(row.id, "no_effect");
      return null;
    }
    try {
      // The file appears under its name only when it is complete, also if Toro died before saving that
      checkDirectory(this.directory);
      return { id: row.id, bytes: readDocument(this.file(row.id), MAX_BYTES) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      rmSync(`${this.file(row.id)}.part`, { force: true });
      if (row.state === "requested") throw new NavigationStop("unverified");
      // It arrived once and is gone now
      this.settle(row.id, "no_effect");
      return null;
    }
  }

  /** Deletes the copies that the archive has, or that belong to finished runs. */
  sweep(): void {
    const done = this.sqlite.prepare(`SELECT d.id FROM automation_learning_downloads d WHERE d.state IN ('staged', 'verified') AND (
      EXISTS (SELECT 1 FROM automation_invoices i WHERE i.run_id = d.run_id AND i.archived_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM automation_runs r WHERE r.id = d.run_id
        AND r.status IN ('succeeded', 'cancelled', 'rejected', 'expired')))`).pluck().all() as string[];
    for (const id of done) this.settle(id, "archived");
  }

  /** Only generated IDs reach the file name. */
  private file(id: string): string {
    if (!/^doc_[a-f0-9]{12}$/.test(id)) throw new Error("Invalid document reference");
    return path.join(this.directory, `${id}.pdf`);
  }
}
