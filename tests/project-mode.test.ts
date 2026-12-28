import { describe, expect, it, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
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
import { AttachmentService } from "../src/services/attachment.service.js";
import { ProjectModeService } from "../src/services/project-mode.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { BrainService } from "../src/services/brain.service.js";
import { formatJobsReport } from "../src/services/job-tracker.service.js";
import {
  PROJECT_MODE_BUTTONS,
  PendingAttachmentBuffer,
  buildProjectModeKeyboard,
  formatProjectInputPlaceholder,
  parseProjectModeShortcut,
} from "../src/bot/project-mode.helpers.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

function setup(tmpDir: string) {
  const projectsDir = path.join(tmpDir, "projects");
  const shopRoot = path.join(projectsDir, "shop-app");
  const otherRoot = path.join(projectsDir, "other-app");
  fs.mkdirSync(path.join(shopRoot, "src"), { recursive: true });
  fs.mkdirSync(otherRoot, { recursive: true });
  fs.writeFileSync(path.join(shopRoot, "README.md"), "# Shop App\nCheckout runs on Stripe webhooks.\n");
  fs.writeFileSync(path.join(shopRoot, "src", "checkout.ts"), "export const total = 1;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: shopRoot });
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "initial checkout");

  const argsLog = path.join(tmpDir, "codex-args.log");
  const mockCodex = path.join(tmpDir, "mock-codex.mjs");
  fs.writeFileSync(
    mockCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, stdin }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test" } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Fixed the checkout total." } }));
