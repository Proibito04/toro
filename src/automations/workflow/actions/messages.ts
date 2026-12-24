import { z } from "zod";
import { checkWhatsAppDocument, plainFileName, whatsAppAttachmentMeta } from "../../../services/approval.service.js";
import { sha256 } from "../../shared/files.js";
import { selectCandidate } from "../../shared/selection.js";
import { isOwnerRecipient, targetsTelegramOwner } from "../policy.js";
import {
  WorkflowStepError,
  type ActionDefinition,
  type IntegrationId,
  type StepApprovalRequest,
  type WorkflowActionContext,
} from "../types.js";
import { decodeWorkflowBase64, loadWorkflowFile } from "./files.js";

export interface ResolvedAttachment {
  filename: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  bytes: Buffer;
}

const attachmentInputSchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      fileRef: z.string().trim().min(1).optional(),
      folder: z.string().trim().max(240).optional(),
      filename: z.string().trim().min(1).max(180).optional(),
      contentBase64: z.string().optional(),
      sha256: z.string().optional(),
      mimeType: z.string().trim().max(120).optional(),
    })
    .passthrough(),
]);

function inferMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function resolveAttachmentInput(
  attachment: z.infer<typeof attachmentInputSchema> | undefined,
  ctx: WorkflowActionContext,
): ResolvedAttachment | null {
  if (!attachment) return null;

  const ref = typeof attachment === "string" ? { fileRef: attachment } : attachment;
  let bytes: Buffer;
  let filename: string;
  let digest: string;
  if (ref.contentBase64 && !ref.fileRef) {
    bytes = decodeWorkflowBase64(ref.contentBase64);
    digest = sha256(bytes);
    filename = ref.filename ?? "attachment.bin";
  } else {
    if (!ctx.services.filesRoot) {
      throw new WorkflowStepError("missing_integration", "Files workspace is required to load attachment.");
    }
    const loaded = loadWorkflowFile(ctx.services.filesRoot, ref);
    bytes = loaded.bytes;
    digest = loaded.sha256;
    filename = ref.filename ?? loaded.filename;
  }
  if (!bytes.length || (ref.sha256 && ref.sha256 !== digest)) {
    throw new WorkflowStepError("invalid_attachment", "The attachment is empty or differs from its expected SHA-256.");
  }
  return {
    filename: plainFileName(filename),
    sha256: digest,
    sizeBytes: bytes.length,
    mimeType: ref.mimeType ?? inferMimeType(filename),
    bytes,
  };
}

function phoneToWhatsAppJid(phone: string): string | null {
  const digits = phone.replace(/[^0-9]/g, "");
  return digits ? `${digits}@s.whatsapp.net` : null;
}

async function resolveWhatsAppCandidate(
  query: string,
  ctx: WorkflowActionContext,
  requireUnique = true,
): Promise<{ jid: string; name: string; source: "jid" | "whatsapp" | "contacts" | "owner_choice" }> {
  const trimmed = query.trim();
  if (/@(?:s\.whatsapp\.net|g\.us|lid)$/i.test(trimmed)) {
    return { jid: trimmed, name: trimmed, source: "jid" };
  }

  if (ctx.ownerAnswer !== undefined) {
    const ans = ctx.ownerAnswer;
    if (typeof ans === "string") {
      const jidMatch = /([0-9a-zA-Z_-]+@(?:s\.whatsapp\.net|g\.us|lid))/.exec(ans);
      if (jidMatch) return { jid: jidMatch[1]!, name: ans, source: "owner_choice" };
    }
    if (ans && typeof ans === "object" && "jid" in ans && typeof (ans as { jid?: unknown }).jid === "string") {
      return {
        jid: (ans as { jid: string }).jid,
        name: String((ans as { name?: unknown }).name ?? (ans as { jid: string }).jid),
        source: "owner_choice",
      };
    }
  }

  const candidates: Array<{ jid: string; name: string; source: "whatsapp" | "contacts" }> = [];
  const seenJids = new Set<string>();

  if (ctx.services.whatsapp) {
    for (const chat of ctx.services.whatsapp.findChatsByQuery(trimmed, 10)) {
      if (!seenJids.has(chat.externalId)) {
        seenJids.add(chat.externalId);
        candidates.push({ jid: chat.externalId, name: chat.title, source: "whatsapp" });
      }
    }
  }

  if (ctx.services.contacts) {
    const contacts = await ctx.services.contacts.search(trimmed, { limit: 10 });
    for (const contact of contacts) {
      const primaryPhone = contact.phones[0]?.value;
      if (!primaryPhone) continue;
      const jid = phoneToWhatsAppJid(primaryPhone);
      if (jid && !seenJids.has(jid)) {
        seenJids.add(jid);
        candidates.push({ jid, name: contact.fullName, source: "contacts" });
      }
    }
  }

  const selection = selectCandidate(candidates, () => true);
  if (selection.kind === "selected") {
    return selection.item;
  }
  if (selection.kind === "not_found") {
    throw new WorkflowStepError("contact_not_found", `No WhatsApp contact or chat found for "${query}".`);
  }
  if (!requireUnique) {
    return selection.candidates[0]!;
  }
  throw new WorkflowStepError(
    "ambiguous_contact",
    `Multiple WhatsApp contacts match "${query}".`,
    {
      kind: "ambiguity",
      question: `Multiple WhatsApp contacts match "${query}". Which recipient should be used?`,
      options: selection.candidates.map((c) => `${c.name} (${c.jid})`),
      candidates: selection.candidates,
    },
  );
}

const whatsappResolveContactSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    requireUnique: z.boolean().default(true),
  })
  .strict();

function messageText(input: { attachment?: unknown; caption?: string; text?: string }): string {
  return input.attachment ? (input.caption ?? input.text ?? "").trim() : input.text ?? "";
}

function validMessage(input: { attachment?: unknown; caption?: string; text?: string }): boolean {
  return input.attachment ? messageText(input).length <= 1024 : !!input.text?.trim();
}

const whatsappSendSchema = z
  .object({
    recipient: z.string().trim().min(1).max(200).optional(),
    jid: z.string().trim().min(1).max(200).optional(),
    text: z.string().max(4000).optional(),
    caption: z.string().max(1024).optional(),
    attachment: attachmentInputSchema.optional(),
    dedupKey: z.string().trim().max(160).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.jid || v.recipient), {
    message: "Provide recipient or jid",
  })
  .refine(validMessage, {
    message: "Provide message text or an attachment with a caption up to 1024 characters.",
  });

// chatId always routes through the personal client. Reserved owner aliases belong
// in recipient only, otherwise the review could misidentify an external chat.
const explicitChatId = z.string().trim().min(1).max(120)
  .refine(value => !isOwnerRecipient(value), "To send to yourself, set recipient to owner and leave chatId empty.");

const telegramSendSchema = z
  .object({
    recipient: z.string().trim().min(1).max(200).default("owner"),
    chatId: explicitChatId.optional(),
    text: z.string().min(1).max(4096),
    format: z.enum(["plain", "markdown"]).default("plain"),
    dedupKey: z.string().trim().max(160).optional(),
  })
  .strict();

const telegramSendFileSchema = z
  .object({
    recipient: z.string().trim().min(1).max(200).default("owner"),
    chatId: explicitChatId.optional(),
    fileRef: z.string().trim().min(1).max(320).optional(),
    folder: z.string().trim().max(240).optional(),
    filename: z.string().trim().min(1).max(180).optional(),
    caption: z.string().max(1024).optional(),
    dedupKey: z.string().trim().max(160).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.fileRef || v.filename), {
    message: "Provide fileRef or filename",
  });

const messageSendSchema = z
  .object({
    channel: z.enum(["telegram", "whatsapp"]),
    recipient: z.string().trim().min(1).max(200),
    jid: z.string().trim().min(1).max(200).optional(),
    chatId: explicitChatId.optional(),
    text: z.string().max(4096).optional(),
    caption: z.string().max(1024).optional(),
    attachment: attachmentInputSchema.optional(),
    format: z.enum(["plain", "markdown"]).default("plain"),
    dedupKey: z.string().trim().max(160).optional(),
  })
  .strict()
  .refine(validMessage, {
    message: "Provide message text or an attachment with a caption up to 1024 characters.",
  });

