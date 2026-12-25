import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { simpleParser, type ParsedMail } from "mailparser";
import nodemailer from "nodemailer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttachmentService } from "../src/services/attachment.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { formatJobsReport } from "../src/services/job-tracker.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const draft = { accountSlug: "work", to: "alice@example.test", subject: "Report", text: "See attached." };
const bytes = Buffer.from([0, 1, 255, 254, 128, 13, 10]);
const upload = { filename: "data.bin", contentBase64: bytes.toString("base64"), contentType: "application/octet-stream" };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-mail-"));
  const config = loadConfig({ TORO_DB_PATH: path.join(dir, "test.db"), TORO_API_KEY: "" });
  const db = createDatabase(config.resolvedDbPath);
  const stored = new AttachmentService(path.join(dir, "attachments"));
  const logger = createLogger("silent");
  const approvalService = new ApprovalService(db);
  const emailService = new EmailService(db, approvalService, logger);
  emailService.addAccount({
    slug: "work", emailAddress: "user@example.test", username: "user", password: "fixture",
    imapHost: "imap.example.test", smtpHost: "smtp.example.test",
  });
  const conversationService = new ConversationService(db);
  const memoryService = new MemoryService(db);
  const codexService = new CodexService(db, conversationService, config, logger);
  const services = { emailService, approvalService, conversationService, memoryService, codexService };
  const toolRegistry = new ToolRegistry(withOperations(services));
  const aiProvider: AiProvider = { name: "test", healthCheck: vi.fn(), completeStructured: vi.fn() };
  const brainService = new BrainService(
    config, aiProvider, toolRegistry, conversationService, memoryService, emailService, codexService, approvalService, logger
  );
  const app = createApiServer(withOperations({ config, logger, aiProvider, brainService, toolRegistry, ...services }));

  // Exercise the real transport adapter and MIME encoder entirely offline.
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const messages: ParsedMail[] = [];
  const sendMail = vi.fn(async (options: nodemailer.SendMailOptions) => {
    const info = await stream.sendMail(options);
    messages.push(await simpleParser(info.message));
    return info;
  });
  vi.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail } as never);
  const storedFiles = () => db.sqlite.prepare("SELECT position FROM pending_email_attachments").all();
  return { dir, db, stored, app, messages, sendMail, storedFiles, ...services };
}

