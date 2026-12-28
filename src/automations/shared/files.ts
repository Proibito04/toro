import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { newId, nowIso } from "../../utils/ids.js";
import { NavigationStop } from "../navigation/budget.js";

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

const OPAQUE_DOC_ID = /^doc_[a-f0-9]{12}$/;

/** SHA-256 hex digest of raw bytes. */
export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Refuse symlinks and shared or foreign directories before accessing private files. */
export function checkDirectory(directory: string): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Only the user running Toro may have access to ${directory}`);
  }
}

/** Creates an owner-only (0o700) directory if absent and verifies it is private and not a symlink. */
export function ensurePrivateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDirectory(directory);
}

/** Reads a private regular file without following symlinks, verifying ownership, permissions, and size limit. */
export function readDocument(file: string, limit = MAX_DOCUMENT_BYTES): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > limit
    ) {
      throw new Error("Unsafe document");
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Builds a file path strictly from a validated opaque identifier (never untrusted text). */
export function opaqueFilePath(directory: string, id: string, pattern: RegExp, extension = ""): string {
  if (!pattern.test(id) || id.includes("/") || id.includes("\\") || id.includes("..")) {
    throw new Error("Invalid document reference");
  }
  if (extension && !/^\.[a-z0-9]{1,10}$/i.test(extension)) {
    throw new Error("Invalid document extension");
  }
  return path.join(directory, `${id}${extension}`);
}

/**
 * Atomically writes a private file (0o600) via a `.part` temp file (`wx`), syncing file bytes,
 * renaming over target, and syncing the parent directory for crash durability. Returns SHA-256.
 */
export function writeAtomicPrivateFile(directory: string, targetPath: string, bytes: Buffer): string {
  ensurePrivateDirectory(directory);
  const partial = `${targetPath}.part`;
  fs.rmSync(partial, { force: true });
  const fd = fs.openSync(partial, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(partial, targetPath);
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
  const dir = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
  return sha256(bytes);
}

/**
 * armed: about to request download; nothing has left the browser yet.
 * requested: the remote site may have been asked.
 * staged: complete file durably written on disk.
 * verified / rejected / no_effect / archived: terminal states.
 */
export type StagedDownloadState =
  | "armed"
  | "requested"
  | "staged"
  | "verified"
  | "rejected"
  | "no_effect"
  | "archived";

export interface StagedDownloadsOptions {
  /** Subdirectory under `root` (defaults to "staged"). */
  subdir?: string;
  /** Maximum file size in bytes (defaults to 10 MiB). */
  maxBytes?: number;
  /** File extension for opaque staged files (defaults to ".bin"). */
  extension?: string;
  /** Optional check to test whether a run's staged file has already been archived elsewhere. */
  isArchived?: (runId: string) => boolean;
}

/** Tracks staged downloads across restarts using atomic writes and the learning download ledger. */
export class StagedDownloads {
  private readonly directory: string;
  private readonly maxBytes: number;
  private readonly extension: string;
  private readonly isArchived?: (runId: string) => boolean;

  constructor(
    private readonly sqlite: Database.Database,
    root: string,
    options: StagedDownloadsOptions = {},
  ) {
    this.directory = path.join(root, options.subdir ?? "staged");
    this.maxBytes = options.maxBytes ?? MAX_DOCUMENT_BYTES;
    this.extension = options.extension ?? ".bin";
    this.isArchived = options.isArchived;
  }

  /** Call immediately before triggering a remote download action. */
  arm(runId: string): string {
    const id = newId("doc");
    const ts = nowIso();
    this.sqlite
      .prepare(
        `INSERT INTO automation_learning_downloads (id, run_id, state, created_at, updated_at)
         VALUES (?, ?, 'armed', ?, ?)`,
      )
      .run(id, runId, ts, ts);
    return id;
  }

  settle(id: string, state: Exclude<StagedDownloadState, "armed">): void {
    this.sqlite
      .prepare("UPDATE automation_learning_downloads SET state = ?, updated_at = ? WHERE id = ?")
      .run(state, nowIso(), id);
    if (["rejected", "no_effect", "archived"].includes(state)) {
      const target = this.file(id);
      fs.rmSync(target, { force: true });
      fs.rmSync(`${target}.part`, { force: true });
    }
  }

  stage(id: string, bytes: Buffer): string {
    if (bytes.length > this.maxBytes) {
      throw new Error(`The document is larger than ${this.maxBytes} bytes`);
    }
    const digest = writeAtomicPrivateFile(this.directory, this.file(id), bytes);
    this.settle(id, "staged");
    return digest;
  }

  /**
   * Returns a staged file left behind by an earlier attempt of `runId`, or null when none exists.
   * Throws `NavigationStop("unverified")` if a request may have reached the remote site without a saved file.
   */
  open(runId: string): { id: string; bytes: Buffer; sha256: string } | null {
    const row = this.sqlite
      .prepare(
        `SELECT id, state FROM automation_learning_downloads
         WHERE run_id = ? AND state IN ('armed', 'requested', 'staged', 'verified')`,
      )
      .get(runId) as { id: string; state: StagedDownloadState } | undefined;
    if (!row) return null;
    if (row.state === "armed") {
      this.settle(row.id, "no_effect");
      return null;
    }
    const target = this.file(row.id);
    try {
      checkDirectory(this.directory);
      const bytes = readDocument(target, this.maxBytes);
      return { id: row.id, bytes, sha256: sha256(bytes) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.rmSync(`${target}.part`, { force: true });
      if (row.state === "requested") throw new NavigationStop("unverified");
      this.settle(row.id, "no_effect");
      return null;
    }
  }

  /** Removes staged copies whose run has finished or whose file is already archived. */
  sweep(): void {
    const rows = this.sqlite
      .prepare(
        `SELECT d.id, d.run_id AS runId,
                EXISTS (
                  SELECT 1 FROM automation_runs r
                  WHERE r.id = d.run_id AND r.status IN ('succeeded', 'cancelled', 'rejected', 'expired')
                ) AS finished
         FROM automation_learning_downloads d
         WHERE d.state IN ('staged', 'verified')`,
      )
      .all() as Array<{ id: string; runId: string; finished: number }>;

    for (const { id, runId, finished } of rows) {
      if (finished === 1 || this.isArchived?.(runId)) {
        this.settle(id, "archived");
      }
    }
  }

  private file(id: string): string {
    return opaqueFilePath(this.directory, id, OPAQUE_DOC_ID, this.extension);
  }
}