async function buildWhatsAppApproval(
  input: z.infer<typeof whatsappSendSchema>,
  ctx: WorkflowActionContext,
): Promise<StepApprovalRequest> {
  const target = input.jid
    ? { jid: input.jid, name: input.jid }
    : await resolveWhatsAppCandidate(input.recipient!, ctx, true);
  const att = resolveAttachmentInput(input.attachment, ctx);
  const file = att && checkWhatsAppDocument({ filename: att.filename, contentType: att.mimeType, content: att.bytes });
  const meta = file && whatsAppAttachmentMeta(file);
  // WhatsApp sends one document with one caption. The transport reads that caption from payload.text.
  const text = messageText(input);
  const to = target.name === target.jid ? target.jid : `${target.name} (${target.jid})`;
  return {
    actionType: "send_whatsapp_message",
    channel: "whatsapp",
    recipient: target.jid,
    text,
    caption: file ? text : undefined,
    attachmentName: meta?.filename,
    attachmentSha256: meta?.sha256,
    whatsappAttachment: file ?? undefined,
    dedupKey: input.dedupKey,
    previewText: file
      ? `Send WhatsApp document "${file.filename}" to ${to}\nCaption: ${text}`
      : `Send WhatsApp message to ${to}\nText: ${text}`,
    summary: { recipientName: target.name, jid: target.jid, hasAttachment: !!file, sizeBytes: meta?.sizeBytes },
    payload: { jid: target.jid, text, ...(meta ? { attachments: [meta] } : {}) },
  };
}

type TelegramInput = Omit<z.infer<typeof messageSendSchema>, "channel" | "jid" | "format"> & {
  format?: "plain" | "markdown";
};

function telegramFileInput(input: z.infer<typeof telegramSendFileSchema>): TelegramInput {
  const { fileRef, folder, filename, ...message } = input;
  return { ...message, attachment: { fileRef, folder, filename } };
}

// Each execution attempt has a fresh context. Keep exactly the bytes hashed on this
// attempt until execute(), even if the workspace file is replaced after authorization.
const preparedTelegramFiles = new WeakMap<WorkflowActionContext, ResolvedAttachment>();

function buildTelegramApproval(input: TelegramInput, ctx: WorkflowActionContext): StepApprovalRequest {
  const file = resolveAttachmentInput(input.attachment, ctx);
  if (file) preparedTelegramFiles.set(ctx, file);
  const owner = targetsTelegramOwner(input);
  const target = owner ? "owner" : input.chatId ?? input.recipient;
  const text = messageText(input);
  const meta = file && { filename: file.filename, sizeBytes: file.sizeBytes, sha256: file.sha256, contentType: file.mimeType };
  // The personal Telegram sender supports external text. Owner notifications
  // and files must instead run through the workflow adapter after authorization.
  const permission = owner || !!file;
  return {
    actionType: permission ? "workflow_step" : "send_telegram_message",
    channel: "telegram",
    reviewBytes: file?.bytes,
    recipient: target,
    text,
    caption: file ? text : undefined,
    attachmentName: file?.filename,
    attachmentSha256: file?.sha256,
    dedupKey: input.dedupKey,
    previewText: file
      ? `Send Telegram file to ${target}\nAttachment: ${file.filename} (${file.sizeBytes} bytes, SHA-256 ${file.sha256})\nCaption: ${text}`
      : `Send Telegram message to ${target}\n${text}`,
    summary: { channel: "telegram", recipient: target, sizeBytes: file?.sizeBytes },
    payload: permission
      ? { input, ...(meta ? { attachments: [meta] } : {}) }
      : { externalChatId: target, text, format: input.format },
  };
}

async function sendTelegramFile(input: TelegramInput, ctx: WorkflowActionContext) {
  const tg = ctx.services.telegram;
  if (!tg?.isConfigured() || !tg.sendFile || (!targetsTelegramOwner(input) && tg.canSendExternal?.() === false)) {
    throw new WorkflowStepError("missing_integration", "Telegram file delivery is not configured.");
  }
  const file = preparedTelegramFiles.get(ctx) ?? resolveAttachmentInput(input.attachment, ctx);
  preparedTelegramFiles.delete(ctx);
  if (!file) throw new WorkflowStepError("invalid_attachment", "A Telegram file is required.");
  const target = targetsTelegramOwner(input) ? "owner" : input.chatId ?? input.recipient;
  ctx.guard();
  try {
    const res = await tg.sendFile({
      chatId: input.chatId,
      recipient: target,
      bytes: file.bytes,
      filename: file.filename,
      caption: messageText(input) || undefined,
    });
    return {
      output: { channel: "telegram", recipient: target, filename: file.filename, sha256: file.sha256, ...res },
      preview: { action: "telegram.send_file", recipient: target, filename: file.filename },
    };
  } catch (err) {
    throw new WorkflowStepError(
      "delivery_uncertain",
      "Telegram file send failed mid-flight; delivery status is uncertain.",
      { kind: "uncertain", retryable: false, cause: err },
    );
  }
}

