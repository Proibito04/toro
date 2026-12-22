import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerT3Routes } from "../src/api/t3.routes.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import type { T3Service } from "../src/services/t3/t3.service.js";
import type { ToolExecutionContext } from "../src/tools/registry.js";
import { buildT3Tools } from "../src/tools/t3.tools.js";

const run = { threadId: "t", link: "t3://t", runId: "r", status: "running" };
const input = { title: "Private title", message: "Private prompt", client_request_id: "retry-1" };

function setup(approvals?: ApprovalService) {
  const mock = {
    startThread: vi.fn().mockResolvedValue(run),
    getThread: vi.fn().mockResolvedValue({ projectSlug: "other" }),
    sendMessage: vi.fn().mockResolvedValue(run),
    stopThread: vi.fn().mockResolvedValue(run),
    listModels: vi.fn().mockResolvedValue([]),
    listQuestions: vi.fn().mockResolvedValue([{ requestId: "q", questions: [] }]),
    answerQuestion: vi.fn().mockResolvedValue({ ok: true }),
  };
  const service = mock as unknown as T3Service;
  const tools = Object.fromEntries(buildT3Tools(service, approvals).map((tool) => [tool.name, tool]));
  const ctx: ToolExecutionContext = {
    source: "brain", conversationId: "chat", createdPendingActions: [], spawnedCodexTasks: [],
  };
  async function call(name: string, args: object) {
    return tools[name].execute(tools[name].schema.parse(args), ctx);
  }
  return { mock, service, ctx, call };
}

describe("T3 controls", () => {
  it("starts scratch or scoped work and validates launch options", async () => {
    const { call, ctx, mock } = setup();
    expect(await call("start_t3_thread", input)).toEqual(run);
    expect(mock.startThread).toHaveBeenCalledWith({ title: input.title, message: input.message, clientRequestId: "retry-1", origin: "chat" });
    const worktree = { base_ref: "origin/main", start_from_origin: true, branch: "topic" };
    await expect(call("start_t3_thread", { ...input, worktree })).rejects.toThrow("requires a project");
    await expect(call("start_t3_thread", { ...input, model: "m" })).rejects.toThrow("together");
    ctx.projectScope = { id: "p", slug: "local", rootPath: "/local" };
    await expect(call("propose_t3_thread", { ...input, project_slug: "other" })).rejects.toThrow("Project mode");
    await call("start_t3_thread", { ...input, worktree, provider_instance_id: "i", model: "m" });
    expect(mock.startThread).toHaveBeenLastCalledWith(expect.objectContaining({
      projectSlug: "local", providerInstanceId: "i", model: "m",
      worktree: { baseRef: "origin/main", startFromOrigin: true, branch: "topic" },
    }));
  });

  it("checks live ownership before every thread operation", async () => {
    const { call, ctx, mock } = setup();
    ctx.projectScope = { id: "p", slug: "local", rootPath: "/local" };
    for (const name of ["send_t3_message", "stop_t3_thread", "list_t3_questions", "answer_t3_question"]) {
      await expect(call(name, { thread_id: "t", message: "go", request_id: "q", answers: {} })).rejects.toThrow("does not belong");
    }
    for (const fn of [mock.sendMessage, mock.stopThread, mock.listQuestions, mock.answerQuestion]) expect(fn).not.toHaveBeenCalled();
    mock.getThread.mockResolvedValue({ projectSlug: "local" });
    await call("send_t3_message", { thread_id: "t", message: "go", client_request_id: "again" });
    expect(mock.sendMessage).toHaveBeenCalledWith("t", "go", "again", "chat");
  });

  it.each(["approve", "review", "reject", "restart", "failure"])("keeps proposals ephemeral through %s", async (mode) => {
    const db = createDatabase(":memory:");
    try {
      const approvals = new ApprovalService(db);
      const { mock, call, ctx } = setup(approvals);
      delete ctx.conversationId;
      await call("propose_t3_thread", input);
      const [action] = ctx.createdPendingActions;
      expect(approvals.listPendingActions()[0].previewText).toContain(input.message);
      const stored = () => JSON.stringify(db.sqlite.prepare("SELECT * FROM pending_actions").all());
      expect(stored()).not.toMatch(/Private/);
      expect(mock.startThread).not.toHaveBeenCalled();
      if (mode === "failure") mock.startThread.mockRejectedValue(new Error(input.message));
      if (mode === "review") await approvals.resolveReviewedActions([{ id: action.id, version: actionVersion(action) }], "approve");
      else if (mode === "reject") approvals.rejectAction(action.id);
      else if (mode === "restart") await new ApprovalService(db).approveAction(action.id);
      else await approvals.approveAction(action.id);
      await approvals.approveAction(action.id);
      expect(mock.startThread).toHaveBeenCalledTimes(["reject", "restart"].includes(mode) ? 0 : 1);
      expect(stored()).not.toMatch(/Private|running/);
      if (mode === "approve" || mode === "review") expect(stored()).toContain(run.link);
    } finally {
      db.close();
    }
  });

  it("routes live API calls through the service", async () => {
    const { mock, service } = setup();
    const app = Fastify();
    registerT3Routes(app, service);
    try {
      const post = (url: string, payload?: object) => app.inject({ method: "POST", url: "/api/t3/" + url, payload });
      const body = { message: "go", clientRequestId: "id" };
      expect((await post("threads", { ...body, title: "task" })).json()).toEqual(run);
      expect(mock.startThread).toHaveBeenCalledWith({ ...body, title: "task", origin: "api" });
      await post("threads/t/messages", body);
      await post("threads/t/stop");
      await app.inject("/api/t3/models?search=fast");
      expect((await app.inject("/api/t3/threads/t/questions")).json()[0].requestId).toBe("q");
      await post("threads/t/questions/q/answer", { answers: { choice: "yes" } });
      expect(mock.listModels).toHaveBeenCalledWith("fast");
      expect(mock.sendMessage).toHaveBeenCalledWith("t", "go", "id");
      expect(mock.stopThread).toHaveBeenCalledWith("t");
      expect(mock.answerQuestion).toHaveBeenCalledWith("t", "q", { choice: "yes" });
    } finally {
      await app.close();
    }
  });
});
