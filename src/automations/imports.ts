import { checkDirectory, readDocument } from "./private-files.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { addAbortSignal, type Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { eq, like } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { appSettings } from "../db/schema.js";
import { newId } from "../utils/ids.js";
import type { Automation, Execution, Run, RunStatus, RunStore } from "./contracts.js";

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const INPUT_TIMEOUT_MS = 2 * 60_000;
/** Far longer than an import needs between writing its file and committing it. */
const ABANDONED_MS = 10 * 60_000;

const BILL_HANDLER = "bill";
/** The app_settings key of a run's staged document: a reference, never its contents. */
const PREFIX = "automation-import:";
const FILE = /^imp_[0-9a-f]{12}\.pdf$/;
const CHECKOUT = fileURLToPath(new URL("../..", import.meta.url));

/** The store never executes a run again once it is in one of these states. */
const FINISHED: readonly RunStatus[] = ["succeeded", "cancelled", "rejected", "expired", "uncertain"];

interface Staged { id: string; sha256: string }

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Reads a whole stream, or fails as soon as it is too large or takes too long. */
export async function readBounded(input: Readable, limit = MAX_IMPORT_BYTES, timeoutMs = INPUT_TIMEOUT_MS): Promise<Buffer> {
  const signal = AbortSignal.timeout(timeoutMs);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of addAbortSignal(signal, input)) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) throw new Error(`The document is larger than ${limit} bytes`);
      chunks.push(bytes);
    }
  } catch (error) {
    if (signal.aborted) throw new Error("The document did not arrive in time", { cause: error });
    throw error;
  }
  return Buffer.concat(chunks, size);
}

/**
 * PDFs the owner hands to a bill automation on this machine, for when neither the email nor the
 * portal delivers one. A file counts only once Toro's database refers to it. That reference commits
 * together with the run, so a crash leaves either a complete import or a file for sweep() to remove.
 * Whether the PDF is the right bill is for the handler to decide.
 */
export class LocalImports {
  private readonly directory: string;

  /** `root` is TORO_AUTOMATION_DIR. Imports have their own folder in it. */
  constructor(private readonly database: ToroDatabase, private readonly store: RunStore, root: string) {
    if (!path.isAbsolute(root)) throw new Error("The automation folder must be an absolute path");
    this.directory = path.join(root, "imports");
    const inside = path.relative(fs.realpathSync(CHECKOUT), realLocation(this.directory));
    if (inside !== ".." && !inside.startsWith(`..${path.sep}`)) {
      throw new Error("The automation folder must be outside Toro's checkout");
    }
  }

  /**
   * Keeps the document and queues the run that reads it: a new one, or `waitingRunId` in place of
   * its login. `revision` is the configuration the owner reviewed.
   */
  stage(automationId: string, revision: number, bytes: Buffer, waitingRunId?: string): Run {
    if (bytes.length > MAX_IMPORT_BYTES) throw new Error(`The document is larger than ${MAX_IMPORT_BYTES} bytes`);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("The document is not a PDF");

    this.prepareDirectory();
    const staged: Staged = { id: newId("imp"), sha256: sha256(bytes) };
    const file = this.file(staged.id);
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.syncDirectory();
      return this.database.sqlite.transaction(() => {
        // sweep() removes files under this same lock, so what exists here survives until the commit.
        fs.accessSync(file);
        this.checkAutomation(this.store.get(automationId), revision);
        const run = waitingRunId === undefined
          ? this.store.admit(automationId, revision, `import:${staged.id}`)
          : this.resume(automationId, revision, waitingRunId);
        this.database.setSetting(PREFIX + run.id, JSON.stringify(staged));
        return run;
      }).immediate();
    } catch (error) {
      fs.rmSync(file, { force: true });
      throw error;
    }
  }

  /**
   * The document staged for this run, or null if the owner gave none. Throws when it is missing or
   * altered: a run with an explicit document must not continue with one from another source.
   */
  read(ctx: Execution): Buffer | null {
    const value = this.database.getSetting(PREFIX + ctx.run.id);
    if (value === null) return null;
    const staged = JSON.parse(value) as Staged;
    checkDirectory(this.directory);
    const bytes = readDocument(this.file(staged.id), MAX_IMPORT_BYTES);
    if (sha256(bytes) !== staged.sha256) throw new Error("The imported document has changed");
    return bytes;
  }

  /** Deletes documents whose run is over, and files an interrupted import left behind. */
  sweep(): void {
    this.database.sqlite.transaction(() => {
      const kept = new Set<string>();
      const released = new Set<string>();
      for (const { key, value } of this.database.db.select().from(appSettings).where(like(appSettings.key, `${PREFIX}%`)).all()) {
        const name = path.basename(this.file((JSON.parse(value) as Staged).id));
        if (this.needed(this.store.run(key.slice(PREFIX.length)))) {
          kept.add(name);
        } else {
          released.add(name);
          this.database.db.delete(appSettings).where(eq(appSettings.key, key)).run();
        }
      }
      for (const name of this.files()) {
        if (kept.has(name)) continue;
        const file = path.join(this.directory, name);
        // An unknown file may belong to an import that is about to commit.
        if (released.has(name) || Math.abs(Date.now() - fs.lstatSync(file).mtimeMs) > ABANDONED_MS) {
          fs.rmSync(file, { force: true });
        }
      }
    }).immediate();
  }

  private checkAutomation(config: Automation, revision: number): void {
    if (config.revision !== revision) {
      throw new Error(`The automation is at revision ${config.revision}, not ${revision}. Review it again`);
    }
    if (config.handler !== BILL_HANDLER) throw new Error("Only bill automations accept a document");
    if (config.mode !== "live") throw new Error("An automation in preview mode does not read documents");
    if (config.retired || !config.enabled) throw new Error("The automation is not enabled");
  }

  /** Same run, so its history and checkpoint stay. Loses cleanly against a login that finishes first. */
  private resume(automationId: string, revision: number, runId: string): Run {
    const run = this.store.run(runId);
    if (run.automationId !== automationId || run.revision !== revision || run.preview) {
      throw new Error("The run does not belong to this automation and revision");
    }
    if (!this.store.resolve(runId, "waiting_for_login", "queued", "import_staged")) {
      throw new Error("The run is not waiting for a login");
    }
    return this.store.run(runId);
  }

  /** Failed runs and reviews can be retried, unless their configuration has changed. */
  private needed(run: Run): boolean {
    if (FINISHED.includes(run.status)) return false;
    if (run.status !== "failed" && run.status !== "review") return true;
    const config = this.store.get(run.automationId);
    return !config.retired && config.revision === run.revision;
  }

  private file(id: string): string {
    if (!FILE.test(`${id}.pdf`)) throw new Error("Invalid document reference");
    return path.join(this.directory, `${id}.pdf`);
  }

  private files(): string[] {
    try {
      checkDirectory(this.directory);
      return fs.readdirSync(this.directory).filter((name) => FILE.test(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private prepareDirectory(): void {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    checkDirectory(this.directory);
  }

  /** A new file survives a power cut only once its folder is synced. */
  private syncDirectory(): void {
    const fd = fs.openSync(this.directory, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

/** Where a path leads after symbolic links, even if its last folders do not exist yet. */
function realLocation(location: string): string {
  try {
    return fs.realpathSync(location);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(realLocation(path.dirname(location)), path.basename(location));
  }
}