`,
    { mode: 0o755 }
  );

  const database = createDatabase(":memory:");
  const config = loadConfig({
    TORO_DB_PATH: ":memory:",
    TORO_PROJECTS_DIRS: projectsDir,
    CODEX_BIN: mockCodex,
    CODEX_DEFAULT_CWD: tmpDir,
  });
  const logger = createLogger("silent");
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const attachmentService = new AttachmentService(path.join(tmpDir, "attachments"));
  const projectModeService = new ProjectModeService({
    config,
    database,
    codexService,
    conversationService,
    memoryService,
    approvalService,
    attachmentService,
    logger,
  });
  const toolRegistry = new ToolRegistry(withOperations({
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
  }));

  return {
    database,
    config,
    logger,
    shopRoot,
    otherRoot,
    argsLog,
    conversationService,
    memoryService,
    approvalService,
    emailService,
    codexService,
    attachmentService,
    projectModeService,
    toolRegistry,
  };
}

describe("Telegram project mode", () => {
  let database: ToroDatabase | undefined;
  let tmpDir: string | undefined;

  afterEach(() => {
    database?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    database = undefined;
    tmpDir = undefined;
  });

  it("finds unregistered project folders by name, registers them, and persists the mode per chat", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;

    const res = s.projectModeService.resolveProject("Shop-App");
    expect(res.status).toBe("found");
    if (res.status !== "found") return;
    expect(res.newlyRegistered).toBe(true);
    expect(res.project.slug).toBe("shop-app");
    expect(res.project.rootPath).toBe(s.shopRoot);

    // Second lookup reuses the registered row
    const again = s.projectModeService.resolveProject("shop-app");
    expect(again.status === "found" && again.newlyRegistered).toBe(false);

    // Partial name with a single match also resolves; unknown names list the options
    expect(s.projectModeService.resolveProject("other").status).toBe("found");
    const missing = s.projectModeService.resolveProject("nope");
    expect(missing.status).toBe("not_found");

    expect(s.projectModeService.getActiveProject(42)).toBeNull();
    s.projectModeService.enter(42, res.project);
    expect(s.projectModeService.getActiveProject(42)?.slug).toBe("shop-app");
    expect(s.projectModeService.getActiveProject(7)).toBeNull();
    expect(s.projectModeService.exit(42)?.projectSlug).toBe("shop-app");
    expect(s.projectModeService.getActiveProject(42)).toBeNull();
  });

  it("scopes the brain to the project: context, read-only cwd, images, workers with attachments", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;

    const res = s.projectModeService.resolveProject("shop-app");
    if (res.status !== "found") throw new Error("project not resolved");
    const project = res.project;
    s.memoryService.saveMemory({
      title: "Payment provider",
      content: "We use Stripe for checkout",
      category: "project",
      projectId: project.id,
    });

    const screenshot = s.attachmentService.save({
      scope: project.slug,
      fileName: "bug screen.png",
      data: Buffer.from("fake-png"),
      mimeType: "image/png",
    });
    const spec = s.attachmentService.save({
      scope: project.slug,
      fileName: "spec.pdf",
      data: Buffer.from("%PDF-1.4"),
      mimeType: "application/pdf",
    });
    expect(screenshot.kind).toBe("image");
    expect(spec.kind).toBe("file");
    expect(path.basename(screenshot.path)).not.toContain(" ");

    // A worker on another project, to check the scope guard
    s.codexService.registerProject({ slug: "other-app", rootPath: s.otherRoot });
    const foreign = await s.codexService.startSession({ projectSlug: "other-app", prompt: "hello" });

    const captured: StructuredCompletionParams[] = [];
    let call = 0;
    const ai: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async (params: StructuredCompletionParams) => {
        captured.push(params);
        call++;
        if (call === 1) {
          return {
            action: "call_tools",
            thought: "start a worker with the screenshot and spec, and try forbidden things",
            tool_calls: [
              {
                name: "start_codex_session",
                arguments_json: JSON.stringify({
                  prompt: "Fix the checkout total shown in the screenshot",
                  attachments: [screenshot.path, spec.path],
                  wait_for_result: true,
                }),
              },
              {
                name: "start_codex_session",
                arguments_json: JSON.stringify({ project_slug: "other-app", prompt: "nope" }),
              },
              {
                name: "continue_codex_session",
                arguments_json: JSON.stringify({ session_id: foreign.session.id, prompt: "nope" }),
              },
              { name: "list_projects", arguments_json: "{}" },
              {
                name: "save_memory",
                arguments_json: JSON.stringify({ title: "Decision", content: "Totals are in cents" }),
              },
            ],
            reply: "",
          };
        }
        return {
          action: "respond",
          thought: "done",
          tool_calls: [],
          reply: "Worker fixed the checkout total.",
        };
      }) as unknown as AiProvider["completeStructured"],
    };

    const brain = new BrainService(
      s.config,
      ai,
      s.toolRegistry,
      s.conversationService,
      s.memoryService,
      s.emailService,
      s.codexService,
      s.approvalService,
      s.logger
    );

    const result = await brain.handleMessage({
      source: "telegram_bot",
      externalId: s.projectModeService.conversationExternalId(42, project.slug),
      title: `Project ${project.slug}`,
      text: "Il totale del checkout è sbagliato, guarda lo screenshot",
      attachments: [screenshot],
      projectMode: {
        project,
        buildContext: (args) => s.projectModeService.buildContext(project, args),
      },
    });

    expect(result.reply).toBe("Worker fixed the checkout total.");

    // Brain runs inside the project root and sees the screenshot
    const first = captured[0];
    expect(first.cwd).toBe(project.rootPath);
    expect(first.imagePaths).toEqual([screenshot.path]);
    expect(first.systemPrompt).toContain('PROJECT MODE for the project "shop-app"');
    expect(first.systemPrompt).not.toContain("- list_projects(");
    expect(first.systemPrompt).toContain("- start_codex_session(");
    expect(first.userPrompt).toContain("=== PROJECT CONTEXT ===");
    expect(first.userPrompt).toContain("Checkout runs on Stripe webhooks."); // README excerpt
    expect(first.userPrompt).toContain("initial checkout"); // git log
    expect(first.userPrompt).toContain("We use Stripe for checkout"); // project memory
    expect(first.userPrompt).toContain(spec.path); // earlier project files
    expect(first.userPrompt).toContain("=== ATTACHMENTS SENT WITH THE LATEST MESSAGE ===");

    // Tool outcomes: scoped worker ran, foreign project/session and list_projects refused
    const [worker, otherProject, foreignResume, listProjects, memory] = result.toolCallsExecuted;
    expect(worker.ok).toBe(true);
    expect(otherProject.ok).toBe(false);
    expect(otherProject.resultPreview).toContain("Project mode is active");
    expect(foreignResume.ok).toBe(false);
    expect(foreignResume.resultPreview).toContain("does not belong to project");
    expect(listProjects.ok).toBe(false);
    expect(memory.ok).toBe(true);
    expect(
      s.memoryService.listMemories({ projectId: project.id }).map((m) => m.title)
    ).toContain("Decision");

    // The worker got the image via --image (before --json) and both paths in its prompt
    const runs = fs
      .readFileSync(s.argsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; stdin: string });
    const shopRun = runs.find((r) => r.args.includes(project.rootPath))!;
    const imgIdx = shopRun.args.indexOf("--image");
    expect(imgIdx).toBeGreaterThan(-1);
    expect(shopRun.args[imgIdx + 1]).toBe(screenshot.path);
    expect(imgIdx).toBeLessThan(shopRun.args.indexOf("--json"));
    expect(shopRun.args.filter((a) => a === "--image")).toHaveLength(1);
    expect(shopRun.stdin).toContain("Fix the checkout total shown in the screenshot");
    expect(shopRun.stdin).toContain("=== ATTACHMENTS FROM EDOARDO ===");
    expect(shopRun.stdin).toContain(spec.path);

    // Project chat history is separate from the normal bot chat and records the attachment
    const projectConv = s.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: "42:project:shop-app",
      chatType: "bot",
      title: "x",
    });
    expect(projectConv.id).toBe(result.conversationId);
    const history = s.conversationService.getMessages(projectConv.id);
    expect(history[0].content).toContain(screenshot.path);
  });

  it("rejects missing attachment paths before starting Codex", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;
    s.codexService.registerProject({ slug: "shop-app", rootPath: s.shopRoot });

    await expect(
      s.codexService.startSession({
        projectSlug: "shop-app",
        prompt: "x",
        attachments: [path.join(tmpDir, "missing.png")],
      })
    ).rejects.toThrow("Attachment not found");
    expect(s.codexService.listSessions({ projectSlug: "shop-app" })).toHaveLength(0);
  });

  it("persists pinned banner message IDs and renders compact status headlines for the pinned bar", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;

    const res = s.projectModeService.resolveProject("shop-app");
    if (res.status !== "found") throw new Error("project not resolved");
    const project = res.project;

    s.projectModeService.enter(42, project);
    expect(s.projectModeService.getState(42)?.pinnedMessageId).toBeUndefined();

    s.projectModeService.setPinnedMessageId(42, 9876);
    expect(s.projectModeService.getState(42)?.pinnedMessageId).toBe(9876);

    // Clean git repo headline
    const cleanSnap = await s.projectModeService.getStatusSnapshot(project);
    expect(cleanSnap.git?.changedFiles).toBe(0);
    const cleanSummary = await s.projectModeService.describeForEntry(project, { snapshot: cleanSnap });
    const cleanFirstLine = cleanSummary.split("\n")[0];
    expect(cleanFirstLine).toContain("📂 **shop-app**");
    expect(cleanFirstLine).toContain("clean");
    expect(cleanSummary.split("\n")[1]).toContain("Write here what you need");
    expect(cleanSummary).not.toContain("Work in T3");

    // Dirty git repo + waiting attachments headline
    fs.writeFileSync(path.join(s.shopRoot, "src", "checkout.ts"), "export const total = 2;\n");
    const dirtySnap = await s.projectModeService.getStatusSnapshot(project, { waitingAttachments: 2 });
    expect(dirtySnap.git?.changedFiles).toBe(1);
    const dirtyHeadline = s.projectModeService.formatStatusHeadline(dirtySnap);
    expect(dirtyHeadline).toContain("1 changed");
    expect(dirtyHeadline).toContain("📎 2 files");

    // Exit returns the persisted pinnedMessageId so the bot can unpin it even after restarts
    const prev = s.projectModeService.exit(42);
    expect(prev?.pinnedMessageId).toBe(9876);
    expect(s.projectModeService.getState(42)).toBeNull();
  });

  it("shows the latest T3 work above the project details, and still works when T3 is down", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;
    const project = s.codexService.registerProject({ slug: "shop-app", rootPath: s.shopRoot });
    const listThreads = vi.fn().mockResolvedValue({
      threads: [
        { threadId: "a", title: "Login", status: "running", waitingForInput: true },
        { threadId: "b", title: "Checkout", status: "rolled_back", waitingForInput: false },
      ],
    });
    const pms = new ProjectModeService({
      ...(s.projectModeService as unknown as { deps: ConstructorParameters<typeof ProjectModeService>[0] }).deps,
      t3Service: { inUse: true, listThreads } as never,
    });
    const card = await pms.describeForEntry(project, { inTopic: true });
    expect(listThreads).toHaveBeenCalledWith({ projectSlug: "shop-app", limit: 3 });
    expect(card).toContain("- Login (needs your answer)");
    expect(card).toContain("- Checkout (rolled back)");
    expect(card.indexOf("Work in T3")).toBeLessThan(card.indexOf("Path:"));

    listThreads.mockRejectedValue(new Error("T3 is down"));
    const offline = await pms.describeForEntry(project, { inTopic: true });
    expect(offline).toContain("Path:");
    expect(offline).not.toContain("Work in T3");
  });

  it("builds persistent bottom keyboard, bounded input placeholder, shortcut parsing, and jobs header", () => {
    const shortPlaceholder = formatProjectInputPlaceholder("toro", "main");
    expect(shortPlaceholder).toBe("📂 toro (main) · /exit");
    expect(shortPlaceholder.length).toBeLessThanOrEqual(64);

    const noBranch = formatProjectInputPlaceholder("toro");
    expect(noBranch).toBe("📂 toro · /exit");

    const longBranch = formatProjectInputPlaceholder(
      "my-awesome-project",
      "feature/very-long-branch-name-that-exceeds-telegram-limit-easily"
    );
    expect(longBranch.length).toBeLessThanOrEqual(64);
    expect(longBranch).toContain("my-awesome-project");
    expect(longBranch.endsWith(" · /exit")).toBe(true);

    const longSlug = formatProjectInputPlaceholder("a".repeat(80), "main");
    expect(longSlug.length).toBeLessThanOrEqual(64);
    expect(longSlug.endsWith(" · /exit")).toBe(true);

    const kb = buildProjectModeKeyboard("toro", "main");
    expect(kb.is_persistent).toBe(true);
    expect(kb.resize_keyboard).toBe(true);
    expect(kb.input_field_placeholder).toBe("📂 toro (main) · /exit");
    expect(kb.keyboard).toHaveLength(1);
    expect(kb.keyboard[0].map((b) => (typeof b === "string" ? b : b.text))).toEqual([
      PROJECT_MODE_BUTTONS.status,
      PROJECT_MODE_BUTTONS.switchProject,
      PROJECT_MODE_BUTTONS.exit,
    ]);

    expect(parseProjectModeShortcut(PROJECT_MODE_BUTTONS.status)).toBe("status");
    expect(parseProjectModeShortcut(PROJECT_MODE_BUTTONS.switchProject)).toBe("switch");
    expect(parseProjectModeShortcut(PROJECT_MODE_BUTTONS.exit)).toBe("exit");
    expect(parseProjectModeShortcut("status")).toBeNull();
    expect(parseProjectModeShortcut("exit")).toBeNull();

    const buf = new PendingAttachmentBuffer();
    expect(buf.count(42)).toBe(0);
    buf.add(42, [
      { path: "/tmp/a.png", fileName: "a.png", kind: "image", mimeType: "image/png", sizeBytes: 10, savedAt: "" },
    ]);
    expect(buf.count(42)).toBe(1);
    buf.take(42);
    expect(buf.count(42)).toBe(0);

    const jobsText = formatJobsReport({ active: [], recent: [], activeProjectSlug: "toro" });
    expect(jobsText).toContain("📂 <b>Project mode:</b> <code>toro</code>");
  });

  it("clears one conversation's messages and FTS entries without touching other chats or memories", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;

    const normalConv = s.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: "42",
      chatType: "bot",
      title: "Toro Private Bot",
    });
    const projectConv = s.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: s.projectModeService.conversationExternalId(42, "shop-app"),
      chatType: "bot",
      title: "Project shop-app",
    });

    s.conversationService.appendMessage({
      conversationId: normalConv.id,
      role: "user",
      content: "Keep this normal chat message about groceries",
    });
    s.conversationService.appendMessage({
      conversationId: projectConv.id,
      role: "user",
      content: "Old checkout debugging thread",
    });
    s.conversationService.appendMessage({
      conversationId: projectConv.id,
      role: "assistant",
      content: "Investigated Stripe webhook timeout",
    });
    s.memoryService.saveMemory({
      title: "Keep memory",
      content: "Saved memories survive /clear",
    });

    expect(s.conversationService.getMessages(projectConv.id)).toHaveLength(2);
    expect(
      s.conversationService.searchConversations("Stripe", { conversationId: projectConv.id })
    ).toHaveLength(1);

    const removed = s.conversationService.clearConversationMessages(projectConv.id);
    expect(removed).toBe(2);
    expect(s.conversationService.getMessages(projectConv.id)).toHaveLength(0);
    expect(
      s.conversationService.searchConversations("Stripe", { conversationId: projectConv.id })
    ).toHaveLength(0);
    // Calling again on an empty conversation returns 0
    expect(s.conversationService.clearConversationMessages(projectConv.id)).toBe(0);

    // Other conversation and saved memories remain untouched
    expect(s.conversationService.getMessages(normalConv.id)).toHaveLength(1);
    expect(s.memoryService.listMemories({ limit: 10 }).map((m) => m.title)).toContain("Keep memory");
  });

  it("rejects empty slugs, does not match all projects on punctuation queries, and ignores empty-slug folders", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;
    fs.mkdirSync(path.join(tmpDir, "projects", "!!!"));

    expect(() => s.codexService.registerProject({ slug: "   ", rootPath: s.shopRoot })).toThrow(/slug is required/i);
    expect(s.projectModeService.listOptions().every((o) => o.slug.length > 0)).toBe(true);
    expect(s.projectModeService.resolveProject("")).toMatchObject({ status: "not_found" });
    expect(s.projectModeService.resolveProject("!!!")).toMatchObject({ status: "not_found" });
    expect(() => s.projectModeService.resolveProject("!!!", s.shopRoot)).toThrow(/slug is required/i);
  });

  it("blocks doc symlinks escaping the project root, bounds huge docs, and preserves git status columns", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-project-mode-"));
    const s = setup(tmpDir);
    database = s.database;
    const project = s.codexService.registerProject({ slug: "shop-app", rootPath: s.shopRoot });

    // Create a secret file outside the project root and symlink AGENTS.md to it
    const secretFile = path.join(tmpDir, "secret-token.txt");
    fs.writeFileSync(secretFile, "TOP-SECRET-TOKEN-DO-NOT-LEAK");
    fs.symlinkSync(secretFile, path.join(s.shopRoot, "AGENTS.md"));
    // Replace README.md with a >64 KiB file to verify bounded excerpt reading
    fs.writeFileSync(path.join(s.shopRoot, "README.md"), `# Huge Doc\n${"A".repeat(80_000)}`);
    // Modify tracked file to verify unstaged leading-space column in `git status --short`
    fs.writeFileSync(path.join(s.shopRoot, "src", "checkout.ts"), "export const total = 99;\n");

    const gitSnap = await s.projectModeService.getGitSnapshot(project.rootPath);
    expect(gitSnap?.status).toContain(" M src/checkout.ts");

    const ctx = await s.projectModeService.buildContext(project, { query: "docs", conversationId: "conv_1" });
    expect(ctx).not.toContain("TOP-SECRET-TOKEN-DO-NOT-LEAK");
    expect(ctx).toContain("--- README.md ---");
    expect(ctx).toContain("truncated from");
  });
});