export const whatsappResolveContactAction: ActionDefinition = {
  id: "whatsapp.resolve_contact",
  category: "whatsapp",
  label: "Resolve WhatsApp contact",
  description: "Resolves a person or group name to a unique WhatsApp JID using chats and contacts; pauses on ambiguity.",
  inputSchema: whatsappResolveContactSchema,
  inputFields: [
    { name: "query", type: "string", required: true, description: "Contact name, phone number, or WhatsApp JID" },
    { name: "requireUnique", type: "boolean", defaultValue: true, description: "Pause for owner choice if multiple contacts match" },
  ],
  outputDescription: "Resolved contact ({ jid, name, source })",
  requiredIntegrations: ["whatsapp"],
  permissions: [],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = whatsappResolveContactSchema.parse(rawInput);
    const resolved = await resolveWhatsAppCandidate(input.query, ctx, input.requireUnique);
    return {
      output: resolved,
      preview: { action: "whatsapp.resolve_contact", jid: resolved.jid, name: resolved.name },
    };
  },
  async simulate(rawInput, ctx) {
    const input = whatsappResolveContactSchema.parse(rawInput);
    const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
    if (sample !== undefined) {
      return {
        output: sample,
        preview: { action: "whatsapp.resolve_contact", query: input.query, fromSample: true },
        dependsOnLiveData: true,
      };
    }
    try {
      const resolved = await resolveWhatsAppCandidate(input.query, ctx, false);
      return {
        output: { ...resolved, simulated: true },
        preview: { action: "whatsapp.resolve_contact", query: input.query, jid: resolved.jid, simulated: true },
        dependsOnLiveData: false,
      };
    } catch {
      return {
        output: { jid: `${input.query}@s.whatsapp.net`, name: input.query, simulated: true },
        preview: { action: "whatsapp.resolve_contact", query: input.query, simulated: true },
        dependsOnLiveData: true,
      };
    }
  },
};