describe("outgoing email attachments", () => {
  let s: ReturnType<typeof setup>;

  beforeEach(() => { s = setup(); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await s.app.close();
    s.db.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it("snapshots stored and uploaded files for REST approval without returning their contents", async () => {
    const file = s.stored.save({ scope: "general", fileName: "report.txt", data: Buffer.from("version 1") });
    const response = await s.app.inject({
      method: "POST", url: "/api/email/send",
      payload: { ...draft, cc: "bob@example.test", inReplyTo: "<123@example.test>", attachments: [
        { path: file.path, filename: "report.txt" }, upload,
      ] },
    });
    expect(response.statusCode).toBe(200);
    const pending = response.json();
    expect(pending).toMatchObject({ status: "pending", requestedBy: "api" });
    expect(formatJobsReport({ active: [], recent: [], pendingActions: [pending] })).toContain("2 attachments");
    expect(pending.previewText).toContain("report.txt (9 bytes)");
    expect(pending.previewText).toContain("data.bin (7 bytes)");
    expect(response.body).not.toContain(upload.contentBase64);
    expect(response.body).not.toContain(file.path);
    expect(s.sendMail).not.toHaveBeenCalled();
    expect(s.storedFiles()).toHaveLength(2);

    fs.writeFileSync(file.path, "version 2");
    const approve = () => s.app.inject({ method: "POST", url: `/api/actions/${pending.id}/approve` });
    const approved = await approve();
    expect(approved.json().executed).toBe(true);
    expect(approved.body).not.toContain(upload.contentBase64);
    expect((await approve()).json().executed).toBe(false);
    expect(s.sendMail).toHaveBeenCalledOnce();
    expect(s.storedFiles()).toHaveLength(0);
    expect(s.messages[0].inReplyTo).toBe("<123@example.test>");
    expect(s.messages[0].cc).toMatchObject({ text: "bob@example.test" });
    expect(s.messages[0].attachments).toMatchObject([
      { filename: "report.txt", contentType: "text/plain", content: Buffer.from("version 1") },
      { filename: upload.filename, contentType: upload.contentType, content: bytes },
    ]);
  });

  it("sends a confirmed upload above the default HTTP body limit immediately", async () => {
    const data = Buffer.alloc(1024 * 1024, 0xab);
    const response = await s.app.inject({
      method: "POST", url: "/api/email/send",
      payload: { ...draft, confirmed: true, attachments: [
        { filename: "export.dat", contentType: "application/pdf", contentBase64: data.toString("base64") },
      ] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().messageId).toBeTruthy();
    expect(s.approvalService.listPendingActions()).toHaveLength(0);
    expect(s.storedFiles()).toHaveLength(0);
    const [file] = s.messages[0].attachments;
    expect(file.contentType).toBe("application/pdf");
    expect(file.content.equals(data)).toBe(true);
  });

  it("advertises attachments and requires approval over HTTP MCP and the unified tool API", async () => {
    const file = s.stored.save({ scope: "general", fileName: "notes.txt", data: Buffer.from("notes") });
    const name = "propose_send_email";
    const args = {
      account_slug: draft.accountSlug, to: draft.to, subject: draft.subject, text: draft.text,
      attachments: [file.path, { filename: "data.bin", content_base64: upload.contentBase64, content_type: "application/pdf" }],
    };
    const mcp = async (method: string, params: object) => {
      const res = await s.app.inject({
        method: "POST", url: "/mcp", headers: { accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method, params },
      });
      expect(res.statusCode).toBe(200);
      const line = res.body.split("\n").find((line) => line.startsWith("data:"))!;
      return JSON.parse(line.slice(5)).result;
    };
    const tools = (await mcp("tools/list", {})).tools;
    const tool = tools.find((t: { name: string }) => t.name === name);
    expect(tool.inputSchema.properties.attachments.type).toBe("array");
    const result = await mcp("tools/call", { name, arguments: args });
    const proposal = JSON.parse(result.content[0].text);
    expect(proposal.status).toBe("pending_confirmation");
    expect(proposal.preview).toContain(file.fileName);
    expect(proposal.preview).toContain("data.bin");
    expect(s.sendMail).not.toHaveBeenCalled();
    // The client that proposed the email cannot approve it: Edoardo does, in Telegram or the app
    expect(tools.map((t: { name: string }) => t.name)).not.toContain("approve_pending_action");
    const selfApproved = await s.app.inject({
      method: "POST", url: "/api/tools/approve_pending_action", payload: { action_id: proposal.actionId },
    });
    expect(selfApproved.statusCode).toBe(400);
    expect(s.sendMail).not.toHaveBeenCalled();
    const approved = await s.app.inject({ method: "POST", url: `/api/actions/${proposal.actionId}/approve` });
    expect(approved.json().executed).toBe(true);
    expect(s.messages[0].attachments).toMatchObject([
      { filename: file.fileName, content: Buffer.from("notes") },
      { filename: "data.bin", content: bytes, contentType: "application/pdf" },
    ]);

    const url = "/api/tools/propose_send_email";
    const spec = (await s.app.inject("/openapi.json")).json();
    const schema = spec.paths[url].post.requestBody.content["application/json"].schema;
    expect(schema.properties.attachments.maxItems).toBe(10);
    expect(schema.properties.attachments.items.anyOf).toContainEqual(
      expect.objectContaining({ type: "object", required: ["filename", "content_base64"] })
    );
    const largeUpload = { filename: "file.bin", content_base64: Buffer.alloc(1024 * 1024).toString("base64") };
    const response = await s.app.inject({
      method: "POST", url, payload: { ...args, attachments: [largeUpload] },
    });
    expect(response.json().data.status).toBe("pending_confirmation");
    expect(response.body.length).toBeLessThan(4096);
    const unrelated = await s.app.inject({ method: "POST", url: "/api/tools/list_emails", payload: largeUpload });
    expect(unrelated.statusCode).toBe(413);
    expect(s.sendMail).toHaveBeenCalledOnce();
    const bad = await mcp("tools/call", { name, arguments: { ...args, attachments: ["https://example.test/"] } });
    expect(bad.isError).toBe(true);
    expect(s.approvalService.listPendingActions()).toHaveLength(1);
  });

  it("rejects malformed, oversized and unsafe inputs before queueing or sending", async () => {
    const file = s.stored.save({ scope: "general", fileName: "large.pdf", data: Buffer.alloc(0) });
    fs.truncateSync(file.path, 15 * 1024 * 1024);
    const link = path.join(s.stored.scopeDir("general"), "link");
    fs.symlinkSync(s.db.sqlite.name, link);
    for (const attachments of [
      [s.db.sqlite.name], [link], [s.stored.scopeDir("general")], [file.path + ".missing"],
      ["https://example.test/file"], [{ ...upload, path: file.path }], [{ ...upload, filename: "../file" }],
      [{ ...upload, contentType: "text/plain\r\nX-Test: value" }], [{ ...upload, contentBase64: "%%%!" }],
      Array(11).fill(upload), [upload, file.path],
    ]) {
      for (const confirmed of [false, true]) {
        const res = await s.app.inject({ method: "POST", url: "/api/email/send", payload: { ...draft, confirmed, attachments } });
        expect(res.statusCode).toBe(400);
        expect(res.body).not.toContain(upload.contentBase64);
      }
    }
    expect(s.sendMail).not.toHaveBeenCalled();
    expect(s.approvalService.listPendingActions()).toHaveLength(0);
    expect(s.storedFiles()).toHaveLength(0);
  });

  it("cleans up rejected, expired and failed proposals and refuses incomplete sends", async () => {
    const propose = () => s.emailService.proposeSendEmail({ ...draft, attachments: [upload, upload] });
    s.approvalService.rejectAction(propose().id);
    expect(s.storedFiles()).toHaveLength(0);
    s.approvalService.expireStaleActions(propose().expiresAt);
    expect(s.storedFiles()).toHaveLength(0);
    const pending = propose();
    s.db.sqlite.prepare("DELETE FROM pending_email_attachments WHERE position = 1").run();
    const result = await s.approvalService.approveAction(pending.id);
    expect(result.executed).toBe(false);
    expect(result.error).toContain("Missing pending email attachments");
    expect(s.storedFiles()).toHaveLength(0);
    expect(s.sendMail).not.toHaveBeenCalled();
  });
});
