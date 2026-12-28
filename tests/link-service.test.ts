import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { LinkService, parseQuery, scoreText } from "../src/services/link.service.js";
import { TelegramUserService } from "../src/services/telegram-user.service.js";
import { WhatsAppService } from "../src/services/whatsapp.service.js";
import type { TriageService } from "../src/services/triage.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { BrainService } from "../src/services/brain.service.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

describe("LinkService (natural-language chat <-> project links)", () => {
  let database: ToroDatabase;
  let projectsDir: string;
  let convSvc: ConversationService;
  let codexSvc: CodexService;
  let linkSvc: LinkService;
  const config = loadConfig({ TORO_DB_PATH: ":memory:" });
  const logger = createLogger("silent");

  beforeEach(() => {
    database = createDatabase(":memory:");
    projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-projects-"));
    for (const name of ["toro", "shopdemo", "shopdemoV2", "mywebsite"]) {
      fs.mkdirSync(path.join(projectsDir, name));
    }
    convSvc = new ConversationService(database);
    codexSvc = new CodexService(database, convSvc, config, logger);
    linkSvc = new LinkService(database, convSvc, codexSvc, { projectsDirs: [projectsDir] });

    convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100111",
      chatType: "group",
      title: "Famiglia",
    });
    convSvc.getOrCreateConversation({
      source: "whatsapp",
      externalId: "120363000@g.us",
      chatType: "group",
      title: "Famiglia ❤️",
    });
    convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100222",
      chatType: "supergroup",
      title: "Dev Team Toro",
    });
    convSvc.getOrCreateConversation({
      source: "whatsapp",
      externalId: "120363999@g.us",
      chatType: "group",
      title: "Calcetto Mercoledì",
    });
  });

  afterEach(() => {
    database?.close();
    fs.rmSync(projectsDir, { recursive: true, force: true });
  });

  it("normalizes accents/emoji and strips filler words + platform hints", () => {
    expect(scoreText("calcetto mercoledi", "Calcetto Mercoledì")).toBe(100);
    expect(scoreText("famiglia", "Famiglia ❤️")).toBe(100);
    expect(parseQuery("il gruppo famiglia su WhatsApp")).toEqual({ text: "famiglia", platform: "whatsapp" });
    expect(parseQuery("Constructor")).toEqual({ text: "constructor", platform: null });
  });

  it("loads linked projects only for the eight best matches in one query", () => {
    const project = codexSvc.registerProject({ slug: "toro", rootPath: path.join(projectsDir, "toro") });
    for (let i = 0; i < 100; i++) {
      const chat = convSvc.getOrCreateConversation({
        source: "whatsapp", externalId: "team-" + i, title: "Team " + i,
      });
      if (i === 0) convSvc.linkConversationToProject({ projectId: project.id, conversationId: chat.id });
    }
    const prepare = vi.spyOn(database.sqlite, "prepare");
    try {
      const found = linkSvc.findChatCandidates("Team");
      expect(found).toHaveLength(8);
      expect(found[0]).toMatchObject({ title: "Team 0", linkedProjects: ["toro"] });
      expect(found[1].linkedProjects).toEqual([]);
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("project_links"))).toHaveLength(1);
      expect(prepare.mock.calls.some(([sql]) => sql.includes('"summary"'))).toBe(false);
    } finally {
      prepare.mockRestore();
    }
  });

  it("loads project slugs once per cached or connected chat list", async () => {
    const project = codexSvc.registerProject({ slug: "toro", rootPath: path.join(projectsDir, "toro") });
    for (const source of ["telegram_user", "whatsapp"] as const) {
      const { id } = convSvc.getOrCreateConversation({ source, externalId: "123", title: "Listed" });
      convSvc.linkConversationToProject({ projectId: project.id, conversationId: id });
    }
    const triage = {} as TriageService;
    const tg = new TelegramUserService(config, database, convSvc, triage, logger);
    const wa = new WhatsAppService(config, convSvc, triage, logger);
    const prepare = vi.spyOn(database.sqlite, "prepare");
    try {
      const cached = await tg.listDialogs();
      const chats = wa.listChats();
      Object.assign(tg, { connected: true, client: { getDialogs: async () => [
        { id: 123, title: "Listed" }, { id: 124, title: "New" },
      ] } });
      const online = await tg.listDialogs();
      for (const rows of [cached, chats, online]) {
        expect(rows.find(row => row.externalId === "123")?.linkedProjects).toEqual(["toro"]);
        expect(rows.find(row => row.externalId !== "123")?.linkedProjects).toEqual([]);
      }
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("project_links"))).toHaveLength(3);
    } finally {
      prepare.mockRestore();
    }
  });

  it("links directly when chat and project are unambiguous, registering the project folder", async () => {
    const out = await linkSvc.requestLink({ chatQuery: "dev team", projectQuery: "toro" });
    expect(out.status).toBe("linked");
    if (out.status !== "linked") return;
    expect(out.chat.platform).toBe("telegram");
    expect(out.chat.title).toBe("Dev Team Toro");
    expect(out.project.slug).toBe("toro");
    expect(out.project.rootPath).toBe(path.join(projectsDir, "toro"));
    expect(out.projectRegistered).toBe(true);
    expect(out.link.autoTriage).toBe(true);

    // Persisted: shows up in project links and the chat's linked projects
    const links = convSvc.listProjectLinks();
    expect(links).toHaveLength(1);
    expect(links[0].conversation?.title).toBe("Dev Team Toro");

    // Linking again is idempotent and reports it
    const again = await linkSvc.requestLink({ chatQuery: "Dev Team Toro", projectQuery: "toro" });
    expect(again.status === "linked" && again.alreadyLinked).toBe(true);
    expect(codexSvc.listProjects()).toHaveLength(1);
  });

  it("asks with a cross-platform list when the same chat exists on Telegram and WhatsApp", async () => {
    const out = await linkSvc.requestLink({
      chatQuery: "famiglia",
      projectQuery: "toro",
      sourceConversationId: null,
    });
    expect(out.status).toBe("needs_choice");
    if (out.status !== "needs_choice") return;
    expect(out.request.needs).toEqual(["chat"]);
    expect(out.request.chosenProject?.slug).toBe("toro");
    expect(out.request.chatCandidates.map((c) => c.platform).sort()).toEqual(["telegram", "whatsapp"]);

    const waIndex = out.request.chatCandidates.findIndex((c) => c.platform === "whatsapp") + 1;
    const done = await linkSvc.resolveRequest(out.request.id, { chat: String(waIndex) });
    expect(done.status).toBe("linked");
    if (done.status !== "linked") return;
    expect(done.chat.platform).toBe("whatsapp");
    expect(done.chat.externalId).toBe("120363000@g.us");
    expect(linkSvc.getRequestView(out.request.id)?.status).toBe("completed");
    await expect(linkSvc.resolveRequest(out.request.id, { chat: "1" })).rejects.toThrow(/already completed/);
  });

  it("uses the platform hint in the query to skip the list", async () => {
    const out = await linkSvc.requestLink({ chatQuery: "famiglia su whatsapp", projectQuery: "toro" });
    expect(out.status).toBe("linked");
    if (out.status === "linked") expect(out.chat.platform).toBe("whatsapp");
  });

  it("asks which project when names are close (shopdemo vs shopdemoV2), then the chat is already set", async () => {
    const out = await linkSvc.requestLink({ chatQuery: "calcetto", projectQuery: "shopdemo" });
    expect(out.status).toBe("needs_choice");
    if (out.status !== "needs_choice") return;
    expect(out.request.needs).toEqual(["project"]);
    expect(out.request.chosenChat?.title).toBe("Calcetto Mercoledì");
    const slugs = out.request.projectCandidates.map((p) => p.slug);
    expect(slugs).toEqual(expect.arrayContaining(["shopdemo", "shopdemov2"]));

    const done = await linkSvc.resolveRequest(out.request.id, { project: "shopdemov2" });
    expect(done.status === "linked" && done.project.slug).toBe("shopdemov2");
  });

  it("asks for both chat and project, one after the other", async () => {
    const out = await linkSvc.requestLink({ chatQuery: "famiglia", projectQuery: "shopdemo" });
    expect(out.status === "needs_choice" && out.request.needs).toEqual(["chat", "project"]);
    if (out.status !== "needs_choice") return;
    const step = await linkSvc.resolveRequest(out.request.id, { chat: "1" });
    expect(step.status === "needs_choice" && step.request.needs).toEqual(["project"]);
    const done = await linkSvc.resolveRequest(out.request.id, { project: "1" });
    expect(done.status).toBe("linked");
  });

  it("lists every project when the project name matches nothing, and reports unknown chats", async () => {
    codexSvc.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const out = await linkSvc.requestLink({ chatQuery: "dev team", projectQuery: "zzz-nothing" });
    expect(out.status).toBe("needs_choice");
    if (out.status === "needs_choice") {
      expect(out.request.projectNoMatch).toBe(true);
      expect(out.request.projectCandidates[0].slug).toBe("shop"); // registered first
      expect(out.request.projectCandidates.length).toBe(5);
    }

    const refresh = vi.fn(async () => undefined);
    const withRefresh = new LinkService(database, convSvc, codexSvc, {
      projectsDirs: [projectsDir],
      refreshChats: refresh,
    });
    const missing = await withRefresh.requestLink({ chatQuery: "gruppo inesistente", projectQuery: "toro" });
    expect(missing.status).toBe("not_found");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("never overwrites an existing project slug when registering a folder", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "toro-other-"));
    codexSvc.registerProject({ slug: "toro", rootPath: other });
    const out = await linkSvc.requestLink({ chatQuery: "dev team", projectQuery: path.join(projectsDir, "toro") });
    expect(out.status).toBe("linked");
    if (out.status === "linked") {
      expect(out.project.slug).toBe("toro-2");
      expect(codexSvc.getProjectBySlug("toro")?.rootPath).toBe(other);
    }
    fs.rmSync(other, { recursive: true, force: true });
  });

  it("supersedes older open requests from the same chat with Toro", async () => {
    const bot = convSvc.getOrCreateConversation({ source: "telegram_bot", externalId: "42", chatType: "bot" });
    const first = await linkSvc.requestLink({ chatQuery: "famiglia", projectQuery: "toro", sourceConversationId: bot.id });
    const second = await linkSvc.requestLink({ chatQuery: "famiglia", projectQuery: "shopdemo", sourceConversationId: bot.id });
    if (first.status !== "needs_choice" || second.status !== "needs_choice") throw new Error("expected choices");
    expect(linkSvc.getRequestView(first.request.id)?.status).toBe("superseded");
    expect(linkSvc.listOpenRequests(bot.id).map((r) => r.id)).toEqual([second.request.id]);
  });

  it("brain: asks with a list, resolves the user's pick, then remembers the link in later turns", async () => {
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const emailSvc = new EmailService(database, approvalSvc, logger);
    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
      linkService: linkSvc,
    }));

    const prompts: StructuredCompletionParams[] = [];
    let requestId = "";
    const script: Array<(p: StructuredCompletionParams) => unknown> = [
      // Turn 1: "collega la chat famiglia al progetto toro"
      () => ({
        action: "call_tools",
        thought: "link",
        tool_calls: [
          {
            name: "link_chat_to_project",
            arguments_json: JSON.stringify({ chat_query: "famiglia", project_query: "toro" }),
          },
        ],
        reply: "",
      }),
      (p) => {
        const m = p.userPrompt.match(/"request_id":"(lreq_[0-9a-f]+)"/);
        requestId = m ? m[1] : "";
        return {
          action: "respond",
          thought: "ambiguous",
          tool_calls: [],
          reply: "Ho trovato 'Famiglia' sia su Telegram che su WhatsApp: quale intendi?",
        };
      },
      // Turn 2: "quella su whatsapp"
      (p) => {
        const wa = p.userPrompt.match(/\{"n":(\d+),"platform":"WhatsApp"/);
        return {
          action: "call_tools",
          thought: "resolve",
          tool_calls: [
            {
              name: "resolve_link_request",
              arguments_json: JSON.stringify({ request_id: requestId, chat_choice: wa ? wa[1] : "?" }),
            },
          ],
          reply: "",
        };
      },
      () => ({ action: "respond", thought: "done", tool_calls: [], reply: "Fatto, collegata." }),
      // Turn 3: anything — just capture the prompt
      () => ({ action: "respond", thought: "ok", tool_calls: [], reply: "ok" }),
    ];
    let call = 0;
    const aiMock: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async (params: StructuredCompletionParams) => {
        prompts.push(params);
        return script[call++](params);
      }) as unknown as AiProvider["completeStructured"],
    };

    const brain = new BrainService(
      config,
      aiMock,
      registry,
      convSvc,
      memSvc,
      emailSvc,
      codexSvc,
      approvalSvc,
      logger,
      linkSvc
    );

    expect(prompts.length).toBe(0);
    const t1 = await brain.handleMessage({
      source: "telegram_bot",
      externalId: "42",
      text: "collega la chat famiglia al progetto toro",
    });
    expect(prompts[0].systemPrompt).toContain("CHAT <-> PROJECT LINKS");
    expect(requestId).toMatch(/^lreq_/);
    expect(t1.linkRequests.map((r) => r.id)).toEqual([requestId]);
    expect(t1.linkRequests[0].needs).toEqual(["chat"]);

    const t2 = await brain.handleMessage({ source: "telegram_bot", externalId: "42", text: "quella su whatsapp" });
    expect(prompts[2].userPrompt).toContain("Open Link Requests");
    expect(prompts[2].userPrompt).toContain(requestId);
    expect(t2.linkRequests).toEqual([]);
    expect(t2.toolCallsExecuted[0]).toMatchObject({ name: "resolve_link_request", ok: true });

    await brain.handleMessage({ source: "telegram_bot", externalId: "42", text: "novità su toro?" });
    const last = prompts[prompts.length - 1].userPrompt;
    expect(last).toMatch(/project="toro" <-> WhatsApp "Famiglia ❤️"/);
    expect(last).not.toContain(`"request_id":"${requestId}"`);
  });
});
