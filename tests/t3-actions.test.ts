import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ProjectService } from "../src/services/project.service.js";
import { createT3Service } from "../src/services/t3/t3.service.js";

const input = { title: "Test", message: "Hello", clientRequestId: "retry", origin: "test" };
const run = { threadId: "t", link: "t3://t", runId: "r", status: "running" };

describe("T3 thread actions", () => {
  let db: ToroDatabase;
  function setup() {
    db = createDatabase(":memory:");
    const projects = new ProjectService(db, "read-only");
    projects.registerProject({ slug: "demo", rootPath: process.cwd() });
    const service = createT3Service(loadConfig({ TORO_DB_PATH: ":memory:", T3_URL: "http://localhost:3773" }), projects, {
      sessionFile: "/dev/null", fetchImpl: async () => { throw new Error("Unexpected network request"); },
    })!;
    const call = vi.spyOn(service.client, "callTool").mockRejectedValue(new Error("Unexpected tool"));
    return { service, call };
  }

  afterEach(() => db.close());

  it("replays the same scratch launch and reports the thread on each success", async () => {
    const { service, call } = setup();
    service.onThreadStarted = vi.fn();
    call.mockResolvedValue({ ...run, projectId: "scratch" });
    for (let i = 0; i < 2; i++) expect(await service.startThread(input)).toEqual(run);
    const args = { scratch: true, title: "Test", message: "Hello", clientRequestId: "retry", runtimeMode: "full-access" };
    expect(call.mock.calls).toEqual([["t3_thread_launch", args], ["t3_thread_launch", args]]);
    expect(service.onThreadStarted).toHaveBeenCalledTimes(2);
    expect(service.onThreadStarted).toHaveBeenCalledWith("t", "test");
  });

  it("links a project once and supports checkout and worktree launches", async () => {
    const { service, call } = setup();
    const project = { id: "p", workspaceRoot: process.cwd() };
    call.mockResolvedValueOnce({ projects: [], nextCursor: null }).mockResolvedValueOnce(project)
      .mockResolvedValueOnce(run).mockResolvedValueOnce({ projects: [project], nextCursor: null }).mockResolvedValueOnce(run);
    await service.startThread({ ...input, projectSlug: "demo" });
    expect(call.mock.calls[2]).toEqual(["t3_thread_launch", expect.objectContaining({
      projectId: "p", workspaceStrategy: { type: "root" },
    })]);
    const worktree = { baseRef: "origin/main", branch: "feature", startFromOrigin: true };
    await service.startThread({ ...input, clientRequestId: "second", projectSlug: "demo", worktree, providerInstanceId: "i", model: "m" });
    expect(call.mock.calls[4]).toEqual(["t3_thread_launch", {
      projectId: "p", workspaceStrategy: { type: "worktree", ...worktree }, modelSelection: { instanceId: "i", model: "m" },
      title: "Test", message: "Hello", clientRequestId: "second", runtimeMode: "full-access",
    }]);
  });

  it("rejects incomplete selections and unsafe launches before calling T3", async () => {
    const { service, call } = setup();
    for (const change of [{ model: "m" }, { providerInstanceId: "i" }, { clientRequestId: " " }, { worktree: { baseRef: "main" } }]) {
      await expect(service.startThread({ ...input, ...change })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("sends and stops using the thread Stop semantics", async () => {
    const { service, call } = setup();
    const stopped = { threadId: "t", runId: null, status: "no_active_run" };
    call.mockResolvedValueOnce({ ...run, delivery: "queued" }).mockResolvedValueOnce(stopped);
    expect(await service.sendMessage("t", "Hi", "id")).toEqual(run);
    expect(await service.stopThread("t")).toEqual(stopped);
    expect(call.mock.calls).toEqual([
      ["t3_thread_send", { threadId: "t", message: "Hi", clientRequestId: "id" }],
      ["t3_thread_interrupt", { threadId: "t", stop: true }],
    ]);
  });

  it("reads and answers only pending user questions", async () => {
    const { service, call } = setup();
    const request = { requestId: "q", questions: [{ id: "color" }] };
    const answers = { color: "red" };
    call.mockResolvedValueOnce({ requestIds: ["q"] }).mockResolvedValueOnce(request).mockResolvedValueOnce({ sequence: 3 });
    expect(await service.listQuestions("t")).toEqual([request]);
    expect(await service.answerQuestion("t", "q", answers)).toEqual({ sequence: 3 });
    expect(call.mock.calls).toEqual([
      ["t3_pending_request", { threadId: "t", action: "list" }],
      ["t3_pending_request", { threadId: "t", action: "read", requestId: "q" }],
      ["t3_pending_request", { threadId: "t", action: "respond", requestId: "q", answers }],
    ]);
  });

  it("searches the live model catalog", async () => {
    const { service, call } = setup();
    call.mockResolvedValue({ providers: [] });
    expect(await service.listModels(" test ")).toEqual({ providers: [] });
    expect(call).toHaveBeenCalledWith("orchestrator_capabilities", { search: "test" });
  });

  it("reads Toro projects only once per listThreads page instead of once per thread", async () => {
    db = createDatabase(":memory:");
    const projects = new ProjectService(db, "read-only");
    projects.registerProject({ slug: "demo", rootPath: process.cwd() });
    projects.registerProject({ slug: "second-alias", rootPath: process.cwd() });
    const listProjectsSpy = vi.spyOn(projects, "listProjects");
    const service = createT3Service(loadConfig({ TORO_DB_PATH: ":memory:", T3_URL: "http://localhost:3773" }), projects, {
      sessionFile: "/dev/null", fetchImpl: async () => { throw new Error("Unexpected network request"); },
    })!;
    const call = vi.spyOn(service.client, "callTool");
    call
      .mockResolvedValueOnce({ projects: [{ id: "p1", title: "Demo", workspaceRoot: process.cwd() }], nextCursor: null })
      .mockResolvedValueOnce({
        threads: Array.from({ length: 15 }, (_, i) => ({
          threadId: `t-${i}`, projectId: "p1", title: `Thread ${i}`, status: "running",
          providerInstanceId: "codex", model: "m", runtimeMode: "full-access", createdAt: "t0", updatedAt: "t1",
        })),
        total: 15,
        nextCursor: null,
      });

    const page = await service.listThreads();
    expect(page.threads).toHaveLength(15);
    expect(page.threads.every((t) => t.projectSlug === "demo")).toBe(true);
    expect(listProjectsSpy).toHaveBeenCalledTimes(1);
  });
});
