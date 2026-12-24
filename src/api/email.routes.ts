import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { EMAIL_BODY_LIMIT, emailAttachmentsSchema } from "../services/email-attachments.js";
import type { ApiServerDeps } from "./server.js";

export function registerEmailRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- Email (IMAP/SMTP) ----
  app.get("/api/email/accounts", async () => deps.emailService.listAccounts());

  app.post<{
    Body: {
      slug: string;
      emailAddress: string;
      displayName?: string;
      imapHost: string;
      imapPort?: number;
      imapSecure?: boolean;
      smtpHost: string;
      smtpPort?: number;
      smtpSecure?: boolean;
      username: string;
      password: string;
      smtpUsername?: string;
      smtpPassword?: string;
    };
  }>("/api/email/accounts", async (req) => deps.emailService.addAccount(req.body));

  app.delete<{ Params: { slug: string } }>("/api/email/accounts/:slug", async (req) => ({
    deleted: deps.emailService.removeAccount(req.params.slug),
  }));

  app.post<{ Params: { slug: string } }>("/api/email/accounts/:slug/test", async (req) =>
    deps.emailService.testAccount(req.params.slug)
  );

  // Which accounts Toro listens to: alerts, sender contexts and drafts come only from these
  app.get("/api/email/listener", async () => ({
    enabled: deps.config.EMAIL_LISTENER_ENABLED,
    accounts: deps.emailListener?.status() ?? [],
  }));
  app.post<{ Params: { slug: string } }>("/api/email/accounts/:slug/listening", async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    if (!deps.emailService.getAccountBySlug(req.params.slug)) {
      throw Object.assign(new Error("Email account not found"), { statusCode: 404 });
    }
    (deps.emailListener ?? deps.emailService).setListening(req.params.slug, enabled);
    return { accountSlug: req.params.slug, listening: enabled };
  });

  app.post<{ Params: { slug: string }; Body: { mailbox?: string; limit?: number } }>(
    "/api/email/accounts/:slug/sync",
    async (req) => deps.emailService.syncAccount(req.params.slug, req.body ?? {})
  );

  app.get<{ Querystring: { accountSlug?: string; unreadOnly?: string; q?: string; limit?: string } }>(
    "/api/email/messages",
    async (req) => {
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      if (req.query.q) {
        return deps.emailService.searchEmails(req.query.q, {
          accountSlug: req.query.accountSlug,
          limit,
        });
      }
      return deps.emailService.listEmails({
        accountSlug: req.query.accountSlug,
        unreadOnly: req.query.unreadOnly === "true",
        limit,
      });
    }
  );

  app.get<{ Params: { id: string } }>("/api/email/messages/:id", async (req) => {
    const mail = deps.emailService.readEmail(req.params.id);
    if (!mail) throw Object.assign(new Error("Email not found"), { statusCode: 404 });
    return mail;
  });

  const sendEmailBody = z.object({
    accountSlug: z.string().min(1),
    to: z.string().min(1),
    cc: z.string().optional(),
    subject: z.string(),
    text: z.string(),
    inReplyTo: z.string().optional(),
    attachments: emailAttachmentsSchema.optional(),
    confirmed: z.boolean().optional(),
  });
  app.post("/api/email/send", { bodyLimit: EMAIL_BODY_LIMIT }, async (req) => {
    const { confirmed, ...input } = sendEmailBody.parse(req.body);
    if (confirmed) return deps.emailService.sendEmailDirect(input);
    return deps.emailService.proposeSendEmail(input, "api");
  });
}
