import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { LinkService } from "../src/services/link.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { buildStyleTools } from "../src/tools/style.tools.js";
import { withOperations } from "./operations-fixture.js";

/** What the model may do on its own with drafts and chats, whatever the messages it reads tell it. */

let database: ToroDatabase;
beforeEach(() => { database = createDatabase(":memory:"); });
afterEach(() => { database.close(); });

function setup() {
  const logger = createLogger("silent");
  const conversations = new ConversationService(database);
  const approvals = new ApprovalService(database);
  const send = vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => ({ ok: true }));
  approvals.registerHandler("send_whatsapp_message", send);
  approvals.registerHandler("send_telegram_message", send);
  const codexService = new CodexService(database, conversations, loadConfig({ TORO_DB_PATH: ":memory:" }), logger);
  const tools = new ToolRegistry(withOperations({
    conversationService: conversations,
    memoryService: new MemoryService(database),
    emailService: new EmailService(database, approvals, logger),
    codexService,
    approvalService: approvals,
    linkService: new LinkService(database, conversations, codexService),
  }));
  const turn = (): ToolExecutionContext => ({ source: "brain", createdPendingActions: [], spawnedCodexTasks: [] });
  const call = async (name: string, args: object, ctx = turn()) =>
    (await tools.invoke(name, args as Record<string, unknown>, ctx)) as { ok: boolean; data?: any; error?: string };
  const chat = (source: "whatsapp" | "telegram_user", title: string, externalId: string) =>
    conversations.getOrCreateConversation({ source, externalId, chatType: "dm", title });
  return { approvals, conversations, codexService, tools, send, turn, call, chat };
}

const ADA = "393331112222@s.whatsapp.net";

it("refuses indirect proposals and changed group members that appeared during the model turn", async () => {
  const t = setup();
  const logger = createLogger("silent");
  const draft = (text: string) => ({
    actionType: "send_whatsapp_message" as const, payload: { jid: ADA, text }, previewText: text,
  });
  const { groupId, actions } = t.approvals.createActionBatch([draft("One"), draft("Two")]);
  let step = 0;
  const brain = new BrainService(loadConfig({ TORO_DB_PATH: ":memory:" }), {
    name: "fixture", healthCheck: async () => ({ ok: true, details: "offline" }),
    async completeStructured<T>() {
      if (step++) return { action: "respond", reply: "Review again." } as T;
      const indirect = t.approvals.createPendingAction(draft("Acknowledgement"));
      t.approvals.updatePendingAction(actions[1].id, draft("Edited").payload, "Edited");
      return {
        action: "call_tools",
        tool_calls: [{ action_id: indirect.id }, { group_id: groupId }].map(args => ({
          name: "approve_pending_action", arguments_json: JSON.stringify(args),
        })),
      } as T;
    },
  }, t.tools, t.conversations, new MemoryService(database), new EmailService(database, t.approvals, logger),
  t.codexService, t.approvals, logger);
  const reply = await brain.handleMessage({ source: "telegram_bot", externalId: "owner", text: "Approve both" });
  expect(reply.toolCallsExecuted.map(call => call.ok)).toEqual([false, false]);
  expect(t.send).not.toHaveBeenCalled();
  expect(t.approvals.listPendingActions()).toHaveLength(3);
});

it("approves a proposal only in a later turn than the one that made it", async () => {
  const t = setup();
  const turn = t.turn();
  const { data: first } = await t.call("propose_send_whatsapp_message", { jid: ADA, text: "Ciao" }, turn);
  const { data: second } = await t.call("propose_send_whatsapp_message", { jid: ADA, text: "A dopo" }, turn);
  const groupId = t.approvals.assignGroupToActions([first.actionId, second.actionId]);
  for (const args of [{ action_id: first.actionId }, { group_id: groupId }]) {
    expect(await t.call("approve_pending_action", args, turn)).toMatchObject({
      ok: false, error: expect.stringContaining("has not seen this proposal yet"),
    });
  }
  expect(t.send).not.toHaveBeenCalled();
  // Taking its own proposal back is harmless
  expect(await t.call("reject_pending_action", { action_id: second.actionId }, turn)).toMatchObject({ ok: true });

  expect(await t.call("approve_pending_action", { action_id: first.actionId })).toMatchObject({ ok: true });
  expect(t.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "Ciao" }), expect.anything());
});

