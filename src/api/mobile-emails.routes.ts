import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { EmailReaderService } from "../services/email-reader.service.js";
import type { ApiServerDeps } from "./server.js";
import { mobileError, requireService } from "./mobile-support.js";

const listQuery = z.object({
  account: z.string().trim().min(1).optional(),
  unread: z.enum(["true", "false"]).optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(40),
});
const readBody = z.object({ read: z.boolean().default(true) }).strict();
const draftBody = z.object({ text: z.string().trim().min(1).max(20_000).optional() }).strict();
type Item = { Params: { id: string } };

/** The email screens of the app. Reading over MCP or /api/email never marks an email as read: opening it here does. */
export function registerEmailRoutes(app: FastifyInstance, deps: ApiServerDeps) {
  const reader = () => new EmailReaderService({
    database: requireService(deps.database),
    emailService: deps.emailService,
    conversationService: deps.conversationService,
    approvalService: deps.approvalService,
    attentionService: requireService(deps.attentionService),
  });

  app.get("/api/mobile/emails", async (req) => {
    const { account, unread, q, limit } = listQuery.parse(req.query);
    return reader().list({ accountSlug: account, unreadOnly: unread === "true", query: q || undefined, limit });
  });
  app.get<Item>("/api/mobile/emails/:id", async (req) => reader().read(req.params.id));
  app.post<Item>("/api/mobile/emails/:id/read", async (req) => {
    const { read } = readBody.parse(req.body ?? {});
    return (await deps.emailService.setRead(req.params.id, read)) ?? mobileError(404, "Email non trovata.");
  });
  app.post<Item>("/api/mobile/emails/:id/draft", async (req) =>
    reader().propose(req.params.id, draftBody.parse(req.body ?? {}).text));
}
