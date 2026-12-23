import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createBillHandler } from "../src/automations/billing/index.js";
import { exampleHistory } from "../src/automations/browser/index.js";
import type { Execution } from "../src/automations/contracts.js";
import { Learning, migrateLearning, type RecoveryRequest } from "../src/automations/learning/index.js";
import { context, database, dir, fakeBridge, invoices, openDatabase } from "./automation-billing-harness.js";
import { describeLive, open, signIn } from "./automation-browser-live.js";
import { agent, documents, learned, noRecovery, NOVEMBER, pdf, portal, recent, setup, workflow, numberOf } from "./automation-learning-harness.js";

describeLive("interrupted bill downloads", () => {
  test("a finished download survives the death of the process and is pressed once", async () => {
    const { learning, session } = await setup();
    await learned(learning, session);
    const { ctx, guard } = context("run_1");
    // The worker loses its lease between the download and the checkpoint
    const checkpoint = vi.spyOn(ctx, "checkpoint").mockImplementation((step) => {
      if (step.endsWith("download_requested_bill")) throw new Error("killed");
    });
    await expect(learning.download(ctx, session, noRecovery)).rejects.toThrow("killed");
    expect(checkpoint).toHaveBeenCalled();
    await session.close();
    const staged = path.join(dir, "learning", "staged");
    expect(statSync(staged).mode & 0o777).toBe(0o700);
    database.close();
    openDatabase();
    migrateLearning(database.sqlite);

    const restarted = new Learning(database, path.join(dir, "learning"));
    const approvals = fakeBridge();
    const handler = createBillHandler({
      database, archiveRoot: path.join(dir, "archive"), attachment: async () => null, approvals,
      portal: { open: (next: Execution) => restarted.download(next, session, noRecovery), close: async () => {} },
    });
    expect(await handler.execute(context("run_1").ctx)).toMatchObject({ status: "waiting_for_approval" });
    expect(documents()).toBe(1);
    expect(invoices()).toHaveLength(1);
    expect(approvals.propose).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalled();
    // The archive has it now
    await restarted.download(context("run_2").ctx, { download: async () => NOVEMBER.pdf } as never, noRecovery);
    await expect(restarted.download(context("run_3").ctx, session, noRecovery)).rejects.toThrow(/^browser_closed$/);
    expect(readdirSync(staged).filter((name) => readFileSync(path.join(staged, name)).equals(exampleHistory().bills[1].pdf))).toHaveLength(1);
  });

  test("an outage is retried with the same workflow, and a lost answer is never asked for twice", async () => {
    let mode: "ok" | "503" | "cut" | "hang" = "ok";
    let release = () => {};
    const { learning, session, fixture } = await setup(exampleHistory(), (request, response) => {
      if (!request.url?.includes(".pdf") || mode === "ok") return false;
      if (mode === "503") response.writeHead(503).end();
      else if (mode === "cut") response.destroy();
      else release = () => response.destroy();
      return true;
    });
    await learned(learning, session);
    for (const outage of ["503", "cut"] as const) {
      mode = outage;
      await expect(learning.download(context(`run_${outage}`).ctx, session, noRecovery).then(numberOf)).rejects.toThrow(/^portal_unavailable$/);
      mode = "ok";
      expect(numberOf(await learning.download(context(`run_${outage}`).ctx, session, noRecovery))).toBe("FX-2026-0043");
    }

    mode = "hang";
    const { ctx, abort } = context("run_lost");
    const before = documents();
    const lost = learning.download(ctx, session, noRecovery);
    const refused = expect(lost).rejects.toThrow(/^aborted$/);
    await vi.waitFor(() => expect(documents()).toBe(before + 1), 5_000);
    abort.abort(new Error("cancelled"));
    await refused;
    release();
    mode = "ok";
    const again = await open(fixture.origin);
    await signIn(again);
    await expect(learning.download(context("run_lost").ctx, again, noRecovery)).rejects.toThrow(/^unverified$/);
    expect(documents()).toBe(before + 1);
    expect(workflow(learning)).toMatchObject({ active: { number: 1 }, candidates: 0 });
  });

  test("a sign-in that expires in the middle stops the replay, asks no model, and the same run finishes after it", async () => {
    let expire = false;
    const running: { fixture?: Awaited<ReturnType<typeof portal>> } = {};
    const { learning, session, fixture } = await setup(exampleHistory(), (request) => {
      if (expire && request.url === "/bills") running.fixture!.signOut();
      return false;
    });
    running.fixture = fixture;
    await learned(learning, session);
    expire = true;
    await expect(learning.download(context("run_1").ctx, session, noRecovery)).rejects.toThrow(/^login_required$/);
    expect(documents()).toBe(0);
    expect(recent(learning)[0]).toMatchObject({ failure: "login_required", nextAction: "sign_in", interventions: 1, modelCalls: 0 });
    expire = false;
    await signIn(session);
    expect(numberOf(await learning.download(context("run_1").ctx, session, noRecovery))).toBe("FX-2026-0043");
    expect(documents()).toBe(1);

    // Also while an agent has the page: it loses it at once, and its verified steps are kept
    const { id } = workflow(learning);
    learning.command("rollback", { workflowId: id, versionId: workflow(learning).active!.id });
    const taken: RecoveryRequest[] = [];
    await expect(learning.download(context("run_2").ctx, session, async (request) => {
      taken.push(request);
      const { controls } = await request.snapshot();
      fixture.signOut();
      await request.act("navigate", controls.find((item) => item.name === "account")!.ref).catch(() => {});
    })).rejects.toThrow(/^login_required$/);
    await expect(taken[0].snapshot()).rejects.toThrow(/^login_required$/);
    expect(JSON.stringify(database.sqlite.prepare("SELECT * FROM automation_learning_runs").all())).not.toMatch(/Password|Codice|000000/);
  });

  test("a version the owner withdraws as unsafe stops the run that is using it", async () => {
    const { learning, session } = await setup();
    await learned(learning, session);
    const { id, active } = workflow(learning);
    await expect(learning.download(context("run_1").ctx, session, noRecovery, {
      event: (step, outcome) => {
        if (step === "open_bill_history" && outcome === "verified") learning.command("rollback", { workflowId: id, versionId: active!.id, unsafe: true });
      },
    })).rejects.toThrow(/^version_revoked$/);
    expect(documents()).toBe(0);
    expect(workflow(learning).active).toBeNull();
  });
});
