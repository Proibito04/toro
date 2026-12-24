import { z } from "zod";
import { proposeChatEmailReply } from "../services/alert-reply.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import { emailToolAttachmentsSchema } from "../services/email-attachments.js";
import type { EmailListenerService } from "../services/email-listener.service.js";
import type { EmailService, SendEmailInput } from "../services/email.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import { defineTool, type ToolDefinition } from "./define.js";

export interface EmailToolServices {
  emailService: EmailService;
  emailListener?: EmailListenerService;
  approvalService: ApprovalService;
  conversationService: ConversationService;
  messageHumanizer?: MessageHumanizerService;
}

export function buildEmailTools(services: EmailToolServices): ToolDefinition[] {
  const { emailService, approvalService, conversationService, messageHumanizer } = services;

  return [
    defineTool({
      name: "list_email_accounts",
      category: "email",
      kind: "read",
      description:
        "List all configured IMAP/SMTP email accounts. listening=true: Toro reads new mail as it arrives (alerts, sender contexts, reply drafts); `listener` tells what it did in the last 24 hours.",
      shape: {},
      execute: async () => {
        const status = services.emailListener?.status() ?? [];
        return emailService.listAccounts().map((account) => ({
          ...account, listener: status.find((s) => s.accountSlug === account.slug),
        }));
      },
    }),

    defineTool({
      name: "set_email_listening",
      category: "email",
      kind: "safe_write",
      brainOnly: true,
      description:
        "Turn the email listener on or off for one account, only when Edoardo asks. On = from now on Toro reads new mail as it arrives, keeps a short context per sender, alerts him and drafts replies.",
      shape: {
        account_slug: z.string().min(1),
        enabled: z.boolean(),
      },
      execute: async (args) => {
        (services.emailListener ?? emailService).setListening(args.account_slug, args.enabled);
        return { account_slug: args.account_slug, listening: args.enabled };
      },
    }),

    defineTool({
      name: "sync_emails",
      category: "email",
      kind: "read",
      description:
        "Fetch latest emails via IMAP for one account_slug or all accounts and update the local cache.",
      shape: {
        account_slug: z.string().optional().describe("Omit to sync all enabled accounts"),
        mailbox: z.string().optional().describe("Default INBOX"),
        limit: z.number().int().min(1).max(100).optional(),
      },
      execute: async (args) => {
        if (args.account_slug) {
          return emailService.syncAccount(args.account_slug, {
            mailbox: args.mailbox ?? "INBOX",
            limit: args.limit ?? 25,
          });
        }
        return emailService.syncAllAccounts(args.limit ?? 25);
      },
    }),

    defineTool({
      name: "list_emails",
      category: "email",
      kind: "read",
      description: "List cached emails across all or one email account (returns headers & snippets; optionally filter by mailbox such as 'INBOX' or 'Sent' and since timestamp).",
      shape: {
        account_slug: z.string().optional(),
        mailbox: z.string().optional().describe("Optional mailbox name filter (e.g. 'INBOX', 'Sent', '[Gmail]/Sent Mail')"),
        unread_only: z.boolean().optional(),
        since: z.string().optional().describe("Optional ISO-8601 lower bound for sentAt"),
        limit: z.number().int().min(1).max(50).optional(),
      },
      execute: async (args) =>
        emailService
          .listEmails({
            accountSlug: args.account_slug,
            mailbox: args.mailbox,
            unreadOnly: args.unread_only,
            since: args.since,
            limit: args.limit ?? 20,
          })
          .map(({ textBody: _body, ...summary }) => summary),
    }),

    defineTool({
      name: "search_emails",
      category: "email",
      kind: "read",
      description: "Full-text search across cached emails (sender, subject, and body).",
      shape: {
        query: z.string().min(1),
        account_slug: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      execute: async (args) =>
        emailService
          .searchEmails(args.query, {
            accountSlug: args.account_slug,
            limit: args.limit ?? 15,
          })
          .map(({ textBody: _body, ...summary }) => summary),
    }),

    defineTool({
      name: "read_email",
      category: "email",
      kind: "read",
      description: "Read the full body and headers of a specific cached email by its email_id.",
      shape: {
        email_id: z.string().min(1),
      },
      execute: async (args) => {
        const email = emailService.readEmail(args.email_id);
        if (!email) throw new Error(`Email not found: ${args.email_id}`);
        return email;
      },
    }),

    defineTool({
      name: "propose_send_email",
      category: "email",
      kind: "permission_required",
      description:
        "Draft an SMTP email with optional attachments and queue it for approval before sending. The body is rewritten in Edoardo's email style unless humanize=false.",
      shape: {
        account_slug: z.string().min(1).describe("Slug of the email account to send from"),
        to: z.string().min(1).describe("Recipient email address(es)"),
        cc: z.string().optional(),
        subject: z.string().min(1),
        text: z.string().min(1).describe("Plain-text email body (humanized into Edoardo's style before preview)"),
        in_reply_to: z.string().optional().describe(
          "messageId of the email this answers. Always set it for a reply, also when rewriting one: the new draft replaces the previous one"
        ),
        attachments: emailToolAttachmentsSchema,
        humanize: z
          .boolean()
          .optional()
          .describe("Rewrite in Edoardo's personal email style before queueing approval (default true). false only for words he dictated"),
        tone_hint: z.string().optional().describe("Optional tone tweak (e.g. 'formale', 'informale')"),
      },
      execute: async (args, ctx) => {
        const humanized =
          messageHumanizer && args.humanize !== false
            ? await messageHumanizer.humanize({
                text: args.text,
                platform: "email",
                recipient: args.to,
                subject: args.subject,
                toneHint: args.tone_hint,
              })
            : null;
        const finalText = humanized ? humanized.text : args.text;
        const input: SendEmailInput = {
          accountSlug: args.account_slug,
          to: args.to,
          cc: args.cc,
          subject: args.subject,
          text: finalText,
          inReplyTo: args.in_reply_to,
          attachments: args.attachments?.map((file) => {
            if (typeof file === "string") return file;
            const contentType = file.content_type;
            return "path" in file
              ? { path: file.path, filename: file.filename, contentType }
              : { filename: file.filename, contentBase64: file.content_base64, contentType };
          }),
          ...(humanized
            ? {
                originalText: args.text,
                humanized: humanized.changed,
                register: humanized.register,
              }
            : {}),
        };
        // Words he dictated, and what other clients propose, are never replaced
        const { action, replaced } = ctx.source === "brain" && args.in_reply_to?.trim() && args.humanize !== false
          ? proposeChatEmailReply({ approvalService, conversationService, emailService }, input, ctx.createdPendingActions)
          : { action: emailService.proposeSendEmail(input, ctx.source), replaced: [] };
        ctx.createdPendingActions = ctx.createdPendingActions.filter((row) => !replaced.includes(row.id));
        ctx.createdPendingActions.push(action);
        return {
          status: "pending_confirmation",
          actionId: action.id,
          ...(replaced.length > 0 ? { replacedActionIds: replaced } : {}),
          preview: action.previewText,
          ...(humanized ? { humanized: humanized.changed, register: humanized.register } : {}),
          ...(humanized?.changed ? { originalText: args.text } : {}),
          ...(humanized?.warning ? { styleWarning: humanized.warning } : {}),
        };
      },
    }),
  ];
}
