import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fixturePdf } from "../src/automations/billing/index.js";
import { textPdf } from "../src/automations/billing/fixture.js";
import { bill, lines } from "./automation-billing-fixture.js";
import { actions, context, database, dir, files, invoices, openDatabase, setup } from "./automation-billing-harness.js";

describe("the same bill again", () => {
  it("two emails and a portal give one archive and one pending action", async () => {
    const t = setup();
    await t.handler.execute(context("email_1").ctx);
    await expect(t.handler.execute(context("email_2").ctx)).resolves.toEqual({ status: "succeeded", result: "duplicate_invoice" });
    t.attachment.mockResolvedValue(null);
    await expect(t.handler.execute(context("portal_1").ctx)).resolves.toEqual({ status: "succeeded", result: "duplicate_invoice" });
    expect(t.portal.open).toHaveBeenCalledOnce();
    expect(invoices()).toHaveLength(1);
    expect(files(t.archiveRoot)).toHaveLength(1);
    expect(actions()).toEqual([expect.objectContaining({ runId: "email_1", shareCents: 4170, totalCents: 8341 })]);
  });

  it("simultaneous runs still give one archive and one pending action", async () => {
    const t = setup();
    const outcomes = await Promise.all(["a", "b", "c"].map((id) => t.handler.execute(context(id).ctx)));
    expect(outcomes.map((o) => o.status).sort()).toEqual(["succeeded", "succeeded", "waiting_for_approval"]);
    expect(files(t.archiveRoot)).toHaveLength(1);
    expect(actions()).toHaveLength(1);
  });

  it("a changed document goes to review and never replaces the archived one", async () => {
    const t = setup();
    await t.handler.execute(context("run_1").ctx);
    const before = invoices();
    // Another amount, then the same data in a file with other bytes
    for (const [index, changed] of [bill("Total", "EUR 99.99"), textPdf([...lines, "Reprinted"])].entries()) {
      t.attachment.mockResolvedValue(changed);
      await expect(t.handler.execute(context(`run_${index + 2}`).ctx)).resolves.toEqual({ status: "review", result: "invoice_conflict" });
    }
    expect(invoices()).toEqual(before);
    expect(fs.readFileSync(path.join(t.archiveRoot, `${before[0].id}.pdf`)).equals(fixturePdf())).toBe(true);
    expect(actions()).toHaveLength(1);
  });

  it("the same number in another year is another bill", async () => {
    const t = setup();
    await t.handler.execute(context("run_1").ctx);
    t.attachment.mockResolvedValue(bill("Period", "2027-11"));
    await expect(t.handler.execute(context("run_2").ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(invoices().map((row) => row.year)).toEqual([2026, 2027]);
  });
});

describe("recovery", () => {
  const stopBeforeApproval = async (t: ReturnType<typeof setup>, runId = "run_1") => {
    t.approvals.propose.mockImplementationOnce(() => { throw new Error("stopped"); });
    await expect(t.handler.execute(context(runId).ctx)).rejects.toThrow("stopped");
  };

  it("resumes from the archive without downloading again", async () => {
    const t = setup(null);
    await stopBeforeApproval(t);
    const [before] = invoices();
    expect(before.proposedAt).toBeNull();
    await expect(t.handler.execute(context().ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(t.portal.open).toHaveBeenCalledOnce();
    expect(invoices()).toEqual([{ ...before, proposedAt: expect.any(String) }]);
    expect(t.approvals.propose.mock.calls.map((call) => call[1])).toEqual([before.id, before.id]);
  });

  it("asks the bridge again, with the same invoice ID, when only the outcome was lost", async () => {
    const t = setup();
    await t.handler.execute(context().ctx);
    await expect(t.handler.execute(context().ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(t.attachment).toHaveBeenCalledOnce();
    expect(new Set(t.approvals.propose.mock.calls.map((call) => call[1])).size).toBe(1);
    expect(actions()).toHaveLength(1);
  });

  it("checks the account again when resuming from the archive", async () => {
    const t = setup();
    await stopBeforeApproval(t);
    await expect(t.handler.execute(context("run_1", { parameters: { account: "OTHER-9" } }).ctx))
      .resolves.toEqual({ status: "review", result: "identity_mismatch" });
    expect(actions()).toEqual([]);
  });

  it("another run can finish a bill whose first run stopped, and the first then finds a duplicate", async () => {
    const t = setup();
    await stopBeforeApproval(t, "run_1");
    await expect(t.handler.execute(context("run_2").ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    await expect(t.handler.execute(context("run_1").ctx)).resolves.toEqual({ status: "succeeded", result: "duplicate_invoice" });
    expect(actions()).toEqual([expect.objectContaining({ runId: "run_2" })]);
    expect(files(t.archiveRoot)).toHaveLength(1);
  });

  it("does not count a bill as proposed when the bridge refuses it", async () => {
    const t = setup();
    t.approvals.propose.mockReturnValueOnce({ status: "review", result: "contact_missing" } as never);
    await expect(t.handler.execute(context("run_1").ctx)).resolves.toEqual({ status: "review", result: "contact_missing" });
    await expect(t.handler.execute(context("run_2").ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
  });

  it("finishes a half-written file, even if the portal prints other bytes the second time", async () => {
    const t = setup(null);
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(t.handler.execute(context().ctx)).resolves.toEqual({ status: "transient", result: "archive_failed" });
    rename.mockRestore();
    const [reserved] = invoices();
    expect(reserved.archivedAt).toBeNull();
    fs.truncateSync(path.join(t.archiveRoot, `${reserved.id}.pdf.part`), 100);

    const reprinted = textPdf([...lines, "Reprinted"]);
    t.portal.open.mockResolvedValue(reprinted);
    await expect(t.handler.execute(context().ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(files(t.archiveRoot)).toEqual([`${reserved.id}.pdf`]);
    expect(fs.readFileSync(path.join(t.archiveRoot, `${reserved.id}.pdf`)).equals(reprinted)).toBe(true);
  });

  it("restores a damaged archive file from the same bill, and never proposes from the damaged one", async () => {
    const t = setup();
    await stopBeforeApproval(t);
    const file = path.join(t.archiveRoot, `${invoices()[0].id}.pdf`);
    fs.writeFileSync(file, bill("Total", "EUR 999.99"));
    await expect(t.handler.execute(context().ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(t.attachment).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file).equals(fixturePdf())).toBe(true);
    expect(t.approvals.propose.mock.lastCall?.[3]).toBe(4170);
  });

  it("survives a kill while the approval is being written", { timeout: 45_000 }, async () => {
    database.close();
    const source = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
    // The child dies inside propose, after inserting the pending action
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createDatabase } from ${source("db/client.ts")};
      import { ApprovalService } from ${source("services/approval.service.ts")};
      import { createBillHandler, fixturePdf } from ${source("automations/billing/index.ts")};
      const [dir, ctx] = [process.argv[1], JSON.parse(process.argv[2])];
      const database = createDatabase(dir + "/toro.db");
      const approvals = new ApprovalService(database);
      const handler = createBillHandler({
        database, archiveRoot: dir + "/invoices", attachment: async () => fixturePdf(),
        approvals: { reconcile() {}, propose() {
          approvals.createPendingAction({ actionType: "send_whatsapp_message", payload: {}, previewText: "" });
          process.kill(process.pid, "SIGKILL");
        } },
      });
      await handler.execute({ ...ctx, signal: new AbortController().signal, guard() {}, checkpoint() {} });
    `, dir, JSON.stringify(context().ctx)], { encoding: "utf8", timeout: 40_000 });
    expect(child.signal, child.stderr).toBe("SIGKILL");

    openDatabase();
    expect(actions()).toEqual([]);
    expect(invoices()).toEqual([expect.objectContaining({ archivedAt: expect.any(String), proposedAt: null })]);
    const t = setup();
    await expect(t.handler.execute(context().ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(t.attachment).not.toHaveBeenCalled();
    expect(actions()).toHaveLength(1);
    expect(files(t.archiveRoot)).toEqual([`${invoices()[0].id}.pdf`]);
  });
});
