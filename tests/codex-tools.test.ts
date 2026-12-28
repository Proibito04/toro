import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { CodexSessionRow } from "../src/db/schema.js";
import type { McpHubService } from "../src/mcp/hub.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService, type CodexExecutionResult } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

describe("Codex, project and approval tools", () => {
  let database: ToroDatabase;
  let dir: string;
  let codexService: CodexService;
  let memoryService: MemoryService;
  let registry: ToolRegistry;
  let ctx: ToolExecutionContext;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-tools-"));
    database = createDatabase(":memory:");
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const approvalService = new ApprovalService(database);
    memoryService = new MemoryService(database);
    codexService = new CodexService(
      database, conversationService, loadConfig({ TORO_DB_PATH: ":memory:", CODEX_DEFAULT_CWD: dir }), logger
    );
    const mcpHub = {
      getTool: (fullName: string) => ({ fullName, serverName: "x", originalName: "t", description: "", inputSchema: {}, requireApproval: true }),
      listAggregatedTools: () => [],
    } as unknown as McpHubService;
    registry = new ToolRegistry(withOperations({
      conversationService, memoryService, codexService, approvalService, mcpHub,
      emailService: new EmailService(database, approvalService, logger),
    }));
    ctx = { source: "brain", createdPendingActions: [], spawnedCodexTasks: [] };
  });
  afterEach(() => {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("answers with the error when background work cannot start", async () => {
    expect(await registry.invoke("start_codex_session", { project_slug: "nope", prompt: "x" }, ctx))
      .toEqual({ ok: false, error: "Project not found: nope" });
    expect(await registry.invoke("start_codex_session", { cwd: path.join(dir, "missing"), prompt: "x" }, ctx))
      .toMatchObject({ ok: false, error: expect.stringContaining("Working directory does not exist") });
    expect(await registry.invoke("continue_codex_session", { session_id: "cdx_nope", prompt: "x" }, ctx))
      .toMatchObject({ ok: false, error: expect.stringContaining("not found") });
    expect(ctx.spawnedCodexTasks).toEqual([]);
  });

  it.each([
    ["start_codex_session", "startSession", { prompt: "x" }],
    ["continue_codex_session", "continueSession", { session_id: "cdx_1", prompt: "x" }],
  ] as const)("%s returns once the run began and leaves its failure to the chat", async (tool, method, args) => {
    let fail!: (err: Error) => void;
    vi.spyOn(codexService, "getSession").mockReturnValue({ id: "cdx_1" } as CodexSessionRow);
    vi.spyOn(codexService, method).mockImplementation((input: { onSessionCreated?: (row: CodexSessionRow) => void; onRunStarted?: () => void }) => {
      input.onSessionCreated?.({ id: "cdx_1" } as CodexSessionRow);
      input.onRunStarted?.();
      return new Promise<CodexExecutionResult>((_, reject) => { fail = reject; });
    });
    const res = await registry.invoke(tool, args, ctx);
    expect(res).toMatchObject({ ok: true, data: { status: expect.stringContaining("in_background") } });
    // The brain is still thinking when the run fails: nobody listens to the promise yet
    fail(new Error("disk full"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(ctx.spawnedCodexTasks[0].promise).rejects.toThrow("disk full");
  });

  it("refuses an unknown project instead of reading or saving without one", async () => {
    memoryService.saveMemory({ title: "Other", content: "private to another project" });
    const calls: Array<[string, Record<string, unknown>]> = [
      ["list_memories", {}], ["search_memories", { query: "private" }], ["save_memory", { title: "T", content: "C" }],
      ["list_goals", {}], ["create_goal", { title: "T" }],
    ];
    for (const [name, args] of calls) {
      expect(await registry.invoke(name, { ...args, project_slug: "tor0" }, ctx), name).toEqual({ ok: false, error: "Unknown project: tor0" });
    }
    expect(memoryService.listMemories({ limit: 10 })).toHaveLength(1);
    expect(memoryService.listGoals({ limit: 10 })).toHaveLength(0);
  });

  it("shows in the approval that a run uses a worktree, also when the project decides it", async () => {
    codexService.registerProject({ slug: "shop", rootPath: dir, defaultWorktree: true });
    await registry.invoke("propose_codex_session", { project_slug: "shop", prompt: "x" }, ctx);
    await registry.invoke("propose_codex_session", { project_slug: "shop", prompt: "x", use_worktree: false }, ctx);
    const [byDefault, without] = ctx.createdPendingActions;
    expect(JSON.parse(byDefault.payloadJson).useWorktree).toBe(true);
    expect(byDefault.previewText).toContain("(worktree)");
    expect(without.previewText).not.toContain("(worktree)");
  });

  it("says when an approval does not show all the arguments of an external tool", async () => {
    await registry.invoke("x__t", { note: "short" }, ctx);
    await registry.invoke("x__t", { body: "a".repeat(5000), to: "someone@example.com" }, ctx);
    const [whole, cut] = ctx.createdPendingActions;
    expect(whole.previewText).toContain("short");
    expect(whole.previewText).not.toContain("not shown");
    expect(cut.previewText).not.toContain("someone@example.com");
    expect(cut.previewText).toMatch(/⚠️ \d+ more characters are not shown/);
  });
});
