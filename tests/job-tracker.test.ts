import { describe, expect, it, afterEach, vi } from "vitest";
import {
  JobTrackerService,
  formatDuration,
  formatJobsReport,
} from "../src/services/job-tracker.service.js";
import {
  describeToolCall,
  extractToolTarget,
  formatTurnStatus,
} from "../src/bot/tool-status.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { BrainService, type BrainStatusEvent } from "../src/services/brain.service.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

describe("JobTrackerService & /jobs formatting", () => {
  it("keeps step handles stable as milestones roll old entries out of history", () => {
    const tracker = new JobTrackerService();
    const job = tracker.startJob({ kind: "brain", title: "test", phase: "working" });
    const old = job.startStep("old");
    const live = job.startStep("live");
    for (let i = 0; i < 11; i++) job.addMilestone("checkpoint");
    job.finishStep(old, "failed");
    expect(tracker.getJob(job.id)?.steps[0]).toMatchObject({ label: "live", status: "running" });
    job.finishStep(live, "done", "result");
    const steps = tracker.getJob(job.id)!.steps;
    expect(steps).toHaveLength(12);
    expect(steps[0]).toMatchObject({ label: "live", status: "done", detail: "result" });
    expect(steps[1].detail).toBeUndefined();
  });

  it("tracks lifecycle, steps, cancellation, and recent history", () => {
    const tracker = new JobTrackerService();
    let cancelled = false;

    const job = tracker.startJob({
      id: "job_test1",
      kind: "brain",
      title: 'Chat: Check WhatsApp "famiglia"',
      phase: "Thinking…",
      cancel: () => {
        cancelled = true;
      },
    });

    expect(tracker.listActive()).toHaveLength(1);
    expect(tracker.listActive()[0].phase).toBe("Thinking…");

    const stepIdx = job.startStep("Read WhatsApp chat (famiglia)");
    job.setPhase("Reading WhatsApp chat (famiglia)…");
    job.finishStep(stepIdx, "done");
    job.setPhase("Analyzing results (step 2)…");

    const active = tracker.listActive();
    expect(active).toHaveLength(1);
    expect(active[0].phase).toBe("Analyzing results (step 2)…");
    expect(active[0].steps[0]).toMatchObject({
      label: "Read WhatsApp chat (famiglia)",
      status: "done",
    });

    const cancelRes = tracker.cancelJob("job_test1");
    expect(cancelRes.ok).toBe(true);
    expect(cancelled).toBe(true);
    expect(tracker.listActive()).toHaveLength(0);
    expect(tracker.listRecent(5)).toHaveLength(1);
    expect(tracker.listRecent(5)[0].status).toBe("cancelled");
  });

  it("renders active jobs, waiting triage windows, recent jobs, and pending approvals", () => {
    const now = 1_700_000_100_000;
    const report = formatJobsReport({
      now,
      active: [
        {
          id: "job_abc123",
          kind: "brain",
          title: "Chat: Check famiglia on WhatsApp",
          status: "running",
          phase: "Analyzing results (step 2)…",
          steps: [
            {
              label: "Read WhatsApp chat (famiglia)",
              status: "done",
              startedAt: now - 14_000,
              finishedAt: now - 13_500,
            },
          ],
          startedAt: now - 20_000,
          phaseStartedAt: now - 13_500,
          updatedAt: now - 13_500,
          canCancel: true,
        },
      ],
      recent: [
        {
          id: "job_old999",
          kind: "codex",
          title: "Codex [toro]: Fix bug",
          status: "completed",
          phase: "Done",
          steps: [],
          startedAt: now - 90_000,
          phaseStartedAt: now - 30_000,
          updatedAt: now - 30_000,
          finishedAt: now - 30_000,
          canCancel: false,
        },
      ],
      pendingTriageWindows: [
        {
          projectSlug: "toro",
          chatTitle: "Work Group",
          platform: "WhatsApp",
          messageCount: 3,
          nextCheckAt: new Date(now + 125_000).toISOString(),
        },
      ],
      pendingApprovalsCount: 2,
    });

    expect(report).toContain("<h4>Active · 1</h4>");
    expect(report).toContain("<code>job_abc123</code>");
    expect(report).toContain("↳ Analyzing results (step 2)… <i>(13s)</i>");
    // Finished steps fold into a checklist; nothing failed, so it starts collapsed.
    expect(report).toContain(
      '<details><summary>1 step done</summary><ul><li><input type="checkbox" checked>Read WhatsApp chat (famiglia)</li></ul></details>'
    );
    expect(report).toContain("<h4>Waiting for triage · 1</h4>");
    expect(report).toContain("<td>WhatsApp · Work Group</td>");
    expect(report).toContain('<td align="right">in 2m 5s</td>');
    expect(report).toContain("<h4>Recently finished · 1</h4>");
    expect(report).toContain(
      '<tr><td>✅</td><td>Codex [toro]: Fix bug</td><td align="right">1m</td><td align="right">30s ago</td></tr>'
    );
    expect(report).toContain("<footer>2 pending approval(s) — /pending");
    expect(report).toContain("<code>/cancel &lt;job_id&gt;</code>");
    expect(formatDuration(125_000)).toBe("2m 5s");
  });

  it("renders an all-clear message when nothing is running", () => {
    const report = formatJobsReport({ active: [], recent: [] });
    expect(report).toContain("All clear — no active jobs running right now.");
  });

  it("escapes job text and keeps failed steps unfolded", () => {
    const now = 1_700_000_100_000;
    const report = formatJobsReport({
      now,
      active: [
        {
          id: "job_x",
          kind: "brain",
          title: "Chat: is <b>this</b> & that safe?",
          status: "running",
          phase: "Thinking…",
          steps: [
            { label: "Search emails", status: "failed", detail: "IMAP <timeout>", startedAt: now - 5000, finishedAt: now - 3000 },
          ],
          startedAt: now - 6000,
          phaseStartedAt: now - 1000,
          updatedAt: now - 1000,
          canCancel: false,
        },
      ],
      recent: [],
    });
    expect(report).toContain("<b>Chat: is &lt;b&gt;this&lt;/b&gt; &amp; that safe?</b>");
    expect(report).toContain(
      "<details open><summary>1 step · 1 failed</summary><ul><li>❌ Search emails <i>(2s)</i> — IMAP &lt;timeout&gt;</li></ul></details>"
    );
    expect(report).not.toContain("/cancel");
  });

  it("allows a subscriber to cancel a job as soon as it is published", () => {
    const tracker = new JobTrackerService();
    tracker.onChange(() => {
      for (const job of tracker.listActive()) if (job.canCancel) tracker.cancelJob(job.id);
    });
    const job = tracker.startJob({ kind: "brain", title: "Test", phase: "Starting", cancel: () => {} });
    expect(tracker.getJob(job.id)?.status).toBe("cancelled");
    expect(tracker.listActive()).toEqual([]);
  });

  it("finalizes running steps on cancelJob, emits change on setCancel, and restores state if cancel throws", () => {
    const tracker = new JobTrackerService();
    let changes = 0;
    tracker.onChange(() => { changes++; });

    const job = tracker.startJob({ kind: "brain", title: "Cancellable", phase: "Working…" });
    expect(tracker.getJob(job.id)?.canCancel).toBe(false);
    const beforeSetCancel = changes;
    let shouldThrow = true;
    job.setCancel(() => {
      if (shouldThrow) throw new Error("transient cancel error");
    });
    expect(changes).toBe(beforeSetCancel + 1);
    expect(tracker.getJob(job.id)?.canCancel).toBe(true);

    job.startStep("Running step");
    const failedCancel = tracker.cancelJob(job.id);
    expect(failedCancel.ok).toBe(false);
    expect(failedCancel.reason).toBe("transient cancel error");
    // Job stays active, cancellable, and restored to its previous phase
    const afterFailed = tracker.getJob(job.id)!;
    expect(afterFailed.canCancel).toBe(true);
    expect(afterFailed.phase).toBe("Working…");

    shouldThrow = false;
    const okCancel = tracker.cancelJob(job.id);
    expect(okCancel.ok).toBe(true);
    expect(okCancel.job?.status).toBe("cancelled");
    expect(okCancel.job?.steps[0].status).toBe("failed");
    expect(okCancel.job?.steps[0].finishedAt).toBeTypeOf("number");
    expect(formatDuration(Number.NaN)).toBe("0s");
  });
});

