import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { registerDecisionRoutes } from "../src/api/decisions.routes.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { codexSessions, type CodexSessionRow } from "../src/db/schema.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { ApprovalService, actionVersion } from "../src/services/approval.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { CodexService, type CodexExecutionResult } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import { TriageService } from "../src/services/triage.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const token = "test-only-device";
const auth = { authorization: `Bearer ${token}` };
const base = "/api/mobile/decisions";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function fixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "toro-decisions-"));
  cleanup.push(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dbPath = path.join(temp, "fixture.sqlite");
  const config = loadConfig({
    TORO_DB_PATH: dbPath, TORO_API_KEY: token, CODEX_APP_SERVER_SOCKET: "off",
    CODEX_DEFAULT_CWD: temp, CODEX_BIN: path.join(temp, "mock-cli"),
  });
  const aiProvider: AiProvider = {
    name: "fixture",
    healthCheck: async () => ({ ok: true, details: "fixture" }),
    completeStructured: async (request: StructuredCompletionParams) => {
      if (request.schemaName === "chat_reply") return { reply: "Corretto. Puoi provare." } as never;
      if (request.schemaName !== "triage_decision") throw new Error("Unexpected request");
      return {
        verdict: "propose_actions", reason: "Il rilascio è bloccato.", summary: "Serve una verifica",
        needs_reply: true, reply_message_number: 1, ack_reply: "Controllo subito.",
        proposals: [{ type: "start_codex_session", title: "Controlla il login", details: "Verifica il login", use_worktree: false }],
      } as never;
    },
  };
  const logger = createLogger("silent");
  const open = () => {
    const database = createDatabase(dbPath);
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const codexService = new CodexService(database, conversationService, config, logger);
    const emailService = new EmailService(database, approvalService, logger);
    const toolRegistry = new ToolRegistry(withOperations({ conversationService, memoryService, approvalService, codexService, emailService }));
    const brainService = new BrainService(config, aiProvider, toolRegistry, conversationService, memoryService, emailService,
      codexService, approvalService, logger);
    const triageService = new TriageService(config, aiProvider, conversationService, memoryService, codexService,
      approvalService, logger, new TriageQueueStore(database, config.TRIAGE_WINDOW_MS));
    const deps = { config, logger, database, aiProvider, conversationService, memoryService, approvalService, codexService,
      emailService, toolRegistry, brainService, triageService };
    const app = createApiServer(withOperations(deps));
    if (!app.hasRoute({ method: "GET", url: base })) registerDecisionRoutes(app, deps);
    let stopped = false;
    const close = async () => {
      if (stopped) return;
      stopped = true;
      triageService.stop();
      await app.close();
      database.close();
    };
    cleanup.push(close);
    const get = (url: string) => app.inject({ method: "GET", url, headers: auth });
    const submit = (url: string, payload: object, method: "POST" | "PATCH" = "POST") =>
      app.inject({ method, url, payload, headers: auth });
    return { ...deps, app, close, get, submit };
  };
  return { ...open(), open, temp };
}

