import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Outcome } from "../src/automations/contracts.js";
import { AutomationStore } from "../src/automations/store.js";
import {
  WorkflowEngine,
  WorkflowRecoveryStore,
  createDefaultActionCatalog,
  toAutomationDefinition,
  validateWorkflowReferences,
  type WorkflowDefinition,
} from "../src/automations/workflow/index.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";

/** What a run compares with must not depend on how often it stopped on the way. */
describe("previous-run comparisons of a resumed workflow", () => {
  let dir: string;
  let database: ToroDatabase;
  let store: AutomationStore;
  let recovery: WorkflowRecoveryStore;
  let engine: WorkflowEngine;
  let items: string[];
  let sent: string[];
  let events: number;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-wf-resume-"));
    database = createDatabase(path.join(dir, "toro.db"));
    store = new AutomationStore(database);
    recovery = new WorkflowRecoveryStore(database.sqlite);
    items = ["A"];
    sent = [];
    events = 0;
    const catalog = createDefaultActionCatalog();
    catalog.register({
      id: "test.source", category: "control", label: "Source", description: "Returns the current items",
      inputSchema: z.object({}).strict(), inputFields: [], outputDescription: "Items",
      requiredIntegrations: [], permissions: ["control_flow"], previewBehavior: "read_only", retryable: true,
      execute: async () => ({ output: [...items] }),
      simulate: async () => ({ output: [...items], preview: {} }),
    });
    engine = new WorkflowEngine({
      catalog, recovery, store, retryDelayMs: 1,
      services: {
        telegram: {
          isConfigured: () => true,
          sendOwnerMessage: async (text) => {
            sent.push(text);
            return { messageId: sent.length, sent: true };
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fetch = { id: "fetch", action: "test.source", output: "items" };
  const ask = { id: "ask", action: "control.ask_owner", question: "Continue?" };
  const alert = (when?: string) => ({
    id: "alert", action: "telegram.send", recipient: "owner", text: "Changed", ...(when ? { when } : {}),
  });

  function workflow(checklist: WorkflowDefinition["checklist"]) {
    const live = store.create(toAutomationDefinition({
      name: "Watch", handler: "workflow", version: 1, mode: "live", trigger: { kind: "manual" }, parameters: {}, checklist,
      policy: { onError: "fail", onAmbiguity: "ask_owner", maxRetries: 0, preventDuplicates: true, requireApproval: [] },
      notifications: { onStart: false, onSuccess: false, onFailure: false, onIntervention: false },
    }), null);
    store.setState(live.id, live.revision, "resume");
    return {
      id: live.id,
      admit: () => store.admit(live.id, live.revision, `manual:${++events}`).id,
    };
  }

  /** One worker attempt. `controller` lets a test end it as a dead process would. */
  async function attempt(runId: string, controller = new AbortController()): Promise<Outcome> {
    const dispatch = store.due(50).find(item => item.runId === runId)!;
    const claim = store.claim(dispatch, 60_000)!;
    const outcome = await engine.execute({
      ...claim,
      signal: controller.signal,
      guard: () => controller.signal.throwIfAborted(),
      checkpoint: step => { store.checkpoint(claim, step); },
    });
    store.finish(claim, outcome);
    return outcome;
  }

  async function answerAndResume(runId: string): Promise<Outcome> {
    engine.submitOwnerInput(recovery.getPendingInput(runId, "ask")!.id, "yes");
    return attempt(runId);
  }

  it("still sees a change found before the pause, and no change where there is none", async () => {
    const watch = workflow([fetch, ask, alert("{{items}} changed")]);

    const first = watch.admit();
    await attempt(first);
    await answerAndResume(first);
    expect(sent).toHaveLength(1);

    items = ["A", "B"];
    const second = watch.admit();
    expect((await attempt(second)).status).toBe("review");
    expect((await answerAndResume(second)).status).toBe("succeeded");
    expect(recovery.getStep(second, "alert")?.status).toBe("succeeded");
    expect(sent).toHaveLength(2);

    const third = watch.admit();
    await attempt(third);
    await answerAndResume(third);
    expect(recovery.getStep(third, "alert")?.status).toBe("skipped");
    expect(sent).toHaveLength(2);
  });

  it("resolves {{previous.*}} to the earlier run after a pause", async () => {
    const watch = workflow([fetch, ask, { ...alert(), text: "Before {{previous.items[0]}}, now {{items[0]}}" }]);
    const first = watch.admit();
    await attempt(first);
    engine.submitOwnerInput(recovery.getPendingInput(first, "ask")!.id, "yes");
    await attempt(first);
    sent.length = 0;

    items = ["B"];
    const second = watch.admit();
    await attempt(second);
    await answerAndResume(second);
    expect(sent).toEqual(["Before A, now B"]);
  });

  it("control.compare under the key of an earlier step compares with the previous run, not with this one", async () => {
    const watch = workflow([
      fetch,
      { id: "diff", action: "control.compare", input: "{{items}}", key: "fetch", output: "diff" },
      alert("{{diff.changed}} == true"),
    ]);
    await attempt(watch.admit());
    expect(sent).toHaveLength(1);
    await attempt(watch.admit());
    expect(sent).toHaveLength(1);

    items = ["A", "B"];
    const changed = watch.admit();
    await attempt(changed);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(recovery.getStep(changed, "diff")!.outputJson!)).toMatchObject({ previous: ["A"], added: ["B"] });
  });

  it("a run that waits keeps its comparison when a later run finishes first", async () => {
    const watch = workflow([
      fetch, ask, { id: "diff", action: "control.compare", input: "{{items}}", output: "diff" }, alert("{{diff.changed}} == true"),
    ]);
    const first = watch.admit();
    await attempt(first);
    await answerAndResume(first);

    items = ["A", "B"];
    const waiting = watch.admit();
    await attempt(waiting);
    items = ["A", "B", "C"];
    const later = watch.admit();
    await attempt(later);
    await answerAndResume(later);
    await answerAndResume(waiting);
    expect(JSON.parse(recovery.getStep(waiting, "diff")!.outputJson!)).toMatchObject({
      changed: true, previous: ["A"], added: ["B"],
    });
    expect(recovery.getSnapshot(watch.id, "diff")?.runId).toBe(later);
    const next = watch.admit();
    await attempt(next);
    await answerAndResume(next);
    expect(JSON.parse(recovery.getStep(next, "diff")!.outputJson!)).toMatchObject({
      changed: false, previous: ["A", "B", "C"],
    });
  });

  it("the first run has nothing to compare with, also when a later run finished during its pause", async () => {
    const watch = workflow([fetch, ask, alert("{{items}} changed")]);
    const first = watch.admit();
    await attempt(first);
    const later = watch.admit();
    await attempt(later);
    await answerAndResume(later);
    await answerAndResume(first);
    expect(recovery.getStep(first, "alert")?.status).toBe("succeeded");
  });

  it("a run paused before baselines existed never compares with itself or a later run", async () => {
    const watch = workflow([fetch, ask, alert("{{items}} changed")]);
    const waiting = watch.admit();
    await attempt(waiting);
    const later = watch.admit();
    await attempt(later);
    await answerAndResume(later);
    database.sqlite.prepare("DELETE FROM automation_run_baselines").run();
    expect(recovery.previousOutputs(watch.id, waiting).size).toBe(0);
    expect((await answerAndResume(waiting)).status).toBe("succeeded");
    expect(recovery.getStep(waiting, "alert")?.status).toBe("succeeded");
  });

  it("keeps the earlier outputs only for runs that can still continue", async () => {
    const pinned = () => database.sqlite
      .prepare("SELECT DISTINCT run_id FROM automation_run_baselines ORDER BY rowid").pluck().all();
    const watch = workflow([fetch, ask]);
    const first = watch.admit();
    await attempt(first);
    await answerAndResume(first);
    const [waiting, done] = [watch.admit(), watch.admit()];
    await attempt(waiting);
    await attempt(done);
    expect(pinned()).toEqual([waiting, done]);
    await answerAndResume(done);
    const next = watch.admit();
    await attempt(next);
    expect(pinned()).toEqual([waiting, next]);
  });

  it("accepts the steps. form of a reference in a changed condition", async () => {
    const watch = workflow([fetch, alert("{{steps.fetch}} changed")]);
    await attempt(watch.admit());
    await attempt(watch.admit());
    expect(sent).toHaveLength(1);
    items = ["B"];
    await attempt(watch.admit());
    expect(sent).toHaveLength(2);
  });

  it("a worker that dies while a condition stops the workflow leaves no step to run", async () => {
    const watch = workflow([
      fetch, { id: "gate", action: "control.condition", condition: "{{items.length}} > 1", onFalse: "stop" }, alert(),
    ]);
    const runId = watch.admit();
    const worker = new AbortController();
    vi.spyOn(recovery, "markStepSkipped").mockImplementationOnce(() => {
      worker.abort(new Error("worker died"));
      throw new Error("worker died");
    });
    await expect(attempt(runId, worker)).rejects.toThrow("worker died");

    database.sqlite.prepare("UPDATE automation_runs SET lease_until = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(runId);
    store.recover();
    database.sqlite.prepare("UPDATE automation_dispatches SET available_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await attempt(runId)).status).toBe("succeeded");
    expect(recovery.getStep(runId, "alert")?.status).toBe("skipped");
    expect(sent).toEqual([]);
  });

  it("supersedes an older pending input for the same step so answering resumes cleanly", async () => {
    const watch = workflow([fetch, ask, alert()]);
    const runId = watch.admit();
    expect((await attempt(runId)).status).toBe("review");

    const first = recovery.getPendingInput(runId, "ask")!;
    const second = recovery.requestInput({
      runId, stepId: "ask", kind: "choice", question: "Continue with updated options?", options: ["yes", "no"],
    });
    expect(second.id).not.toBe(first.id);
    expect(recovery.getInput(first.id)?.status).toBe("cancelled");

    engine.submitOwnerInput(second.id, "yes");
    expect(store.run(runId).status).toBe("queued");
    expect((await attempt(runId)).status).toBe("succeeded");
  });

  it("rolls back submitOwnerInput atomically if the run cannot be retried", async () => {
    const watch = workflow([fetch, ask, alert()]);
    const runId = watch.admit();
    expect((await attempt(runId)).status).toBe("review");
    const pending = recovery.getPendingInput(runId, "ask")!;

    // Pausing the automation causes store.retry() to throw AutomationConflictError.
    store.setState(watch.id, 1, "pause");
    expect(() => engine.submitOwnerInput(pending.id, "yes")).toThrow();
    expect(recovery.getInput(pending.id)?.status).toBe("pending");
    expect(store.run(runId).status).toBe("review");

    // Once resumed, the owner can answer the intact pending input and finish the run.
    store.setState(watch.id, 1, "resume");
    engine.submitOwnerInput(pending.id, "yes");
    expect(store.run(runId).status).toBe("queued");
    expect((await attempt(runId)).status).toBe("succeeded");
  });

  it("validates bare identifiers in mixed string conditions alongside {{templates}} and escaped quotes", () => {
    const issues = validateWorkflowReferences([
      fetch,
      {
        id: "mixed",
        action: "telegram.send",
        recipient: "owner",
        when: "{{items.length}} > 0 and missing_flag == 'don\\'t skip' and later_out == true",
        text: "Hello",
      },
      { id: "later", action: "test.source", output: "later_out" },
    ]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "undefined_reference", stepId: "mixed", reference: "missing_flag" }),
      expect.objectContaining({ code: "forward_reference", stepId: "mixed", relatedStepId: "later", reference: "later_out" }),
    ]));
  });
});
