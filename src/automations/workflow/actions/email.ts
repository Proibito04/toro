import path from "node:path";
import { z } from "zod";
import { emailAddresses } from "../../../services/email-headers.js";
import { MAX_ORIGINAL_BYTES, type EmailService } from "../../../services/email.service.js";
import { mailFilter, matchesMail } from "../../mail-filter.js";
import { MAX_DOCUMENT_BYTES, sha256 } from "../../shared/files.js";
import {
  WorkflowStepError,
  type ActionDefinition,
  type WorkflowActionContext,
} from "../types.js";
import { decodeWorkflowBase64, saveWorkflowFile, workflowFolderSchema } from "./files.js";

export interface WorkflowEmailItem {
  id: string;
  accountSlug: string;
  mailbox: string;
  uid: number;
  messageId: string | null;
  fromAddr: string;
  toAddrs: string;
  ccAddrs?: string;
  subject: string;
  snippet: string;
  textBody: string;
  sentAt: string;
  isRead: boolean;
  isFlagged: boolean;
}

function requireEmailService(ctx: WorkflowActionContext) {
  if (!ctx.services.email) {
    throw new WorkflowStepError("missing_integration", "Email service is not configured.");
  }
  return ctx.services.email;
}

const emailReadSchema = z
  .object({
    account: z.string().trim().min(1).max(80).optional(),
    mailbox: z.string().trim().min(1).max(80).default("INBOX"),
    since: z.string().trim().pipe(z.union([z.string().date(), z.string().datetime({ offset: true })]))
      .refine((value) => Number.isFinite(Date.parse(value)), "Invalid ISO date or timestamp.").optional(),
    days: z.number().int().min(1).max(365).optional(),
    includeReplies: z.boolean().optional(),
    threadLimit: z.number().int().min(1).max(20).default(8),
    unreadOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    sync: z.boolean().default(false),
    instruction: z.string().trim().max(2000).optional(),
  })
  .strict();

const emailSearchSchema = z
  .object({
    account: z.string().trim().min(1).max(80).optional(),
    query: z.string().trim().min(1).max(400),
    unreadOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).default(30),
  })
  .strict();