export const whatsappSendAction: ActionDefinition = {
  id: "whatsapp.send",
  category: "whatsapp",
  label: "Send WhatsApp message",
  description: "Sends a WhatsApp message or document to a contact or group (requires owner approval by default).",
  inputSchema: whatsappSendSchema,
  inputFields: [
    { name: "recipient", type: "string", description: "Contact name or JID" },
    { name: "jid", type: "string", description: "Explicit WhatsApp JID" },
    { name: "text", type: "string", description: "Message text" },
    { name: "caption", type: "string", description: "Optional caption for document attachment" },
    { name: "attachment", type: "any", description: "Optional fileRef or attachment object" },
    { name: "dedupKey", type: "string", description: "Optional idempotency key to prevent duplicate sends" },
  ],
  outputDescription: "Delivery receipt ({ jid, messageId, sent: true, attachmentName?, attachmentSha256? })",
  requiredIntegrations: ["whatsapp"],
  permissions: ["send_message", "send_external"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  requiresApprovalByDefault: true,
  approvalCategory: "send_to_others",
  async prepareApproval(rawInput, ctx) {
    const input = whatsappSendSchema.parse(rawInput);
    return buildWhatsAppApproval(input, ctx);
  },
  async execute(rawInput, ctx) {
    const input = whatsappSendSchema.parse(rawInput);
    const wa = ctx.services.whatsapp;
    if (!wa || !wa.isConnected()) {
      throw new WorkflowStepError("whatsapp_disconnected", "WhatsApp is not connected.", {
        kind: "transient",
        retryable: false,
      });
    }
    const target = input.jid
      ? { jid: input.jid, name: input.recipient ?? input.jid }
      : await resolveWhatsAppCandidate(input.recipient!, ctx, true);
    const att = resolveAttachmentInput(input.attachment, ctx);
    if (att && (!("sendDocument" in wa) || !wa.sendDocument)) {
      throw new WorkflowStepError("missing_integration", "WhatsApp document delivery is not configured.");
    }
    ctx.guard();

    try {
      if (att && "sendDocument" in wa && typeof wa.sendDocument === "function") {
        const res = await wa.sendDocument({
          jid: target.jid,
          bytes: att.bytes,
          filename: att.filename,
          mimeType: att.mimeType,
          caption: messageText(input) || undefined,
        });
        return {
          output: { ...res, attachmentName: att.filename, attachmentSha256: att.sha256 },
          preview: { action: "whatsapp.send", jid: target.jid, attachmentName: att.filename },
        };
      }
      const res = await wa.sendMessage({
        jid: target.jid,
        text: messageText(input),
      });
      return {
        output: res,
        preview: { action: "whatsapp.send", jid: target.jid },
      };
    } catch (err) {
      throw new WorkflowStepError(
        "delivery_uncertain",
        "WhatsApp send failed mid-flight; delivery status is uncertain.",
        { kind: "uncertain", retryable: false, cause: err },
      );
    }
  },
  async simulate(rawInput) {
    const input = whatsappSendSchema.parse(rawInput);
    const recipient = input.jid ?? input.recipient ?? "unknown";
    const attName =
      typeof input.attachment === "string"
        ? input.attachment
        : input.attachment?.filename ?? input.attachment?.fileRef;
    return {
      output: {
        channel: "whatsapp",
        recipient,
        text: messageText(input),
        ...(attName ? { attachmentName: attName } : {}),
        simulated: true,
      },
      preview: {
        action: "whatsapp.send",
        recipient,
        textPreview: messageText(input).slice(0, 140),
        ...(attName ? { attachmentName: attName } : {}),
        simulated: true,
      },
      dependsOnLiveData: false,
      reviewHints: {
        recipients: [{ channel: "whatsapp", recipient }],
      },
    };
  },
};

export const telegramSendAction: ActionDefinition = {
  id: "telegram.send",
  category: "telegram",
  label: "Send Telegram message",
  description: "Sends a Telegram message to the owner (direct) or another chat (approval-gated).",
  inputSchema: telegramSendSchema,
  inputFields: [
    { name: "recipient", type: "string", defaultValue: "owner", description: "Target recipient ('owner' or external chat)" },
    { name: "chatId", type: "string", description: "Optional explicit chat ID" },
    { name: "text", type: "string", required: true, description: "Message text" },
    { name: "format", type: "enum", enumValues: ["plain", "markdown"], defaultValue: "plain", description: "Text format" },
    { name: "dedupKey", type: "string", description: "Optional deduplication key" },
  ],
  outputDescription: "Delivery receipt ({ channel: 'telegram', recipient, sent: true, messageId? })",
  requiredIntegrations: ["telegram"],
  permissions: ["send_message"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async prepareApproval(rawInput, ctx) {
    return buildTelegramApproval(telegramSendSchema.parse(rawInput), ctx);
  },
  async execute(rawInput, ctx) {
    const input = telegramSendSchema.parse(rawInput);
    const tg = ctx.services.telegram;
    if (!tg || !tg.isConfigured()) {
      throw new WorkflowStepError("missing_integration", "Telegram delivery is not configured.");
    }
    ctx.guard();
    try {
      if (targetsTelegramOwner(input)) {
        const res = await tg.sendOwnerMessage(input.text, { format: input.format });
        return {
          output: { channel: "telegram", recipient: "owner", ...res },
          preview: { action: "telegram.send", recipient: "owner", length: input.text.length },
        };
      }
      if (!tg.sendMessage || tg.canSendExternal?.() === false) {
        throw new WorkflowStepError("telegram_unsupported", "External Telegram chat sending is not configured.");
      }
      const target = input.chatId ?? input.recipient;
      const res = await tg.sendMessage({ chatId: target, text: input.text, format: input.format });
      return {
        output: { channel: "telegram", recipient: target, ...res },
        preview: { action: "telegram.send", recipient: target, length: input.text.length },
      };
    } catch (err) {
      if (err instanceof WorkflowStepError) throw err;
      throw new WorkflowStepError(
        "delivery_uncertain",
        "Telegram send failed mid-flight; delivery status is uncertain.",
        { kind: "uncertain", retryable: false, cause: err },
      );
    }
  },
  async simulate(rawInput) {
    const input = telegramSendSchema.parse(rawInput);
    const recipient = input.chatId ?? input.recipient;
    return {
      output: { channel: "telegram", recipient, text: input.text, simulated: true },
      preview: { action: "telegram.send", recipient, textPreview: input.text.slice(0, 140), simulated: true },
      dependsOnLiveData: false,
      reviewHints: { recipients: [{ channel: "telegram", recipient }] },
    };
  },
};

export const telegramSendFileAction: ActionDefinition = {
  id: "telegram.send_file",
  category: "telegram",
  label: "Send Telegram file",
  description: "Sends a file from Toro's private automation workspace over Telegram.",
  inputSchema: telegramSendFileSchema,
  inputFields: [
    { name: "recipient", type: "string", defaultValue: "owner", description: "Target recipient ('owner' or external chat)" },
    { name: "chatId", type: "string", description: "Optional explicit chat ID" },
    { name: "fileRef", type: "string", description: "Relative workspace file reference" },
    { name: "folder", type: "string", description: "Workspace subfolder" },
    { name: "filename", type: "string", description: "Filename to send" },
    { name: "caption", type: "string", description: "Optional file caption" },
    { name: "dedupKey", type: "string", description: "Optional deduplication key" },
  ],
  outputDescription: "File delivery receipt ({ channel: 'telegram', recipient, filename, sha256, sent: true })",
  requiredIntegrations: ["telegram", "files"],
  permissions: ["send_message", "read_files"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async prepareApproval(rawInput, ctx) {
    return buildTelegramApproval(telegramFileInput(telegramSendFileSchema.parse(rawInput)), ctx);
  },
  async execute(rawInput, ctx) {
    return sendTelegramFile(telegramFileInput(telegramSendFileSchema.parse(rawInput)), ctx);
  },
  async simulate(rawInput) {
    const input = telegramSendFileSchema.parse(rawInput);
    const recipient = input.chatId ?? input.recipient;
    const fileRef = input.fileRef ?? [input.folder, input.filename].filter(Boolean).join("/");
    return {
      output: { channel: "telegram", recipient, fileRef, caption: input.caption ?? "", simulated: true },
      preview: { action: "telegram.send_file", recipient, fileRef, simulated: true },
      dependsOnLiveData: false,
      reviewHints: { recipients: [{ channel: "telegram", recipient }] },
    };
  },
};

export const messageSendAction: ActionDefinition = {
  id: "message.send",
  category: "telegram",
  label: "Send message",
  description: "Unified channel router supporting Telegram and WhatsApp messages (with optional attachments).",
  inputSchema: messageSendSchema,
  inputFields: [
    { name: "channel", type: "enum", enumValues: ["telegram", "whatsapp"], required: true, description: "Delivery channel" },
    { name: "recipient", type: "string", required: true, description: "Recipient ('owner', contact name, JID, or chatId)" },
    { name: "jid", type: "string", description: "Explicit WhatsApp JID" },
    { name: "chatId", type: "string", description: "Explicit Telegram chat ID" },
    { name: "text", type: "string", description: "Message body text" },
    { name: "caption", type: "string", description: "Optional attachment caption" },
    { name: "attachment", type: "any", description: "Optional fileRef or attachment object" },
    { name: "format", type: "enum", enumValues: ["plain", "markdown"], defaultValue: "plain", description: "Telegram text format" },
    { name: "dedupKey", type: "string", description: "Optional deduplication key" },
  ],
  outputDescription: "Delivery receipt from the selected channel",
  requiredIntegrations: [],
  resolveRequiredIntegrations(input): IntegrationId[] {
    if (input.channel === "whatsapp") return ["whatsapp"];
    if (input.channel === "telegram") return ["telegram"];
    return [];
  },
  permissions: ["send_message"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  async prepareApproval(rawInput, ctx) {
    const input = messageSendSchema.parse(rawInput);
    return input.channel === "whatsapp" ? buildWhatsAppApproval(input, ctx) : buildTelegramApproval(input, ctx);
  },
  async execute(rawInput, ctx) {
    const input = messageSendSchema.parse(rawInput);
    if (input.channel === "whatsapp") {
      return whatsappSendAction.execute(
        {
          recipient: input.recipient,
          jid: input.jid,
          text: input.text,
          caption: input.caption,
          attachment: input.attachment,
          dedupKey: input.dedupKey,
        },
        ctx,
      );
    }
    if (input.attachment) return sendTelegramFile(input, ctx);
    return telegramSendAction.execute(
      {
        recipient: input.recipient,
        chatId: input.chatId,
        text: messageText(input),
        format: input.format,
        dedupKey: input.dedupKey,
      },
      ctx,
    );
  },
  async simulate(rawInput) {
    const input = messageSendSchema.parse(rawInput);
    const recipient = input.channel === "whatsapp" ? (input.jid ?? input.recipient) : (input.chatId ?? input.recipient);
    return {
      output: {
        channel: input.channel,
        recipient,
        text: messageText(input),
        simulated: true,
      },
      preview: {
        action: "message.send",
        channel: input.channel,
        recipient,
        textPreview: messageText(input).slice(0, 140),
        simulated: true,
      },
      dependsOnLiveData: false,
      reviewHints: {
        recipients: [{ channel: input.channel, recipient }],
      },
    };
  },
};

export const messageActions: ActionDefinition[] = [
  whatsappResolveContactAction,
  whatsappSendAction,
  telegramSendAction,
  telegramSendFileAction,
  messageSendAction,
];
