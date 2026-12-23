import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createBrowserFactory, exampleHistory, FIXTURE_LOGIN } from "../src/automations/browser/index.js";
import type { PortalSession } from "../src/automations/browser/session.js";
import { Learning, migrateLearning } from "../src/automations/learning/index.js";
import { AutomationStore } from "../src/automations/store.js";
import { context, database, dir, parameters } from "./automation-billing-harness.js";
import { closers, describeLive, hits, never, open, root, signIn } from "./automation-browser-live.js";
import { agent, bill, DECEMBER, documents, JANUARY, learned, noRecovery, NOVEMBER, pdf, portal, recent, setup, waiting, workflow, numberOf } from "./automation-learning-harness.js";

describeLive("learned bill downloads", () => {
  test("an agent finds the bill once, and next month's bill needs no model although every row moved", async () => {
    const history = exampleHistory();
    const { learning, session } = await setup(history);
    let seen = "";
    const { first, version } = await learned(learning, session, async (request) => {
      expect(request).toMatchObject({ mode: "discovery", manual: false });
      seen = JSON.stringify(await request.snapshot());
      await agent("download")(request);
    });
    // The newest of three bills with the same button
    expect(numberOf(first)).toBe(history.bills[1].number);
    expect(version).toMatchObject({ source: "discovery", change: "first", questions: [], validation: { passed: true, compatible: null } });
    expect(seen.match(/Download PDF/g)).toHaveLength(1);
    expect(seen).not.toMatch(/FX-|2026|DEMO|bills\/|127\.0/);

    history.bills = [NOVEMBER, JANUARY, DECEMBER];
    expect(numberOf(await learning.download(context("run_next").ctx, session, noRecovery))).toBe(JANUARY.number);
    expect(noRecovery).not.toHaveBeenCalled();
    expect(documents()).toBe(1);
    // The adapter that no longer works is not tried again
    expect(hits).not.toContain("GET /account");
    expect(recent(learning)[0]).toMatchObject({ path: "replay", version: 1, outcome: "succeeded", modelCalls: 0, tokens: 0, lastStep: "download_requested_bill" });
    expect(recent(learning)[1]).toMatchObject({ path: "discovery", modelCalls: null });
    learning.report("run_learn", { modelCalls: 1, tokens: 7 });
    expect(recent(learning)[1]).toMatchObject({ modelCalls: 1, tokens: 7 });
    const stored = JSON.stringify(database.sqlite.prepare("SELECT definition_json, pages_json FROM automation_workflow_versions").all());
    expect(stored).not.toMatch(/FX-|2026-|DEMO|127\.0|\be\d+\b/);
  });

  test("the owner demonstrates through the menu, and only a manual run waits for them", async () => {
    const history = exampleHistory();
    const { learning, session } = await setup(history);
    const store = new AutomationStore(database);
    const { id } = store.create({ name: "Bill", handler: "bill", version: 1, parameters, trigger: { kind: "manual" }, mode: "live" }, null);
    const run = (runId: string) => {
      const { ctx } = context(runId);
      ctx.config.id = id;
      return ctx;
    };
    expect(learning.command("teach", { automationId: id })).toMatchObject({ pending: "teach", maskedAccount: "••••-001" });
    const scheduled = vi.fn(agent("download"));
    await learning.download(run("cron:1"), session, scheduled);
    expect(scheduled.mock.calls[0][0].manual).toBe(false);

    await learning.download(run("manual:1"), session, async (request) => {
      expect(request.manual).toBe(true);
      const { controls } = await request.snapshot();
      expect(controls).toContainEqual(expect.objectContaining({ action: "click", name: "Bollette" }));
      await agent("click", "download")(request);
    });
    expect(workflow(learning)).toMatchObject({ pending: null, candidates: 2 });
    const version = waiting(learning).find((item) => item.source === "teach")!;
    const { definition } = learning.command("inspect", { versionId: version.id }) as { definition: { steps: { action: string }[] } };
    expect(definition.steps.map((step) => step.action)).toEqual(["navigate", "click", "download"]);
    learning.command("approve", { versionId: version.id });

    history.bills.reverse();
    history.bills.unshift(JANUARY);
    expect(numberOf(await learning.download(run("cron:2"), session, noRecovery))).toBe(JANUARY.number);
    expect(recent(learning)[0]).toMatchObject({ path: "replay", modelCalls: 0 });
    expect(recent(learning)[1]).toMatchObject({ path: "teach", modelCalls: 0, interventions: 1 });
  });

  test("the original adapter stays first while it works, while paused and with recovery off", async () => {
    const { learning, session } = await setup(null);
    expect(numberOf(await learning.download(context("run_1").ctx, session, noRecovery))).toBe(NOVEMBER.number);
    expect(hits.filter((hit) => hit.endsWith(".pdf"))).toEqual(["GET /invoice.pdf"]);
    expect(workflow(learning)).toMatchObject({ active: null, candidates: 0 });
    expect(recent(learning)[0]).toMatchObject({ path: "adapter", modelCalls: 0, outcome: "succeeded" });
  });

  test("a changed portal is reported, not repaired, when the owner turned recovery off or paused the workflow", async () => {
    const { learning, session } = await setup();
    await learned(learning, session);
    const { id } = workflow(learning);
    learning.command("pause", { workflowId: id });
    await expect(learning.download(context("run_1").ctx, session, noRecovery)).rejects.toThrow(/^layout_changed$/);
    learning.command("resume", { workflowId: id });
    learning.command("disable", { workflowId: id });
    expect(numberOf(await learning.download(context("run_2").ctx, session, noRecovery))).toBe("FX-2026-0043");
    learning.command("rollback", { workflowId: id, versionId: workflow(learning).active!.id });
    await expect(learning.download(context("run_3").ctx, session, noRecovery)).rejects.toThrow(/^layout_changed$/);
    expect(noRecovery).not.toHaveBeenCalled();
  });

  test("one sign-in serves every later run, also after Chromium and the portal restart", async () => {
    migrateLearning(database.sqlite);
    const memory = path.join(dir, "sessions.json");
    const history = exampleHistory();
    const start = () => portal(history, undefined, memory);
    const first = await start();
    let session = await open(first.origin);
    await signIn(session);
    let learning = new Learning(database, path.join(dir, "learning"));
    await learned(learning, session);
    expect(statSync(memory).mode & 0o777).toBe(0o600);
    for (const next of [JANUARY, bill("FX-2027-0002", "2027-02")]) {
      await session.close();
      await first.close().catch(() => {});
      const { origin } = await start();
      learning = new Learning(database, path.join(dir, "learning"));
      history.bills.unshift(next);
      session = await createBrowserFactory(root, origin)({ provider: "fixture", account: "DEMO-001", recipient: "", shareBps: 0 }, never) as PortalSession;
      closers.push(() => session.close());
      expect(await session.check()).toBe("signed_in");
      expect(numberOf(await learning.download(context(`run_${next.period}`).ctx, session, noRecovery))).toBe(next.number);
    }
    expect(hits.filter((hit) => hit === "POST /login")).toEqual([]);
    expect(readFileSync(memory, "utf8")).not.toContain(FIXTURE_LOGIN.code);
  });
});
