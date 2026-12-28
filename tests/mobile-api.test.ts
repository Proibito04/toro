import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMobileRoutes } from "../src/api/mobile.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttachmentService } from "../src/services/attachment.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { LinkService } from "../src/services/link.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ProjectModeService } from "../src/services/project-mode.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function server(deps: ApiServerDeps) {
  const app = Fastify();
  app.setErrorHandler((error: { message: string; statusCode?: number }, _req, reply) => {
    void reply.code(error.statusCode ?? 400).send({ error: error.message });
  });
  registerMobileRoutes(app, deps);
  cleanup.push(() => app.close());
  const get = (url: string) => app.inject({ method: "GET", url: "/api/mobile/" + url });
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url: url === "chat" ? "/api/chat" : "/api/mobile/" + url, payload });
  return { app, get, post };
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-mobile-"));
  const database = createDatabase(path.join(dir, "test.db"));
  cleanup.push(() => {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const projectsDir = path.join(dir, "projects");
  const config = loadConfig({
    TORO_DB_PATH: path.join(dir, "test.db"), TORO_API_KEY: "fixture-key",
    TORO_PROJECTS_DIRS: projectsDir, CODEX_APP_SERVER_SOCKET: "off", CODEX_HOME: dir,
    CODEX_BRAIN_MODEL: "test-brain", CODEX_WORK_MODEL: "test-work",
  });
  const logger = createLogger("silent");
  const calls = vi.fn(async (_params: StructuredCompletionParams): Promise<unknown> => ({
    action: "respond", thought: "", tool_calls: [], reply: "Va bene.",
  }));
  const aiProvider: AiProvider = {
    name: "test",
    healthCheck: async () => ({ ok: true, details: "test" }),
    completeStructured: calls as AiProvider["completeStructured"],
  };
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const attachmentService = new AttachmentService(path.join(dir, "attachments"));
  const attentionService = new AttentionService(config, database, conversationService, aiProvider, logger);
  const importanceRules = new ImportanceRulesStore(database);
  const projectModeService = new ProjectModeService({
    config, database, codexService, conversationService, memoryService, approvalService, attachmentService, logger,
  });
  const linkService = new LinkService(database, conversationService, codexService, { projectsDirs: [projectsDir] });
  const toolRegistry = new ToolRegistry(withOperations({
    conversationService, memoryService, emailService, codexService, approvalService, projectModeService, linkService,
  }));
  const brainService = new BrainService(
    config, aiProvider, toolRegistry, conversationService, memoryService, emailService, codexService, approvalService, logger,
    linkService,
  );
  const deps = {
    config, database, logger, aiProvider, conversationService, memoryService, approvalService, emailService,
    codexService, brainService, toolRegistry, attachmentService, attentionService, projectModeService, importanceRules, linkService,
  };
  const project = (slug: string) => {
    const rootPath = path.join(projectsDir, slug);
    fs.mkdirSync(rootPath, { recursive: true });
    return codexService.registerProject({ slug, rootPath });
  };
  const alert = (name = "Studio", priority: "urgent" | "normal" = "urgent") => {
    const conversation = conversationService.getOrCreateConversation({
      title: name, source: "whatsapp", externalId: name + "@test", chatType: "group",
    });
    const { message } = conversationService.appendMessage({
      conversationId: conversation.id, content: "Controlli il preventivo?", role: "member", senderName: "Anna",
    });
    const id = attentionService.trackNotified({ conversation, message, summary: "Chiede una verifica", priority })!;
    return { conversation, message, id };
  };
  return { dir, deps, calls, project, alert, ...server(deps) };
}

describe("Android chat", () => {
  it("isolates general and project histories and sends bytes into the scoped brain and project context", async () => {
    const { project, calls, post, get, deps } = fixture();
    const alpha = project("alpha");
    project("beta");
    const requestId = randomUUID();
    const res = await post("chat", {
      text: "Controlla la schermata", projectSlug: "alpha", requestId,
      attachments: [
        { filename: "foto.png", contentType: "image/png", contentBase64: "aGk=" },
        { filename: "dati.txt", contentBase64: "dGVzdA==" },
      ],
    });
    expect(res.statusCode).toBe(200);
    const prompt = calls.mock.calls[0][0];
    expect(prompt.cwd).toBe(alpha.rootPath);
    expect(prompt.userPrompt).toContain("=== PROJECT CONTEXT ===");
    expect(prompt.userPrompt).toContain("dati.txt");
    expect(prompt.imagePaths).toHaveLength(1);
    expect(fs.readFileSync(prompt.imagePaths![0], "utf8")).toBe("hi");
    expect(deps.attachmentService.listRecent("beta")).toHaveLength(0);

    const files = (await get("projects/alpha")).json().files;
    expect(files).toHaveLength(2);
    expect(files[0]).not.toHaveProperty("path");
    const fileName = files.find((item: { kind: string }) => item.kind === "image").fileName;
    expect((await get("projects/alpha/files/" + fileName)).rawPayload.toString()).toBe("hi");
    expect((await get("projects/beta/files/" + fileName)).statusCode).toBe(404);
    expect((await get("chat?projectSlug=alpha")).json().messages[0]).toMatchObject({
      role: "user", requestId, content: "Controlla la schermata",
      attachments: [expect.stringContaining("foto.png"), expect.stringContaining("dati.txt")],
    });
    await post("chat", { requestId: randomUUID(), text: "Generale" });
    await post("chat", { requestId: randomUUID(), text: "Altro", projectSlug: "beta" });
    expect((await get("chat")).json().messages.map((m: { content: string }) => m.content)).toEqual(["Generale", "Va bene."]);
    expect((await get("chat?projectSlug=beta")).json().messages[0].content).toBe("Altro");
    const legacy = await post("chat", { text: "API", conversationKey: "test-key" });
    expect(legacy.json().reply).toBe("Va bene.");
    expect((await post("chat/clear", { projectSlug: "alpha" })).json()).toEqual({ removed: 2 });
    expect((await get("chat?projectSlug=alpha")).json().messages).toEqual([]);
    expect((await post("chat/clear", { all: true })).json()).toEqual({ removed: 4 });
    expect(deps.conversationService.getMessages(legacy.json().conversationId)).toHaveLength(2);
  });

  it("uses a stable cursor during new messages, checks receipts after restart and never repeats tools", async () => {
    const { post, get, calls, deps } = fixture();
    const requestId = randomUUID();
    for (const text of ["A", "B", "C"]) {
      await post("chat", { requestId: text === "A" ? requestId : randomUUID(), text });
    }
    const first = (await get("chat?limit=3")).json();
    expect(first.messages.map((m: { content: string }) => m.content)).toEqual(["Va bene.", "C", "Va bene."]);
    await post("chat", { requestId: randomUUID(), text: "D" });
    const restarted = server(deps);
    const second = (await restarted.get("chat?limit=3&before=" + first.nextBefore)).json();
    expect(second.messages.map((m: { content: string }) => m.content)).toEqual(["A", "Va bene.", "B"]);
    expect(second.nextBefore).toBeNull();
    expect((await restarted.get("chat/requests/" + requestId)).json().status).toBe("completed");
    expect((await restarted.post("chat", { requestId, text: "A" })).statusCode).toBe(409);
    expect(calls).toHaveBeenCalledTimes(4);
  });

  it("keeps running operations separate, refuses a concurrent clear, and records failure", async () => {
    const { project, post, get, calls } = fixture();
    project("alpha");
    const requestId = randomUUID();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    calls.mockImplementationOnce(async () => { await pending; throw new Error("offline"); });
    const work = post("chat", { requestId, text: "Uno" }).then((res) => res.statusCode);
    await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
    expect((await get("chat/requests/" + requestId)).json().status).toBe("running");
    expect((await get("chat")).json().busy).toBe(true);
    expect((await post("chat/clear")).statusCode).toBe(409);
    expect((await post("chat", { requestId: randomUUID(), text: "Due" })).statusCode).toBe(409);
    expect((await post("chat", { requestId: randomUUID(), projectSlug: "alpha", text: "Tre" })).statusCode).toBe(200);
    release();
    expect(await work).toBe(400);
    expect((await get("chat/requests/" + requestId)).json().status).toBe("failed");
    expect((await post("chat", { requestId, text: "Uno" })).statusCode).toBe(409);
  });

  it("rejects cross-scope paths, malformed uploads, unknown projects and missing mobile credentials", async () => {
    const { post, deps, calls, dir } = fixture();
    const upload = { filename: "test.txt", contentBase64: "aGk=" };
    for (const invalid of ["host", { path: "host" }, { ...upload, filename: "../test" }, { ...upload, contentBase64: "!" }]) {
      expect((await post("chat", { attachments: [upload, invalid] })).statusCode).toBe(400);
    }
    expect(deps.attachmentService.listRecent("general")).toHaveLength(0);
    expect((await post("chat", { text: "No", projectSlug: "missing" })).statusCode).toBe(404);
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside);
    fs.mkdirSync(deps.attachmentService.getBaseDir());
    fs.symlinkSync(outside, deps.attachmentService.scopeDir("general"));
    expect((await post("chat", { attachments: [upload] })).statusCode).toBe(400);
    expect(fs.readdirSync(outside)).toEqual([]);
    deps.config.TORO_API_KEY = undefined;
    expect((await post("chat", { text: "No", requestId: randomUUID() })).statusCode).toBe(401);
    expect(calls).not.toHaveBeenCalled();
    expect((await post("chat", { text: "Legacy" })).statusCode).toBe(200);
  });

  it("keeps decisions behind review even when the model requests approval", async () => {
    const { post, deps, calls } = fixture();
    const action = deps.approvalService.createPendingAction({
      actionType: "send_whatsapp_message", payload: { text: "Bozza" }, previewText: "Bozza",
    });
    const send = vi.fn();
    deps.approvalService.registerHandler("send_whatsapp_message", send);
    calls.mockResolvedValueOnce({
      action: "call_tools", thought: "", reply: "",
      tool_calls: [{ name: "approve_pending_action", arguments_json: JSON.stringify({ action_id: action.id }) }],
    });
    const res = await post("chat", { requestId: randomUUID(), text: "Leggi il messaggio" });
    expect(res.json().toolCallsExecuted).toEqual([{ name: "approve_pending_action", ok: false }]);
    expect(send).not.toHaveBeenCalled();
    expect(deps.approvalService.getAction(action.id)?.status).toBe("pending");
  });

  it("keeps files in the right context even when a project is named general", async () => {
    const { project, post, get, calls } = fixture();
    project("general");
    const attachments = [{ filename: "general.txt", contentBase64: "aGk=" }];
    expect((await post("chat", { requestId: randomUUID(), attachments })).statusCode).toBe(200);
    expect((await get("projects/general")).json().files).toEqual([]);
    await post("chat", { requestId: randomUUID(), projectSlug: "general", text: "Riassumi." });
    expect(calls.mock.calls[1][0].userPrompt).not.toContain("general.txt");
  });

  it("restores ambiguous link selections only in the conversation that asked", async () => {
    const { project, deps, post, get, calls } = fixture();
    project("demo");
    for (const source of ["whatsapp", "telegram_user"] as const) {
      deps.conversationService.getOrCreateConversation({ source, externalId: "test", title: "Gruppo", chatType: "group" });
    }
    calls.mockResolvedValueOnce({
      action: "call_tools", thought: "", reply: "",
      tool_calls: [{ name: "link_chat_to_project", arguments_json: JSON.stringify({ chat_query: "Gruppo", project_slug: "demo" }) }],
    });
    await post("chat", { requestId: randomUUID(), text: "Collega Gruppo a demo" });
    const { linkRequests } = (await get("chat")).json();
    expect(linkRequests[0].chatCandidates).toHaveLength(2);
    expect((await get("chat?projectSlug=demo")).json().linkRequests).toEqual([]);
    const choice = await post("links/" + linkRequests[0].id + "/resolve", { chat: 2 });
    expect(choice.json().status).toBe("linked");
    expect((await get("chat")).json().linkRequests).toEqual([]);
  });
});