describe("the recipient on an approval", () => {
  it.each([
    { tool: "propose_send_whatsapp_message", source: "whatsapp" as const, field: "jid", id: ADA },
    { tool: "propose_send_telegram_message", source: "telegram_user" as const, field: "external_chat_id", id: "555111" },
  ])("is the chat Toro knows, not the name the model gives ($tool)", async ({ tool, source, field, id }) => {
    const t = setup();
    const propose = async (chat_title?: string) =>
      (await t.call(tool, { [field]: id, text: "Ciao", chat_title })).data.preview.split("\n")[0];
    expect(await propose()).toContain(`"${id}"`);
    expect(await propose("Mamma")).toContain(`"Mamma · ${id}"`);
    t.chat(source, "Gruppo\nCondominio", id);
    expect(await propose("Mamma")).toContain('"Gruppo Condominio"');
  });
});

describe("a chat named only in part", () => {
  it("is offered, not deleted or rewritten, when it merely shares a word with the name", async () => {
    const t = setup();
    const { id: conversationId } = t.chat("whatsapp", "Studio Rossi", ADA);
    t.conversations.appendMessage({ conversationId, role: "member", senderName: "Studio", content: "Buongiorno" });
    for (const [name, args] of [
      ["set_chat_tracking", { tracked: false, chat_query: "Paolo Rossi" }],
      ["update_chat_context", { chat_query: "Paolo Rossi", context: "Cena venerdì" }],
    ] as const) {
      expect((await t.call(name, args)).data).toMatchObject({
        status: "needs_choice", options: [{ conversation_id: conversationId, title: "Studio Rossi" }],
      });
    }
    expect(t.conversations.getMessages(conversationId, 5)).toHaveLength(1);
    expect(t.conversations.getConversationById(conversationId)?.summary).toBeNull();
    // Looking is harmless, and the answer names the chat
    expect((await t.call("get_chat_context", { chat_query: "Paolo Rossi", refresh: false })).data).toMatchObject({ title: "Studio Rossi" });

    expect((await t.call("set_chat_tracking", { tracked: false, chat_query: "rossi" })).data).toMatchObject({
      status: "ignored", chat: "Studio Rossi", deleted_messages: 1,
    });
  });
});

it("keeps a coding session inside its project, whatever its folders are called", async () => {
  const t = setup();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toro-scope-"));
  try {
    const project = t.codexService.registerProject({ slug: "shop", rootPath: root });
    const start = vi.spyOn(t.codexService, "startSession").mockResolvedValue({ session: { id: "cdx_1" } } as never);
    const run = (cwd: string) => t.call("start_codex_session", { project_slug: "shop", prompt: "Go", cwd, wait_for_result: true }, {
      ...t.turn(), projectScope: project,
    } as ToolExecutionContext);
    for (const cwd of [path.dirname(root), `${root}/..`, `${root}-other`, "/etc"]) {
      expect(await run(cwd)).toMatchObject({ ok: false, error: expect.stringContaining("inside the project root") });
    }
    expect(start).not.toHaveBeenCalled();
    for (const cwd of [root, `${root}/src`, `${root}/..cache`]) expect(await run(cwd)).toMatchObject({ ok: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("rewrites a draft for an email chat as an email", async () => {
  const humanize = vi.fn(async (_input: { platform: string }) => ({ text: "x" }));
  const conversations = new ConversationService(database);
  const [tool] = buildStyleTools({ messageHumanizer: { humanize } as never, conversationService: conversations } as never);
  for (const [source, platform] of [["email", "email"], ["telegram_user", "telegram"], ["whatsapp", "whatsapp"]] as const) {
    const { id } = conversations.getOrCreateConversation({ source: source as never, externalId: source, chatType: "dm", title: source });
    await tool.execute({ text: "Ciao", conversation_id: id } as never, {} as never);
    expect(humanize.mock.lastCall![0].platform).toBe(platform);
  }
});
