import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const MAX_EMAIL_ATTACHMENTS = 10;
const MAX_EMAIL_ATTACHMENT_MIB = 15;
const MAX_BYTES = MAX_EMAIL_ATTACHMENT_MIB * 1024 * 1024;
// Allow for Base64 expansion plus the normal JSON request budget.
export const EMAIL_BODY_LIMIT = 4 * Math.ceil(MAX_BYTES / 3) + 1024 * 1024;

const filename = z.string().trim().min(1).max(255)
  .regex(/^(?!\.{1,2}$)[^/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/, "Expected a plain attachment filename");
const contentType = z.string().max(255)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i, "Expected a MIME type such as application/pdf")
  .optional();
const storedPath = z.string().min(1).describe("Absolute path in Toro's attachments folder");
const contentBase64 = z.string().describe("Base64 file bytes without a data URL prefix");

export const emailAttachmentsSchema = z.array(z.union([
  storedPath,
  z.object({ path: storedPath, filename: filename.optional(), contentType }).strict(),
  z.object({ filename, contentBase64, contentType }).strict(),
])).max(MAX_EMAIL_ATTACHMENTS);

export const emailToolAttachmentsSchema = z.array(z.union([
  storedPath,
  z.object({ path: storedPath, filename: filename.optional(), content_type: contentType }).strict(),
  z.object({ filename, content_base64: contentBase64, content_type: contentType }).strict(),
])).max(MAX_EMAIL_ATTACHMENTS).optional().describe(
  `Up to ${MAX_EMAIL_ATTACHMENTS} files, ${MAX_EMAIL_ATTACHMENT_MIB} MiB total. Use absolute paths in Toro's attachments folder, {path, filename?} to rename, or {filename, content_base64, content_type?} to upload.`
);

export type EmailAttachmentInput = z.infer<typeof emailAttachmentsSchema>[number];

export interface EmailAttachment {
  filename: string;
  contentType?: string;
  content: Buffer;
}

function tooLarge(): Error {
  return new Error(`Email attachments exceed the combined limit of ${MAX_EMAIL_ATTACHMENT_MIB} MiB`);
}

function readStoredFile(file: string, root: string, remaining: number): Buffer {
  // Only accept regular files in Toro's upload tree, never arbitrary host paths or URLs.
  const resolved = path.resolve(file);
  let fd: number;
  try {
    if (
      !path.isAbsolute(file) ||
      !resolved.startsWith(root + path.sep) ||
      !fs.lstatSync(root).isDirectory() ||
      !fs.realpathSync(resolved).startsWith(fs.realpathSync(root) + path.sep)
    ) {
      throw new Error();
    }
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw new Error("Expected an existing file in Toro's attachments folder");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular attachment file");
    if (stat.size > remaining) throw tooLarge();
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Snapshot all bytes before sending or asking for approval. Never give Nodemailer a path. */
export function prepareEmailAttachments(input: EmailAttachmentInput[] | undefined, root: string): EmailAttachment[] {
  if (input === undefined) return [];
  let remaining = MAX_BYTES;
  return emailAttachmentsSchema.parse(input).map((item) => {
    const file = typeof item === "string" ? { path: item } : item;
    let name: string;
    let content: Buffer;
    if ("path" in file) {
      name = file.filename ?? filename.parse(path.basename(file.path));
      content = readStoredFile(file.path, root, remaining);
    } else {
      name = file.filename;
      if (file.contentBase64.length > 4 * Math.ceil(remaining / 3)) throw tooLarge();
      content = Buffer.from(file.contentBase64, "base64");
      // Buffer.from silently discards invalid characters and accepts truncated input.
      if (content.toString("base64") !== file.contentBase64) throw new Error("Invalid Base64 email attachment");
    }
    remaining -= content.length;
    if (remaining < 0) throw tooLarge();
    return { filename: name, contentType: file.contentType, content };
  });
}