const emailFilterSchema = z
  .object({
    input: z.array(z.record(z.unknown())).optional(),
    emails: z.array(z.record(z.unknown())).optional(),
    filter: mailFilter.optional(),
    from: z.string().trim().max(200).optional(),
    subject: z.string().trim().max(200).optional(),
    unreadOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

const emailAttachmentsSchema = z
  .object({
    account: z.string().trim().min(1).max(80).optional(),
    emailId: z.string().trim().min(1).max(120).optional(),
    email: z.record(z.unknown()).optional(),
    filenamePattern: z.string().trim().max(200).optional(),
    contentType: z.string().trim().max(120).optional(),
    saveToFolder: workflowFolderSchema.optional(),
    includeContent: z.boolean().default(false),
  })
  .strict()
  .refine((v) => !(v.email && v.emailId), { message: "Choose either email or emailId." })
  .refine((v) => !(v.saveToFolder && v.includeContent), { message: "Archived files are returned by reference only." });

type CachedMail = ReturnType<EmailService["listEmails"]>[number];
const HISTORY_SCAN_LIMIT = 200;
const MAX_EMAIL_OUTPUT_BYTES = 256 * 1024;

function requestedAccount(input: { account?: string }, ctx: WorkflowActionContext) {
  const trigger = ctx.templateContext.trigger;
  const fallback = trigger?.account ?? trigger?.accountSlug;
  if (Object.hasOwn(input, "account") && input.account === undefined) {
    throw new WorkflowStepError("unknown_email_account", "The requested email account could not be resolved.");
  }
  return input.account?.toLowerCase() ?? (typeof fallback === "string" ? fallback.trim().toLowerCase() : undefined);
}

function accountScope(ctx: WorkflowActionContext, account?: string) {
  const enabled = requireEmailService(ctx).listAccounts().filter((a) => a.enabled && (!account || a.slug === account));
  if (!enabled.length) {
    throw new WorkflowStepError("unknown_email_account", "No enabled email account matches this step.");
  }
  return new Map(enabled.map((a) => [a.slug, new Set(emailAddresses(a.emailAddress))]));
}

function readOptions(input: z.infer<typeof emailReadSchema>, ctx: WorkflowActionContext) {
  const instruction = input.instruction ?? "";
  const match = /\b(?:last|past)\s+(seven|\d{1,3})\s+days?\b/i.exec(instruction);
  const inferred = match?.[1]?.toLowerCase() === "seven" ? 7 : Number(match?.[1]);
  const days = input.days ?? (inferred > 0 && inferred <= 365 ? inferred : undefined);
  const now = ctx.templateContext.run?.now;
  const since = input.since
    ? new Date(input.since).toISOString()
    : days ? new Date((now ? Date.parse(now) : Date.now()) - days * 86_400_000).toISOString() : undefined;
  const includeReplies = input.includeReplies ??
    /\b(?:includ(?:e|ing)\s+(?:my\s+|the\s+)?replies|thread\s+history)\b/i.test(instruction);
  return { account: requestedAccount(input, ctx), since, includeReplies };
}

// On UID reuse the cache can retain an old messageId. The last stored reference is the current ID.
function storedId(row: CachedMail) {
  if (!row.messageId) return null;
  return row.threadRefs?.split(" ").at(-1) ?? row.messageId;
}

function cachedItem(row: CachedMail): WorkflowEmailItem {
  return {
    id: row.id, accountSlug: row.accountSlug, mailbox: row.mailbox, uid: row.uid,
    messageId: storedId(row)?.slice(0, 512) ?? null,
    fromAddr: row.fromAddr.slice(0, 512), toAddrs: row.toAddrs.slice(0, 512),
    subject: row.subject.slice(0, 512), snippet: row.snippet.slice(0, 240),
    textBody: row.textBody.slice(0, 4000), sentAt: row.sentAt, isRead: row.isRead, isFlagged: row.isFlagged,
  };
}

// These results go into the step ledger, snapshots and potentially an AI prompt.
function boundedEmails(rows: CachedMail[], project: (row: CachedMail) => WorkflowEmailItem = cachedItem) {
  let remaining = MAX_EMAIL_OUTPUT_BYTES - 2;
  const output: WorkflowEmailItem[] = [];
  for (const row of rows) {
    const item = project(row);
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (remaining < 0) break;
    output.push(item);
  }
  return { output, truncated: output.length < rows.length };
}

/** Match exact, account-local Message-IDs, including chains where only In-Reply-To was present. */
function threadReader(rows: CachedMail[], owners: ReturnType<typeof accountScope>, mailbox: string, limit: number) {
  const keys = (row: CachedMail) => {
    const refs = row.threadRefs?.match(/<[^<>\s]+>/g) ?? (row.messageId ? [row.messageId] : []);
    return refs.map((id) => `${row.accountSlug}:${id}`);
  };
  type Entry = { row: CachedMail; outgoing: boolean; refs: string[] };
  const index = new Map<string, Entry[]>();
  for (const row of rows) {
    const owner = owners.get(row.accountSlug);
    if (!owner) continue;
    const from = emailAddresses(row.fromAddr);
    const outgoing = row.mailbox.toUpperCase() !== "INBOX" &&
      !/\b(drafts?|bozze|outbox|trash|cestino|deleted|spam|junk|indesiderata)\b/i.test(row.mailbox) &&
      from.length === 1 && owner.has(from[0]!);
    if (!outgoing && row.mailbox.toLowerCase() !== mailbox.toLowerCase()) continue;
    const entry = { row, outgoing, refs: keys(row) };
    for (const key of entry.refs) {
      if (!index.has(key)) index.set(key, []);
      index.get(key)!.push(entry);
    }
  }
  return (seed: CachedMail) => {
    const refs = new Set(keys(seed));
    const related = new Set<Entry>();
    for (const key of refs) {
      for (const entry of index.get(key) ?? []) {
        if (related.has(entry)) continue;
        related.add(entry);
        for (const ref of entry.refs) refs.add(ref);
      }
    }
    const seedId = storedId(seed);
    const history = [...related]
      .filter(({ row }) => row.id !== seed.id && (!seedId || storedId(row) !== seedId))
      .sort((a, b) => a.row.sentAt.localeCompare(b.row.sentAt));
    const thread = history.slice(-limit).map(({ row, outgoing }) => ({
      messageId: storedId(row)?.slice(0, 512), mailbox: row.mailbox, sentAt: row.sentAt, outgoing,
      fromAddr: row.fromAddr.slice(0, 320), subject: row.subject.slice(0, 240), textBody: row.textBody.slice(0, 1000),
    }));
    return { ...cachedItem(seed), thread, threadTruncated: history.length > limit || rows.length >= HISTORY_SCAN_LIMIT };
  };
}

function sampleRows(ctx: WorkflowActionContext, limit: number) {
  const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
  return Array.isArray(sample) ? sample.slice(0, limit) : [];
}

export const emailReadAction: ActionDefinition = {
  id: "email.read",
  category: "email",
  label: "Read emails",
  description: "Reads cached messages and optional thread history, including replies sent from the same account.",
  inputSchema: emailReadSchema,
  inputFields: [
    { name: "account", type: "string", description: "Account slug (defaults to the trigger account or all enabled accounts)", example: "work" },
    { name: "mailbox", type: "string", description: "Mailbox for the primary messages", defaultValue: "INBOX" },
    { name: "since", type: "string", description: "ISO date or timestamp lower bound, overrides days" },
    { name: "days", type: "number", description: "Window in days for messages and replies (1–365)", example: 7 },
    { name: "includeReplies", type: "boolean", description: "Include cached thread history from the same window, including sent replies. Overrides instruction.", example: true },
    { name: "threadLimit", type: "number", description: "Most recent related messages per email (1–20), from up to 200 cached messages", defaultValue: 8 },
    { name: "unreadOnly", type: "boolean", description: "Restrict primary messages to unread mail" },
    { name: "limit", type: "number", defaultValue: 50, description: "Maximum messages to return (1–200, 256 KiB combined)" },
    { name: "sync", type: "boolean", defaultValue: false, description: "Sync the selected account and mailbox first. Thread history uses the cache." },
    { name: "instruction", type: "string", description: "Recognizes 'last seven days', 'last N days' and 'include my replies' when explicit fields are absent" },
  ],
  outputDescription: "Email array with id, accountSlug, mailbox, messageId, fromAddr, toAddrs, subject, snippet, textBody (4000 chars), sentAt, isRead and optional thread (other messages oldest first, outgoing marks owner replies) and threadTruncated.",
  requiredIntegrations: ["email"],
  permissions: ["read_email"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = emailReadSchema.parse(rawInput);
    const email = requireEmailService(ctx);
    const { account, since, includeReplies } = readOptions(input, ctx);
    const owners = accountScope(ctx, account);
    if (input.sync) {
      if (!account) throw new WorkflowStepError("missing_email_account", "Select one email account to sync.");
      ctx.guard();
      await email.syncAccount(account, { mailbox: input.mailbox, limit: input.limit });
      ctx.guard();
    }
    const rows = email.listEmails({
      accountSlug: account, mailbox: input.mailbox, unreadOnly: input.unreadOnly, since, limit: input.limit,
    }).filter((row) => owners.has(row.accountSlug));
    const withHistory = includeReplies && rows.length
      ? threadReader(email.listEmails({ accountSlug: account, since, limit: HISTORY_SCAN_LIMIT }), owners, input.mailbox, input.threadLimit)
      : undefined;
    const { output, truncated } = boundedEmails(rows, withHistory);
    return {
      output,
      preview: { action: "email.read", account: account ?? "all", since, includeReplies, count: output.length, truncated },
    };
  },
  async simulate(rawInput, ctx) {
    const input = emailReadSchema.parse(rawInput);
    const { account, since, includeReplies } = readOptions(input, ctx);
    const output = sampleRows(ctx, input.limit);
    return {
      output,
      preview: { action: "email.read", account: account ?? "all", since, includeReplies, sampleCount: output.length, simulated: true },
      dependsOnLiveData: true,
      reviewHints: { accounts: account ? [account] : [], dataAccessed: ["email"] },
    };
  },
};

export const emailSearchAction: ActionDefinition = {
  id: "email.search",
  category: "email",
  label: "Search emails",
  description: "Searches cached emails by full-text query.",
  inputSchema: emailSearchSchema,
  inputFields: [
    { name: "query", type: "string", required: true, description: "Search query text" },
    { name: "account", type: "string", description: "Account slug (defaults to the trigger account or all enabled accounts)" },
    { name: "unreadOnly", type: "boolean", description: "Restrict to unread emails" },
    { name: "limit", type: "number", defaultValue: 30, description: "Maximum results (1–200, 256 KiB combined)" },
  ],
  outputDescription: "Array of matching email objects with up to 4000 characters per body.",
  requiredIntegrations: ["email"],
  permissions: ["read_email"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = emailSearchSchema.parse(rawInput);
    const account = requestedAccount(input, ctx);
    const owners = accountScope(ctx, account);
    const rows = requireEmailService(ctx).searchEmails(input.query, {
      accountSlug: account, unreadOnly: input.unreadOnly, limit: input.limit,
    }).filter((row) => owners.has(row.accountSlug));
    const { output, truncated } = boundedEmails(rows);
    return {
      output,
      preview: { action: "email.search", account: account ?? "all", count: output.length, truncated },
    };
  },
  async simulate(rawInput, ctx) {
    const input = emailSearchSchema.parse(rawInput);
    const account = requestedAccount(input, ctx);
    const output = sampleRows(ctx, input.limit);
    return {
      output,
      preview: { action: "email.search", account: account ?? "all", sampleCount: output.length, simulated: true },
      dependsOnLiveData: true,
      reviewHints: { accounts: account ? [account] : [], dataAccessed: ["email"] },
    };
  },
};

export const emailFilterAction: ActionDefinition = {
  id: "email.filter",
  category: "email",
  label: "Filter emails",
  description: "Deterministically filters a list of emails by sender, subject, read flag, or structured MailFilter.",
  inputSchema: emailFilterSchema,
  inputFields: [
    { name: "input", type: "array", description: "Email array from an earlier step" },
    { name: "emails", type: "array", description: "Alias for input email array" },
    { name: "filter", type: "object", description: "Structured MailFilter rule" },
    { name: "from", type: "string", description: "Substring match against sender address" },
    { name: "subject", type: "string", description: "Substring match against subject" },
    { name: "unreadOnly", type: "boolean", description: "Keep only unread emails" },
    { name: "limit", type: "number", description: "Optional cap on results" },
  ],
  outputDescription: "Filtered array of email objects",
  requiredIntegrations: ["email"],
  permissions: ["read_email"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput) {
    const input = emailFilterSchema.parse(rawInput);
    const source = input.input ?? input.emails ?? [];
    const filtered = source.filter((item) => {
      const mail = {
        fromAddr: String(item.fromAddr ?? item.from ?? ""),
        toAddrs: String(item.toAddrs ?? item.to ?? ""),
        ccAddrs: item.ccAddrs ? String(item.ccAddrs) : undefined,
        subject: String(item.subject ?? ""),
        textBody: String(item.textBody ?? item.body ?? item.snippet ?? ""),
      };
      if (input.filter && !matchesMail(mail, input.filter)) return false;
      if (input.from && !matchesMail(mail, { field: "from", op: "contains", value: input.from })) return false;
      if (input.subject && !mail.subject.toLowerCase().includes(input.subject.toLowerCase())) return false;
      if (input.unreadOnly && item.isRead === true) return false;
      return true;
    });
    const out = input.limit ? filtered.slice(0, input.limit) : filtered;
    return {
      output: out,
      preview: { action: "email.filter", inputCount: source.length, matchedCount: out.length },
    };
  },
  async simulate(rawInput, ctx) {
    const res = await this.execute(rawInput, ctx);
    return {
      output: res.output,
      preview: { ...(res.preview ?? {}), simulated: true },
      dependsOnLiveData: false,
      reviewHints: { dataAccessed: ["email"] },
    };
  },
};

type AttachmentInput = z.infer<typeof emailAttachmentsSchema>;
const MAX_ATTACHMENTS = 100;
const MAX_INLINE_BYTES = 1024 * 1024;

function attachmentAccount(input: AttachmentInput, ctx: WorkflowActionContext) {
  const account = requestedAccount(input, ctx);
  const trigger = ctx.templateContext.trigger;
  const source = input.email ?? trigger;
  const sourceAccount = source?.accountSlug ?? source?.account;
  if (account && typeof sourceAccount === "string" && account !== sourceAccount.trim().toLowerCase()) {
    throw new WorkflowStepError("email_account_mismatch", "The attachment source belongs to a different account.");
  }
  return account ?? (typeof sourceAccount === "string" ? sourceAccount.trim().toLowerCase() : undefined);
}

function attachmentSource(input: AttachmentInput, ctx: WorkflowActionContext, account?: string): unknown[] {
  const service = requireEmailService(ctx);
  if (account) accountScope(ctx, account);
  const trigger = ctx.templateContext.trigger;
  if (Array.isArray(input.email?.attachments)) return input.email.attachments;

  // The cache has no UIDVALIDITY. Only the trigger service can verify the original against
  // the account, mailbox generation, UID, Message-ID and sender. Never refetch from step data.
  if (!Array.isArray(trigger?.attachments)) {
    throw new WorkflowStepError("unverified_mail_reference", "Use a mail trigger with its verified original or supply inline attachments.");
  }
  if (input.email || input.emailId) {
    const id = input.emailId ?? input.email?.id;
    const cached = typeof id === "string" ? service.readEmail(id) : null;
    const triggerAccount = trigger.account ?? trigger.accountSlug;
    if (!cached || !account || cached.accountSlug !== account || typeof triggerAccount !== "string" ||
        triggerAccount.toLowerCase() !== account || cached.mailbox.toUpperCase() !== "INBOX" ||
        cached.uid !== trigger.uid || !cached.messageId || cached.messageId !== trigger.messageId ||
        storedId(cached) !== trigger.messageId) {
      throw new WorkflowStepError("unverified_mail_reference", "The cached email does not match the verified mail trigger.");
    }
  }
  return trigger.attachments;
}

function archiveName(name: string, suffix = "") {
  const extension = path.extname(name);
  const ext = extension.slice(0, 32);
  const stem = path.basename(name, extension).slice(0, 180 - ext.length - suffix.length);
  return `${stem.trimEnd()}${suffix}${ext}`;
}

function matchingAttachments(raw: unknown[], input: AttachmentInput) {
  if (raw.length > MAX_ATTACHMENTS) {
    throw new WorkflowStepError("too_many_attachments", `An email can have at most ${MAX_ATTACHMENTS} attachments.`);
  }
  const pattern = input.filenamePattern?.toLowerCase();
  const mime = input.contentType?.toLowerCase();
  return raw.flatMap((item, index) => {
    if (!item || typeof item !== "object") {
      throw new WorkflowStepError("invalid_attachment", "Expected an attachment object.");
    }
    const attachment = item as Record<string, unknown>;
    const name = typeof attachment.filename === "string"
      ? path.basename(attachment.filename.replaceAll("\\", "/")).trim().replace(/^\.+/, "").replace(/[^a-zA-Z0-9._ -]/g, "_")
      : "";
    const filename = archiveName(name.trim() || `attachment_${index + 1}.bin`);
    const type = typeof attachment.contentType === "string"
      ? attachment.contentType.split(";")[0]!.trim().toLowerCase().slice(0, 120)
      : "";
    const contentType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type) ? type : "application/octet-stream";
    const lower = filename.toLowerCase();
    if (pattern && (pattern.startsWith(".") ? !lower.endsWith(pattern) : !lower.includes(pattern))) return [];
    if (mime && (mime.includes("/") && !mime.endsWith("/") ? contentType !== mime : !contentType.startsWith(mime))) return [];
    return [{ filename, contentType, attachment }];
  });
}

function attachmentBytes(attachment: Record<string, unknown>): Buffer {
  if (Buffer.isBuffer(attachment.content)) return attachment.content;
  if (typeof attachment.contentBase64 === "string") return decodeWorkflowBase64(attachment.contentBase64);
  if (typeof attachment.content === "string") {
    if (Buffer.byteLength(attachment.content) > MAX_DOCUMENT_BYTES) {
      throw new WorkflowStepError("file_too_large", "Attachment exceeds the file size limit.");
    }
    return Buffer.from(attachment.content, "utf8");
  }
  throw new WorkflowStepError("invalid_attachment", "Missing or invalid attachment bytes.");
}

function archiveAttachment(ctx: WorkflowActionContext, folder: string, filename: string, bytes: Buffer, digest: string) {
  try {
    return saveWorkflowFile(ctx, { folder, filename }, bytes);
  } catch (error) {
    if (!(error instanceof WorkflowStepError) || error.code !== "file_exists") throw error;
    // The same collision must resolve to the same file after a restart or a partial batch.
    const distinct = archiveName(filename, `-${digest.slice(0, 16)}`);
    return saveWorkflowFile(ctx, { folder, filename: distinct }, bytes);
  }
}

export const emailAttachmentsAction: ActionDefinition = {
  id: "email.attachments",
  category: "email",
  label: "Read email attachments",
  description: "Reads verified mail-trigger or inline attachments. Optionally archives them without overwriting existing files.",
  inputSchema: emailAttachmentsSchema,
  inputFields: [
    { name: "account", type: "string", description: "Expected email account slug, defaults to the trigger account" },
    { name: "emailId", type: "string", description: "Cached ID to check against the triggering email. A cache ID alone cannot retrieve an original." },
    { name: "email", type: "object", description: "Email with inline attachments or a cached row matching the mail trigger. Omit to use the trigger." },
    { name: "filenamePattern", type: "string", description: "Case-insensitive filename substring or suffix starting with a dot (e.g. '.pdf')" },
    { name: "contentType", type: "string", description: "MIME type (e.g. 'application/pdf') or family ending in '/' (e.g. 'image/')" },
    { name: "saveToFolder", type: "string", description: "Relative private archive folder. Matching content is reused. Name collisions receive a digest suffix." },
    { name: "includeContent", type: "boolean", defaultValue: false, description: "Persist Base64 bytes in step history only for unsaved attachments (1 MiB total). Prefer saveToFolder." },
  ],
  outputDescription: "Array of filename, contentType, sizeBytes, sha256 and optional fileRef (archived) or contentBase64 (explicit opt-in).",
  requiredIntegrations: ["email"],
  resolveRequiredIntegrations: (input) => input.saveToFolder ? ["files"] : [],
  permissions: ["read_email", "write_files"],
  previewBehavior: "side_effect_preview",
  retryable: true,
  async execute(rawInput, ctx) {
    if (ctx.preview) return this.simulate(rawInput, ctx);
    const input = emailAttachmentsSchema.parse(rawInput);
    const folder = input.saveToFolder;
    if (folder && !ctx.services.filesRoot) {
      throw new WorkflowStepError("missing_integration", "The attachment archive requires a private files workspace.");
    }
    const source = attachmentSource(input, ctx, attachmentAccount(input, ctx));
    let total = 0;
    const prepared = matchingAttachments(source, input).map(({ filename, contentType, attachment }) => {
      const bytes = attachmentBytes(attachment);
      total += bytes.length;
      if (bytes.length > MAX_DOCUMENT_BYTES || total > MAX_ORIGINAL_BYTES || (input.includeContent && total > MAX_INLINE_BYTES)) {
        throw new WorkflowStepError("file_too_large", "Attachment content exceeds the file or combined size limit.");
      }
      return { filename, contentType, bytes, digest: sha256(bytes) };
    });
    const output = prepared.map(({ filename, contentType, bytes, digest }) => {
      const file = folder ? archiveAttachment(ctx, folder, filename, bytes, digest) : undefined;
      return {
        filename: file?.filename ?? filename, contentType, sizeBytes: bytes.length, sha256: digest,
        ...(file ? { fileRef: file.fileRef } : {}),
        ...(input.includeContent ? { contentBase64: bytes.toString("base64") } : {}),
      };
    });
    return {
      output,
      preview: { action: "email.attachments", count: output.length, filenames: output.map((r) => r.filename) },
    };
  },
  async simulate(rawInput, ctx) {
    const input = emailAttachmentsSchema.parse(rawInput);
    const folder = input.saveToFolder;
    const account = attachmentAccount(input, ctx);
    const source = input.email ?? ctx.templateContext.trigger;
    const sample = Array.isArray(source?.attachments) ? source.attachments : sampleRows(ctx, MAX_ATTACHMENTS);
    const output = matchingAttachments(sample, input).map(({ filename, contentType }) => ({
      filename, contentType, ...(folder ? { fileRef: `${folder}/${filename}` } : {}), simulated: true,
    }));
    return {
      output,
      preview: { action: "email.attachments", filenamePattern: input.filenamePattern, saveToFolder: folder, count: output.length, simulated: true },
      dependsOnLiveData: true,
      reviewHints: {
        accounts: account ? [account] : [],
        dataAccessed: ["email"],
        expectedFiles: folder ? (output.length ? output.map((item) => item.fileRef!) : [folder]) : [],
      },
    };
  },
};

export const emailActions: ActionDefinition[] = [
  emailReadAction,
  emailSearchAction,
  emailFilterAction,
  emailAttachmentsAction,
];
