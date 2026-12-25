import { describe, expect, it, afterEach, vi } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService, type EmailTransportAdapter } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { BRAIN_STEP_JSON_SCHEMA, BrainService } from "../src/services/brain.service.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

describe("BrainService (LLM tool selection, multi-step loop & self-correction)", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("injects live inventory + tool catalog, executes multi-step tools, and self-corrects invalid args", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");

    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const adapter: EmailTransportAdapter = {
      fetchMessages: async () => [
        {
          uid: 1,
          fromAddr: "billing@vendor.com",
          toAddrs: "me@work.com",
          subject: "December Invoice #99",
          textBody: "Total due is 450 EUR by Friday.",
          sentAt: "2026-12-16T09:00:00Z",
          isRead: false,
          isFlagged: false,
        },
      ],
      sendMessage: async () => ({ messageId: "m1", accepted: ["billing@vendor.com"] }),
      testConnection: async () => ({ imapOk: true, smtpOk: true, details: "ok" }),
    };
    const emailSvc = new EmailService(database, approvalSvc, logger, adapter);
    const codexSvc = new CodexService(database, convSvc, config, logger);

    codexSvc.registerProject({ slug: "shop-app", rootPath: os.tmpdir(), description: "E-commerce app" });
    emailSvc.addAccount({
      slug: "work",
      emailAddress: "me@work.com",
      imapHost: "imap.work.com",
      smtpHost: "smtp.work.com",
      username: "me@work.com",
      password: "secret",
    });
    await emailSvc.syncAccount("work");

    const capturedPrompts: StructuredCompletionParams[] = [];
    let callNum = 0;

    const aiMock: AiProvider = {
      name: "mock-brain",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async (params: StructuredCompletionParams) => {
        capturedPrompts.push(params);
        callNum++;
        if (callNum === 1) {
          // Step 1: search email + accidentally leave out the title to test Zod self-correction!
          return {
            action: "call_tools",
            thought: "Search work emails for invoice and set a reminder",
            tool_calls: [
              {
                name: "search_emails",
                arguments_json: JSON.stringify({ query: "invoice", account_slug: "work" }),
              },
              {
                name: "create_reminder",
                arguments_json: JSON.stringify({ dueAt: "2026-12-17T08:00:00Z" }), // missing title!
              },
            ],
            reply: "",
          };
        }
        if (callNum === 2) {
          // Step 2: fix reminder with dueAt and propose reply email
          return {
            action: "call_tools",
            thought: "Fix missing title and draft reply email",
            tool_calls: [
              {
                name: "create_reminder",
                arguments_json: JSON.stringify({
                  title: "Pay vendor invoice (450 EUR)",
                  dueAt: "2026-12-17T08:00:00Z",
                }),
              },
              {
                name: "propose_send_email",
                arguments_json: JSON.stringify({
                  account_slug: "work",
                  to: "billing@vendor.com",
                  subject: "Re: December Invoice #99",
                  text: "Received, will process tomorrow.",
                }),
              },
            ],
            reply: "",
          };
        }
        return {
          action: "respond",
          thought: "All tools succeeded",
          tool_calls: [],
          reply: "Found Invoice #99 (450 EUR), set your reminder for tomorrow at 9am, and drafted the reply email for your confirmation.",
        };
      }) as unknown as AiProvider["completeStructured"],
    };

    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
    }));
    const brain = new BrainService(
      config,
      aiMock,
      registry,
      convSvc,
      memSvc,
      emailSvc,
      codexSvc,
      approvalSvc,
      logger
    );

    const res = await brain.handleMessage({
      source: "telegram_bot",
      externalId: "12345",
      text: "Check my work email for the vendor invoice, remind me tomorrow at 9am, and draft a reply",
    });

    // Verify prompt had live inventory + tool catalog
    expect(capturedPrompts[0].systemPrompt).toContain("search_emails");
    expect(capturedPrompts[0].systemPrompt).toContain("propose_send_email");
    expect(capturedPrompts[0].userPrompt).toContain('slug="shop-app"');
    expect(capturedPrompts[0].userPrompt).toContain('slug="work"');

    // Verify Zod validation error from step 1 was fed back into step 2 prompt
    expect(capturedPrompts[1].userPrompt).toContain("Invalid arguments for");
    expect(capturedPrompts[1].userPrompt).toContain("title: Required");
    expect(capturedPrompts[1].userPrompt).toContain("December Invoice #99");

    // Verify final outcomes
    expect(res.reply).toContain("Invoice #99");
    expect(res.toolCallsExecuted).toHaveLength(4);
    expect(res.pendingActions).toHaveLength(1);
    expect(res.pendingActions[0].actionType).toBe("send_email");
    expect(memSvc.reminders.list()).toHaveLength(1);
  });

  it("uses OpenAI-strict JSON schema (additionalProperties: false and all keys required)", () => {
    expect(BRAIN_STEP_JSON_SCHEMA.additionalProperties).toBe(false);
    const props = Object.keys(BRAIN_STEP_JSON_SCHEMA.properties as Record<string, unknown>);
    expect(BRAIN_STEP_JSON_SCHEMA.required).toEqual(props);
  });

  it("reads a work group by name, proposes Telegram reply + Codex task, and approves both via natural chat", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");

    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const emailSvc = new EmailService(database, approvalSvc, logger);
    const codexSvc = new CodexService(database, convSvc, config, logger);

    const sentTelegramReplies: Array<{ externalChatId: string; text: string }> = [];
    const launchedCodexRuns: Array<{ projectSlug: string; prompt: string }> = [];

    approvalSvc.registerHandler("send_telegram_message", async (payload) => {
      sentTelegramReplies.push({
        externalChatId: String(payload.externalChatId),
        text: String(payload.text),
      });
      return { sent: true };
    });
    approvalSvc.registerHandler("start_codex_session", async (payload) => {
      launchedCodexRuns.push({
        projectSlug: String(payload.projectSlug),
        prompt: String(payload.prompt),
      });
      return { started: true };
    });

    const proj = codexSvc.registerProject({
      slug: "orders-api",
      rootPath: os.tmpdir(),
      description: "Orders backend service",
    });
    const workConv = convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-1004242",
      chatType: "supergroup",
      title: "Work Group",
    });
    convSvc.linkConversationToProject({
      projectId: proj.id,
      conversationId: workConv.id,
      autoTriage: true,
    });
    convSvc.appendMessage({
      conversationId: workConv.id,
      externalMsgId: "901",
      role: "member",
      senderName: "Marco",
      content: "Heads up: /orders returns 500 on empty payload, can you fix it?",
    });

    let turnCall = 0;
    let capturedGroupId = "";
    const prompts: string[] = [];

    const aiMock: AiProvider = {
      name: "mock-conversational",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async (params: StructuredCompletionParams) => {
        prompts.push(params.userPrompt);
        turnCall++;
        if (turnCall === 1) {
          return {
            action: "call_tools",
            thought: "Read Work Group messages first",
            tool_calls: [
              {
                name: "read_telegram_chat",
                arguments_json: JSON.stringify({ chat_query: "work group", limit: 10 }),
              },
            ],
            reply: "",
          };
        }
        if (turnCall === 2) {
          return {
            action: "call_tools",
            thought: "Propose replying in Work Group and starting Codex on orders-api",
            tool_calls: [
              {
                name: "propose_send_telegram_message",
                arguments_json: JSON.stringify({
                  external_chat_id: "-1004242",
                  chat_title: "Work Group",
                  text: "Got it Marco, investigating the /orders 500 right now.",
                  reply_to_msg_id: "901",
                }),
              },
              {
                name: "propose_codex_session",
                arguments_json: JSON.stringify({
                  project_slug: "orders-api",
                  title: "Fix /orders 500 on empty payload",
                  prompt: "Investigate and fix the 500 error on /orders when payload is empty.",
                }),
              },
            ],
            reply: "",
          };
        }
        if (turnCall === 3) {
          return {
            action: "respond",
            thought: "Summarize what Marco wrote and present proposed next steps",
            tool_calls: [],
            reply:
              "Marco wrote in Work Group that /orders returns 500 on empty payload. I drafted a reply and prepared a Codex task on orders-api — approve below or just say yes!",
          };
        }
        if (turnCall === 4) {
          // Second user message: "Yes, do both" -> AI sees pending group_id in LIVE INVENTORY!
          return {
            action: "call_tools",
            thought: "User approved both proposals",
            tool_calls: [
              {
                name: "approve_pending_action",
                arguments_json: JSON.stringify({ group_id: capturedGroupId }),
              },
            ],
            reply: "",
          };
        }
        return {
          action: "respond",
          thought: "Confirm both executed",
          tool_calls: [],
          reply: "Done! Sent your reply to Work Group and launched Codex on orders-api.",
        };
      }) as unknown as AiProvider["completeStructured"],
    };

    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
    }));
    const brain = new BrainService(
      config,
      aiMock,
      registry,
      convSvc,
      memSvc,
      emailSvc,
      codexSvc,
      approvalSvc,
      logger
    );

    // Turn 1: User asks naturally to read the work group
    const turn1 = await brain.handleMessage({
      source: "telegram_bot",
      externalId: "999",
      text: "Read the message I received on the work group",
    });

    expect(prompts[0]).toContain('title="Work Group"');
    expect(turn1.pendingActions).toHaveLength(2);
    expect(turn1.pendingGroupId).toBeTruthy();
    capturedGroupId = turn1.pendingGroupId!;
    // Neither action executed yet before user confirmation
    expect(sentTelegramReplies).toHaveLength(0);
    expect(launchedCodexRuns).toHaveLength(0);

    // Turn 2: User approves conversationally without even tapping a button!
    const turn2 = await brain.handleMessage({
      source: "telegram_bot",
      externalId: "999",
      text: "Yes, do both",
    });

    expect(prompts[3]).toContain(`group_id="${capturedGroupId}"`);
    expect(sentTelegramReplies).toHaveLength(1);
    expect(sentTelegramReplies[0].text).toContain("investigating the /orders 500");
    expect(launchedCodexRuns).toHaveLength(1);
    expect(launchedCodexRuns[0].projectSlug).toBe("orders-api");
    expect(turn2.reply).toContain("Work Group");
  });

  it("handles undefined tool output, missing tool_calls, pre-aborted signals, and skips Codex session query on T3", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");
    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const emailSvc = new EmailService(database, approvalSvc, logger);
    const codexSvc = new CodexService(database, convSvc, config, logger);
    const listSessionsSpy = vi.spyOn(codexSvc, "listSessions");
    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
      t3Service: {
        inUse: true,
        describeThreads: async () => "- (none yet)",
      } as never,
    }));
    vi.spyOn(registry, "invoke").mockResolvedValueOnce({ ok: true, data: undefined });

    let call = 0;
    const aiMock: AiProvider = {
      name: "mock-edge",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => {
        call++;
        if (call === 1) {
          return {
            action: "call_tools",
            thought: "run a void tool",
            tool_calls: [{ name: "list_memories", arguments_json: "{}" }],
            reply: "",
          };
        }
        // Intentionally omit tool_calls to ensure defensive handling
        return { action: "respond", thought: "done", reply: "All set." } as never;
      }) as unknown as AiProvider["completeStructured"],
    };

    const brain = new BrainService(config, aiMock, registry, convSvc, memSvc, emailSvc, codexSvc, approvalSvc, logger);

    // Pre-aborted signal must fail fast without appending messages or calling AI
    await expect(
      brain.handleMessage({ source: "api", externalId: "aborted", text: "never run", signal: AbortSignal.abort() })
    ).rejects.toThrow("Request cancelled.");
    expect(aiMock.completeStructured).not.toHaveBeenCalled();
    expect(convSvc.listConversations({ source: "api" })).toHaveLength(0);

    // Undefined tool return + omitted tool_calls succeed cleanly; T3 mode skips Codex listSessions query
    const res = await brain.handleMessage({ source: "api", externalId: "ok-edge", text: "check" });
    expect(res.reply).toBe("All set.");
    expect(res.toolCallsExecuted[0]).toMatchObject({ name: "list_memories", ok: true, resultPreview: "null" });
    expect(listSessionsSpy).not.toHaveBeenCalled();
    for (const invalid of [null, {}, { action: "call_tools", tool_calls: [] }, { action: "respond", reply: 42 }]) {
      vi.mocked(aiMock.completeStructured).mockResolvedValueOnce(invalid);
      await expect(brain.handleMessage({ source: "api", externalId: "bad", text: "check" }))
        .rejects.toThrow(/invalid.*response/i);
    }
  });
});