describe("Live turn status formatting", () => {
  it("shows thinking, then tool running with target, then tool done + analyzing results", () => {
    const t0 = 1_700_000_000_000;
    expect(extractToolTarget({ chat_query: "famiglia", limit: 20 })).toBe("famiglia");
    expect(describeToolCall("read_whatsapp_chat", "active", "famiglia")).toBe(
      "Reading WhatsApp chat (famiglia)"
    );

    const initial = formatTurnStatus(
      {
        phaseIcon: "🤔",
        phase: "Thinking…",
        phaseStartedAt: t0,
        turnStartedAt: t0,
        steps: [],
      },
      t0
    );
    expect(initial).toBe("<p>🤔 Thinking…</p>");

    const runningTool = formatTurnStatus(
      {
        phaseIcon: "🤔",
        phase: "Thinking…",
        phaseStartedAt: t0,
        turnStartedAt: t0,
        steps: [
          {
            toolName: "read_whatsapp_chat",
            target: "famiglia",
            status: "running",
            startedAt: t0 + 2000,
          },
        ],
      },
      t0 + 8000
    );
    expect(runningTool).toContain(
      '<ul><li><input type="checkbox">💬 Reading WhatsApp chat <i>(famiglia)</i>… <i>(6s)</i></li></ul>'
    );

    const afterTool = formatTurnStatus(
      {
        phaseIcon: "🤔",
        phase: "Analyzing results (step 2)…",
        phaseStartedAt: t0 + 9000,
        turnStartedAt: t0,
        steps: [
          {
            toolName: "read_whatsapp_chat",
            target: "famiglia",
            status: "done",
            startedAt: t0 + 2000,
            finishedAt: t0 + 2100,
          },
        ],
      },
      t0 + 20_000
    );
    expect(afterTool).toContain('<li><input type="checkbox" checked>Read WhatsApp chat <i>(famiglia)</i></li>');
    expect(afterTool).toContain("<p>🤔 Analyzing results (step 2)… <i>(11s)</i></p>");
    expect(afterTool).toContain("<footer>Working 20s · /jobs for details</footer>");
  });
});