describe("Android decisions", () => {
  it("uses the actual original message, launches once, restores after restart and sends only the confirmed text", async () => {
    const t = fixture();
    expect((await t.app.inject({ method: "GET", url: base })).statusCode).toBe(401);
    const chat = t.conversationService.getOrCreateConversation({
      source: "whatsapp", externalId: "123@g.us", title: "Studio", chatType: "group",
    });
    t.conversationService.setConversationContext(chat.id, { context: "Rilascio venerdì." });
    const project = t.codexService.registerProject({ slug: "demo", rootPath: t.temp });
    const link = t.conversationService.linkConversationToProject({ projectId: project.id, conversationId: chat.id, autoTriage: true });
    const { message } = t.conversationService.appendMessage({
      conversationId: chat.id, role: "member", senderName: "Ada", content: "Controlli il login?", metadata: { mentionsMe: true },
    });
    t.triageService.enqueueMessage({ conversation: chat, message, project, link });
    await t.triageService.flushAll();
    const [proposal] = (await t.get(base)).json();
    expect(proposal).toMatchObject({
      actionType: "start_codex_session", projectSlug: "demo", sender: "Ada", channel: "whatsapp",
      originalMessage: message.content, context: "Rilascio venerdì.", priority: "urgent", text: "Verifica il login",
      summary: "Serve una verifica", reason: "Il rilascio è bloccato.", chatTitle: "Studio",
    });
    const url = base + "/" + proposal.id;
    const attack = { version: proposal.version, text: "Prova", projectSlug: "other", attachments: ["/outside"] };
    expect((await t.submit(url, attack, "PATCH")).statusCode).toBe(400);
    const draft = (await t.submit(url, { version: proposal.version, text: "Solo diagnosi." }, "PATCH")).json();
    expect(draft.version).not.toEqual(proposal.version);
    expect((await t.submit(url + "/approve", { version: proposal.version })).statusCode).toBe(409);

    let finish!: () => void;
    const start = vi.spyOn(t.codexService, "startSession").mockImplementation(async (input) => {
      const now = new Date().toISOString();
      const session: CodexSessionRow = {
        id: "cdx_fixture", projectId: project.id, cwd: t.temp, backend: "exec", codexThreadId: "fixture-thread",
        title: "Login", status: "running", sandboxMode: "read-only", useWorktree: false, worktreePath: null,
        lastPrompt: input.prompt, lastResponse: "", conversationId: null, originJson: JSON.stringify(input.origin),
        createdAt: now, updatedAt: now,
      };
      t.database.db.insert(codexSessions).values(session).run();
      input.onSessionCreated?.(session);
      return new Promise<CodexExecutionResult>((resolve) => {
        finish = () => {
          t.database.sqlite.prepare("UPDATE codex_sessions SET status='idle', last_response='OK' WHERE id=?").run(session.id);
          resolve({ session, responseText: "OK", exitCode: 0 } as CodexExecutionResult);
        };
      });
    });
    const launches = await Promise.all([1, 2].map(() => t.submit(url + "/approve", { version: draft.version })));
    expect(launches.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][0]).toMatchObject({ projectSlug: "demo", prompt: "Solo diagnosi." });
    const started = (await t.get(url)).json();
    expect(started).toMatchObject({ status: "executed", sessionId: "cdx_fixture" });
    const ackUrl = base + "/" + started.ackActionId;
    const ack = (await t.get(ackUrl)).json();
    expect(ack).toMatchObject({ phase: "ack", sessionId: started.sessionId, text: "Controllo subito.", recipient: "Studio · 123@g.us" });
    expect((await t.submit(ackUrl + "/reject", { version: ack.version })).json().status).toBe("rejected");
    finish();
    await vi.waitFor(() => expect(t.approvalService.getReplyIds(proposal.id).replyActionId).toBeDefined());

    await t.close();
    const next = t.open();
    const restored = (await next.get(url)).json();
    expect(restored).toMatchObject({ sessionId: "cdx_fixture", ackActionId: ack.id });
    expect((await next.get("/api/codex/sessions/" + restored.sessionId)).json().session.lastResponse).toBe("OK");
    const finalUrl = base + "/" + restored.replyActionId;
    const reply = (await next.get(finalUrl)).json();
    expect(reply).toMatchObject({
      phase: "reply", originalMessage: message.content, recipient: "Studio · 123@g.us", channel: "whatsapp",
      text: "Corretto. Puoi provare.", proposalId: proposal.id, sessionId: started.sessionId, attachments: [],
    });
    const send = vi.fn(async () => ({ sent: true }));
    next.approvalService.registerHandler("send_whatsapp_message", send);
    expect((await next.submit(finalUrl + "/approve", { version: reply.version, jid: "999@g.us" })).statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const confirm = { version: reply.version, text: "Il login funziona di nuovo." };
    await next.submit(finalUrl + "/approve", confirm); // client lost the response
    expect((await next.get(finalUrl)).json().status).toBe("executed");
    expect((await next.submit(finalUrl + "/approve", confirm)).statusCode).toBe(409);
    expect((await next.approvalService.approveAction(reply.id)).executed).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({ jid: "123@g.us", text: confirm.text, originalText: reply.text }, expect.anything());
  });

  it("rejects competing Telegram claims, edited and expired drafts without starting a second send", async () => {
    const t = fixture();
    const create = (ttlMinutes = 10) => t.approvalService.createPendingAction({
      actionType: "send_telegram_message", payload: { externalChatId: "4", text: "A" }, previewText: "Test", ttlMinutes,
    });
    const expired = create(-1);
    expect((await t.submit(base + "/" + expired.id + "/approve", { version: actionVersion(expired) })).statusCode).toBe(410);
    const item = create();
    const confirm = { version: actionVersion(item), text: "Confermata dal telefono" };
    const url = base + "/" + item.id;
    const send = vi.fn(async () => ({ ok: true }));
    t.approvalService.registerHandler("send_telegram_message", send);
    t.approvalService.updatePendingAction(item.id, { externalChatId: "4", text: "B" }, "Telegram");
    expect((await t.submit(url + "/approve", confirm)).statusCode).toBe(409);
    const current = (await t.get(url)).json();
    const telegram = t.approvalService.approveAction(item.id);
    expect((await t.submit(url + "/approve", { ...confirm, version: current.version })).statusCode).toBe(409);
    expect((await telegram).executed).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith({ externalChatId: "4", text: "B" }, expect.anything());
  });

  it("does not reissue a send after an uncertain channel response or expose provider details", async () => {
    const t = fixture();
    const action = t.approvalService.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid: "123@g.us", text: "Fatto." }, previewText: "WhatsApp",
    });
    const send = vi.fn(async () => { throw new Error("transport-timeout-detail"); });
    t.approvalService.registerHandler("send_whatsapp_message", send);
    const url = base + "/" + action.id;
    const confirm = { version: actionVersion(action) };
    const result = await t.submit(url + "/approve", confirm);
    expect(result.json().status).toBe("failed");
    expect(result.body).not.toContain("transport-timeout-detail");
    const state = await t.get(url);
    expect(state.json().status).toBe("failed");
    expect(state.body).not.toContain("transport-timeout-detail");
    expect((await t.submit(url + "/approve", confirm)).statusCode).toBe(409);
    expect(send).toHaveBeenCalledOnce();
  });

  it("shows that a proposed reminder repeats, also after an edit", async () => {
    const t = fixture();
    const propose = (payload: object) => t.approvalService.createPendingAction({
      actionType: "create_reminder", payload: { title: "Affitto", notes: "Bonifico", ...payload }, previewText: "TODO: Affitto",
    });
    const shown = async (id: string) => (await t.get(base + "/" + id)).json();
    const { id } = propose({ recurrence: "monthly" });
    const first = await shown(id);
    expect(first).toMatchObject({ text: "Affitto", previewText: "🔁 Ogni mese\nAffitto\nBonifico" });
    const saved = (await t.submit(base + "/" + id, { version: first.version, text: "Affitto casa" }, "PATCH")).json();
    expect(saved).toMatchObject({ text: "Affitto casa", previewText: "🔁 Ogni mese\nAffitto casa\nBonifico" });
    expect(t.approvalService.getAction(id)!.previewText).toBe("Affitto casa · 🔁 Ogni mese");
    // The same fields and the same text as before when it does not repeat
    const once = await shown(propose({ recurrence: "none" }).id);
    expect(once.previewText).toBe("Affitto\nBonifico");
    expect(Object.keys(once).sort()).toEqual(Object.keys(first).sort());
  });

  it("rolls back the entire reviewed group on a stale item and claims only selected actions", async () => {
    const t = fixture();
    const { groupId, actions } = t.approvalService.createActionBatch(["Uno", "Due", "Tre"].map((title) => ({
      actionType: "create_reminder", payload: { title }, previewText: title,
    })));
    const items = actions.map((item) => ({ id: item.id, version: actionVersion(item) }));
    const groupUrl = base + "/groups/" + groupId;
    const amend = await t.submit(base + "/" + actions[1].id, {
      version: items[1].version, text: "Aggiornato", dueAt: "2035-09-11T13:00:00Z",
    }, "PATCH");
    expect(amend.statusCode).toBe(200);
    expect((await t.submit(groupUrl + "/approve", { items })).statusCode).toBe(409);
    expect(t.memoryService.reminders.list()).toHaveLength(0);
    expect(t.approvalService.listPendingActions()).toHaveLength(3);
    items[1].version = amend.json().version;
    expect((await t.submit(groupUrl + "/approve", { items: items.slice(0, 2) })).statusCode).toBe(200);
    expect(t.memoryService.reminders.list()).toHaveLength(2);
    expect((await t.submit(groupUrl + "/reject", { items: [items[2]] })).json()[0].status).toBe("rejected");
  });

  it("shows a real email draft's attachment manifest and never accepts replacement files at review", async () => {
    const t = fixture();
    t.emailService.addAccount({
      slug: "studio", emailAddress: "example@example.test", username: "test", password: "example",
      imapHost: "imap.example.test", smtpHost: "smtp.example.test",
    });
    const mail = t.emailService.proposeSendEmail({
      accountSlug: "studio", subject: "Prova", to: "team@example.test", cc: "cc@example.test", text: "Leggi",
      attachments: [{ filename: "note.txt", contentBase64: "YWJj" }],
    });
    const url = base + "/" + mail.id;
    const shown = (await t.get(url)).json();
    expect(shown).toMatchObject({
      channel: "email", accountSlug: "studio", recipient: "team@example.test · Cc: cc@example.test",
      attachments: [{ filename: "note.txt", sizeBytes: 3 }], subject: "Prova", text: "Leggi",
    });
    expect(JSON.stringify(shown)).not.toContain("YWJj");
    expect((await t.submit(url, { version: shown.version, text: "Test", attachments: [] }, "PATCH")).statusCode).toBe(400);
    const updated = (await t.submit(url, { version: shown.version, text: "Leggi queste note" }, "PATCH")).json();
    expect(updated.attachments).toEqual(shown.attachments);
    expect(t.approvalService.getAction(mail.id)?.previewText).toContain("note.txt (3 bytes)");
  });

  it("rejects a stale local worker notification while a newer turn is active", async () => {
    const t = fixture();
    // Simulate only the subprocess boundary, retaining actual session, run, ID, signal and database handling.
    const run = vi.spyOn(t.codexService as any, "runCli");
    run.mockImplementationOnce(async (...args) => {
      const handle = args[5] as (line: string) => void;
      handle(JSON.stringify({ type: "thread.started", thread_id: "fixture-thread" }));
      return 0;
    });
    const first = await t.codexService.startSession({ prompt: "Prima" });
    const sessionId = first.session.id;
    run.mockImplementationOnce(async (...args) => {
      const signal = args[3] as AbortSignal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    });
    const worker = t.codexService.continueSession({ sessionId, prompt: "Seconda" });
    const url = "/api/mobile/sessions/" + sessionId + "/cancel";
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    const { turnId } = (await t.get("/api/codex/sessions/" + sessionId)).json();
    expect(turnId).toBeTruthy();
    expect(turnId).not.toBe(first.run.id);
    expect((await t.submit(url, {})).statusCode).toBe(400);
    expect((await t.submit(url, { turnId: first.run.id })).statusCode).toBe(409);
    expect(t.codexService.getSession(sessionId)?.status).toBe("running");
    expect((await t.submit(url, { turnId })).statusCode).toBe(200);
    expect((await worker).exitCode).not.toBe(0);
    expect((await t.submit(url, { turnId })).statusCode).toBe(409);
  });
});