describe("Android alerts", () => {
  it("prioritizes urgent requests, returns original context and distinguishes mute from permanent exclusion", async () => {
    const { alert, project, deps, get, post } = fixture();
    const normal = alert("Team", "normal");
    const urgent = alert("Cliente");
    const alpha = project("alpha");
    const chat = deps.conversationService;
    chat.setConversationContext(urgent.conversation.id, { context: "Il preventivo scade oggi" });
    chat.linkConversationToProject({ projectId: alpha.id, conversationId: urgent.conversation.id, autoTriage: true });
    const waiting = (await get("alerts")).json().waiting;
    expect(waiting.map((e: { id: string }) => e.id)).toEqual([urgent.id, normal.id]);
    expect(waiting[0]).toMatchObject({
      platform: "WhatsApp", senderName: "Anna", title: "Cliente", projectSlugs: ["alpha"],
    });
    const url = "alerts/" + urgent.id;
    expect((await get(url)).json()).toMatchObject({
      context: "Il preventivo scade oggi", messages: [{ id: urgent.message.id, content: urgent.message.content }],
    });

    expect((await post(url + "/snooze", { minutes: 0 })).statusCode).toBe(400);
    expect((await post(url + "/snooze", { minutes: 120 })).json().ok).toBe(true);
    expect((await get("alerts")).json().snoozed[0].id).toBe(urgent.id);
    expect((await post(url + "/unsnooze")).json().ok).toBe(true);
    expect((await post(url + "/exclude")).statusCode).toBe(400);
    const mute = (await post(url + "/mute")).json();
    expect((await get("alerts")).json().muted[0].id).toBe(mute.muteId);
    expect(chat.getMessage(urgent.message.id)).not.toBeNull();
    expect(chat.getConversationById(urgent.conversation.id)?.summary).toBe("Il preventivo scade oggi");
    expect((await post("muted/" + mute.muteId + "/unmute")).json().ok).toBe(true);
    const excluded = (await post("conversations/" + urgent.conversation.id + "/exclude", { confirm: true })).json();
    expect(excluded).toMatchObject({ deletedMessages: 1, monitoringStopped: ["alpha"] });
    expect((await get("alerts")).json().excluded[0].id).toBe(excluded.exclusionId);
    expect((await get("messages/" + urgent.message.id)).statusCode).toBe(404);
    expect(chat.getConversationById(urgent.conversation.id)?.summary).toBeNull();
    expect((await post("excluded/" + excluded.exclusionId + "/include")).json().ok).toBe(true);
    expect(chat.getMessages(urgent.conversation.id)).toEqual([]);
  });

  it("deduplicates draft proposals without sending, catches obsolete alerts and preserves reminder attribution", async () => {
    const { alert, deps, get, post } = fixture();
    const { id, conversation, message } = alert();
    const send = vi.fn();
    deps.approvalService.registerHandler("send_whatsapp_message", send);
    const url = "alerts/" + id;
    const [a, b] = await Promise.all([post(url + "/draft"), post(url + "/draft")]);
    expect(a.json().actionId).toBeTruthy();
    expect(a.json().actionId).toBe(b.json().actionId);
    expect(deps.approvalService.listPendingActions()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    deps.approvalService.rejectAction(a.json().actionId);
    const rewrite = await post(url + "/reply", { text: "Ti aggiorno tra poco." });
    expect(deps.approvalService.getAction(rewrite.json().actionId)?.previewText).toContain("Ti aggiorno tra poco.");
    const newer = deps.conversationService.appendMessage({ conversationId: conversation.id, content: "Novità?", role: "member" });
    deps.attentionService.trackNotified({ conversation, message: newer.message, summary: "Chiede novità" });
    expect((await post(url + "/dismiss", { messageId: message.id })).statusCode).toBe(409);
    const reminder = (await post(url + "/reminder", { messageId: newer.message.id })).json().reminder;
    expect(reminder.sourceMessageId).toBe(newer.message.id);
    expect((await get("messages/" + reminder.sourceMessageId)).json().content).toBe("Novità?");
    expect((await post(url + "/reminder")).statusCode).toBe(410);
    expect((await get("alerts")).json().waiting).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a reply if an alert was resolved during the AI call", async () => {
    const { alert, deps, post, calls } = fixture();
    const { id } = alert();
    calls.mockImplementationOnce(async () => {
      deps.attentionService.dismiss(id);
      return { reply: "A breve" };
    });
    expect((await post("alerts/" + id + "/draft")).statusCode).toBe(410);
    expect(deps.approvalService.listPendingActions()).toHaveLength(0);
  });

  it("shares the draft with Telegram and prevents a second send after the other client confirms", async () => {
    const { alert, post, deps } = fixture();
    const { id, message, conversation } = alert();
    const actions = deps.approvalService;
    const send = vi.fn(async () => ({ sent: true }));
    actions.registerHandler("send_whatsapp_message", send);
    const url = "alerts/" + id + "/draft";
    const created = (await post(url)).json();
    const telegram = actions.prepareAlertReply(message.id, {
      sourceConversationId: conversation.id, actionType: "send_whatsapp_message",
      payload: { jid: conversation.externalId, text: "Verifico" }, previewText: "Verifico",
    });
    expect(telegram?.id).toBe(created.actionId);
    await actions.approveAction(telegram!.id);
    expect((await post(url)).statusCode).toBe(409);
    await actions.approveAction(created.actionId);
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("Android reminders and overview", () => {
  it("parses Italian multiline entries once and binds categories to the selected project", async () => {
    const { deps, project, post, get } = fixture();
    const alpha = project("alpha");
    const requestId = randomUUID();
    const text = "Controllare il preventivo domani alle 15 #lavoro #Lavoro\n\nAggiornare Anna #studio";
    const payload = { requestId, projectSlug: "alpha", text };
    const created = (await post("reminders/quick", payload)).json().reminders;
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({
      title: "Controllare il preventivo", categories: ["Alpha", "Lavoro"], projectId: alpha.id,
    });
    expect(new Date(created[0].dueAt).getHours()).toBe(15);
    expect((await post("reminders/parse", { text: "Verifica domani alle 15" })).json().dueAt).toBe(created[0].dueAt);
    expect((await get("reminders/requests/" + requestId)).json().status).toBe("completed");
    expect((await post("reminders/quick", payload)).statusCode).toBe(409);
    expect(deps.memoryService.reminders.list()).toHaveLength(2);
  });

  it("undoes recurring completion with the same calendar link and rejects changed occurrences", async () => {
    const { deps, post } = fixture();
    const reminders = deps.memoryService.reminders;
    const first = reminders.create({ title: "Revisione", dueAt: new Date().toISOString(), recurrence: "daily" });
    deps.database.sqlite.prepare("UPDATE reminders SET task_href = '/test/task.ics' WHERE id = ?").run(first.id);
    const change = "reminders/" + first.id + "/complete";
    const done = (await post(change, { updatedAt: first.updatedAt })).json();
    const url = "reminders/" + first.id + "/undo-complete";
    const undone = await post(url, { nextReminderId: done.nextReminder!.id, updatedAt: done.completed.updatedAt });
    expect(undone.json()).toMatchObject({ status: "pending", taskHref: "/test/task.ics" });
    expect(reminders.require(done.nextReminder!.id)).toMatchObject({ status: "cancelled", taskHref: null });
    const second = (await post(change, { updatedAt: undone.json().updatedAt })).json();
    reminders.update(second.nextReminder!.id, { notes: "Modificato altrove" });
    const conflict = await post(url, { nextReminderId: second.nextReminder!.id, updatedAt: second.completed.updatedAt });
    expect(conflict.statusCode).toBe(409);
    expect(reminders.require(second.nextReminder!.id).status).toBe("pending");
    expect(reminders.require(first.id).status).toBe("done");
  });

  it("undoes a reopen without advancing the recurrence or accepting stale calendar edits", async () => {
    const { deps, post } = fixture();
    const reminders = deps.memoryService.reminders;
    const item = reminders.create({ title: "Budget", recurrence: "monthly", dueAt: new Date().toISOString() });
    const base = "reminders/" + item.id;
    const done = (await post(base + "/complete", { updatedAt: item.updatedAt })).json();
    expect((await post(base + "/complete", { updatedAt: item.updatedAt })).statusCode).toBe(409);
    const reopened = (await post(base + "/reopen", { updatedAt: done.completed.updatedAt })).json();
    const payload = { updatedAt: reopened.updatedAt };
    const undo = await post(base + "/undo-reopen", payload);
    expect(undo.json()).toMatchObject({ status: "done", completedAt: done.completed.completedAt });
    expect((await post(base + "/undo-reopen", payload)).statusCode).toBe(409);
    expect(reminders.list({ status: "open" }).map((row) => row.id)).toEqual([done.nextReminder.id]);
  });

  it("reads actual models and tools, changes rules, discovers local projects and composes a briefing", async () => {
    const { dir, deps, get, post } = fixture();
    fs.mkdirSync(path.join(dir, "projects", "demo"), { recursive: true });
    expect((await get("projects")).json()[0].registered).toBe(false);
    expect((await post("projects/resolve", { query: "demo" })).json().status).toBe("found");
    expect((await get("projects")).json()[0].registered).toBe(true);
    const models = (await get("models")).json();
    expect(models.brainModel).toBe("test-brain");
    expect(models.tools).toContain("save_memory");
    expect((await post("rules", { rules: "Segnala gli esami" })).json().isCustom).toBe(true);
    expect((await get("rules")).json().rules).toBe("Segnala gli esami");
    expect((await post("rules", { rules: null })).json().isCustom).toBe(false);
    deps.memoryService.createGoal({ title: "Rilascio" });
    deps.memoryService.reminders.create({ title: "Compilare" });
    const briefing = (await get("briefing")).json();
    expect(briefing).toMatchObject({ goals: [{ title: "Rilascio" }], reminders: [{ title: "Compilare" }], emails: [], sessions: [] });

    const jobs = (await get("jobs")).json();
    expect(jobs).toEqual({ active: [], recent: [], pendingTriageWindows: [] });

    const links = (await get("links")).json();
    expect(Array.isArray(links)).toBe(true);
  });
});

it("drains mobile event streams during daemon shutdown", async () => {
  const { app } = fixture();
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(base + "/api/mobile/events", { signal: AbortSignal.timeout(5000) });
  const reader = response.body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: connected");
    await app.close();
    expect((await reader.read()).done).toBe(true);
  } finally { await reader.cancel(); }
});
