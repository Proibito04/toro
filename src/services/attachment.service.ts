import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function attachmentDirectory(dbPath: string): string {
  return dbPath === ":memory:"
    ? path.join(os.tmpdir(), "toro-attachments")
    : path.resolve(path.dirname(dbPath), "attachments");
}

export type AttachmentKind = "image" | "file";

export interface StoredAttachment {
  path: string;
  fileName: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  savedAt: string;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
};

/** Images Codex can look at directly (`codex exec --image`); everything else is handed over by path. */
export function isImageAttachment(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function splitAttachmentPaths(paths: string[]): { images: string[]; files: string[] } {
  const images: string[] = [];
  const files: string[] = [];
  for (const p of paths) {
    (isImageAttachment(p) ? images : files).push(p);
  }
  return { images, files };
}

/**
 * Resolves and checks attachment paths before handing them to Codex.
 * Commas are rejected because `codex exec --image` splits its value on commas.
 */
export function validateAttachmentPaths(paths: string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const out: string[] = [];
  for (const raw of paths) {
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Attachment not found: ${raw}`);
    }
    if (resolved.includes(",")) {
      throw new Error(`Attachment path must not contain commas: ${raw}`);
    }
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

/** Prompt suffix telling a Codex worker which files it was given. */
export function describeAttachmentsForPrompt(paths: string[]): string {
  if (paths.length === 0) return "";
  const lines = paths.map((p) =>
    isImageAttachment(p) ? `- ${p} (image, also attached to this message)` : `- ${p}`
  );
  return [
    "",
    "=== ATTACHMENTS FROM EDOARDO ===",
    "Read these files from disk as needed (they live outside the repository; do not commit them unless asked):",
    ...lines,
  ].join("\n");
}

function sanitizeFileName(name: string): string {
  const base = path.basename(name || "file");
  const cleaned = base
    .normalize("NFKD")
    .replace(/[^\w.\-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+/, "")
    .slice(-120);
  return cleaned || "file";
}

function sanitizeScope(scope: string): string {
  return scope.replace(/[^a-z0-9_\-]+/gi, "_").slice(0, 80) || "general";
}

function timestampPrefix(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * Stores files Edoardo sends to the Telegram bot, one folder per scope
 * (a project slug, or "general" outside project mode).
 */
export class AttachmentService {
  constructor(private readonly baseDir: string) {}

  getBaseDir(): string {
    return this.baseDir;
  }

  scopeDir(scope: string): string {
    return path.join(this.baseDir, sanitizeScope(scope));
  }

  save(input: { scope: string; fileName: string; data: Buffer; mimeType?: string }): StoredAttachment {
    const dir = this.scopeDir(input.scope);
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.baseDir).isDirectory()) throw new Error("Invalid attachment directory");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid attachment directory");

    const now = new Date();
    const safeName = sanitizeFileName(input.fileName);
    let target = path.join(dir, `${timestampPrefix(now)}-${safeName}`);
    for (let i = 2; fs.existsSync(target); i++) {
      const ext = path.extname(safeName);
      target = path.join(dir, `${timestampPrefix(now)}-${path.basename(safeName, ext)}-${i}${ext}`);
    }
    // Never follow a pre-existing link or overwrite a concurrent upload.
    fs.writeFileSync(target, input.data, { flag: "wx", mode: 0o600 });

    return this.describe(target, input.data.length, now, input.mimeType);
  }

  listRecent(scope: string, limit = 8): StoredAttachment[] {
    const dir = this.scopeDir(scope);
    let names: string[] = [];
    try {
      if (!fs.lstatSync(this.baseDir).isDirectory() || !fs.lstatSync(dir).isDirectory()) return [];
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const files: StoredAttachment[] = [];
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.nlink === 1) files.push(this.describe(file, stat.size, stat.mtime));
      } catch {
        // A concurrent cleanup can remove a file after readdir.
      }
    }
    return files.sort((a, b) => b.savedAt.localeCompare(a.savedAt)).slice(0, limit);
  }

  private describe(filePath: string, sizeBytes: number, savedAt: Date, mimeType?: string): StoredAttachment {
    const ext = path.extname(filePath).toLowerCase();
    return {
      path: filePath,
      fileName: path.basename(filePath),
      mimeType: mimeType || MIME_BY_EXT[ext] || "application/octet-stream",
      kind: isImageAttachment(filePath) ? "image" : "file",
      sizeBytes,
      savedAt: savedAt.toISOString(),
    };
  }
}