describe("BrainService lifecycle events, job tracking, and cancellation", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("emits thinking -> tool_start -> tool_end -> thinking(afterTools) and updates JobTracker", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");
    const jobTracker = new JobTrackerService();

    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const emailSvc = new EmailService(database, approvalSvc, logger);
    const codexSvc = new CodexService(database, convSvc, config, logger, jobTracker);
    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
    }));

    let stepNum = 0;
    let phaseDuringStep2 = "";
    const aiMock: AiProvider = {
      name: "mock-lifecycle",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async (_params: StructuredCompletionParams) => {
        stepNum++;
        if (stepNum === 1) {
          return {
            action: "call_tools",
            thought: "Read WhatsApp chat",
            tool_calls: [
              {
                name: "read_whatsapp_chat",
                arguments_json: JSON.stringify({ chat_query: "famiglia" }),
              },
            ],
            reply: "",
          };
        }
        phaseDuringStep2 = jobTracker.listActive()[0]?.phase ?? "";
        return {
          action: "respond",
          thought: "Done",
          tool_calls: [],
          reply: "No messages found in famiglia.",
        };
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
      undefined,
      jobTracker
    );

    const events: BrainStatusEvent[] = [];
    const res = await brain.handleMessage({
      source: "telegram_bot",
      externalId: "42",
      text: "Check famiglia on WhatsApp",
      onStatus: (e) => events.push(e),
    });

    expect(res.reply).toContain("famiglia");
    expect(events.map((e) => e.type)).toEqual([
      "thinking",
      "tool_start",
      "tool_end",
      "thinking",
    ]);
    expect(events[0]).toMatchObject({ type: "thinking", step: 1, afterTools: false });
    expect(events[1]).toMatchObject({ type: "tool_start", name: "read_whatsapp_chat" });
    expect(events[2]).toMatchObject({ type: "tool_end", name: "read_whatsapp_chat", ok: true });
    expect(events[3]).toMatchObject({ type: "thinking", step: 2, afterTools: true });
    expect(phaseDuringStep2).toBe("Analyzing results (step 2)…");

    // Job finished cleanly and moved to recent
    expect(jobTracker.listActive()).toHaveLength(0);
    expect(jobTracker.listRecent(5)).toHaveLength(1);
    expect(jobTracker.listRecent(5)[0].status).toBe("completed");
  });

  it("aborts an in-flight brain turn when cancelled via JobTracker", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");
    const jobTracker = new JobTrackerService();

    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const emailSvc = new EmailService(database, approvalSvc, logger);
    const codexSvc = new CodexService(database, convSvc, config, logger, jobTracker);
    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
    }));

    const aiMock: AiProvider = {
      name: "mock-hanging",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(
        (params: StructuredCompletionParams) =>
          new Promise((_resolve, reject) => {
            params.signal?.addEventListener("abort", () => reject(new Error("Request cancelled.")), {
              once: true,
            });
          })
      ) as unknown as AiProvider["completeStructured"],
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
      undefined,
      jobTracker
    );

    const promise = brain.handleMessage({
      source: "api",
      externalId: "test-cancel",
      text: "Long running question",
    });

    // Give handleMessage a tick to register the job and call aiMock
    await new Promise((r) => setTimeout(r, 10));
    const active = jobTracker.listActive();
    expect(active).toHaveLength(1);
    expect(active[0].canCancel).toBe(true);

    const cancelled = jobTracker.cancelJob(active[0].id);
    expect(cancelled.ok).toBe(true);

    await expect(promise).rejects.toThrow("Request cancelled.");
    expect(jobTracker.listActive()).toHaveLength(0);
    expect(jobTracker.listRecent(5)[0].status).toBe("cancelled");
  });
});
