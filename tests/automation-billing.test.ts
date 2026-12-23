import fs from "node:fs";
import path from "node:path";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { createBillHandler, fixturePdf } from "../src/automations/billing/index.js";
import { automationInvoices, billingSql } from "../src/db/automation-billing.js";
import { bill } from "./automation-billing-fixture.js";
import { actions, context, database, dir, fakeBridge, files, invoices, parameters, setup } from "./automation-billing-harness.js";

describe("configuration", () => {
  it("accepts only one explicit WhatsApp contact and a whole share", () => {
    const { schema, name, version, triggers } = setup().handler;
    expect({ name, version, triggers }).toEqual({ name: "bill", version: 1, triggers: ["email", "manual"] });
    const valid = (over: object) => schema.safeParse({ ...parameters, ...over }).success;
    expect(valid({})).toBe(true);
    expect(valid({ recipient: "123456789012345@lid" })).toBe(true);
    expect(valid({ shareBps: 10_000 })).toBe(true);
    for (const recipient of ["Martina", "", "390000000001", "120363000000000000@g.us", "status@broadcast", "1@newsletter",
      "390000000001:2@s.whatsapp.net", " 390000000001@s.whatsapp.net", "390000000001@s.whatsapp.net\n"]) {
      expect(valid({ recipient }), recipient).toBe(false);
    }
    for (const shareBps of [0, -1, 10_001, 33.3, "5000", NaN]) expect(valid({ shareBps }), String(shareBps)).toBe(false);
    for (const provider of ["", "../etc", "https://x.test", "Fixture"]) expect(valid({ provider }), provider).toBe(false);
    for (const account of ["", " DEMO", "a\nb", "x".repeat(65)]) expect(valid({ account }), account).toBe(false);
    for (const extra of [{ url: "https://x.test" }, { path: "/etc/passwd" }, { password: "x" }]) {
      expect(valid(extra), JSON.stringify(extra)).toBe(false);
    }
  });

  it("fails without effects when a stored configuration is no longer valid", async () => {
    const t = setup();
    await expect(t.handler.execute(context("run_1", { parameters: { recipient: "nobody" } }).ctx))
      .resolves.toEqual({ status: "failed", result: "invalid_parameters" });
    expect(t.attachment).not.toHaveBeenCalled();
  });
});

describe("a bill that cannot be trusted", () => {
  it.each([
    ["not_a_pdf", Buffer.from("<html>login</html>")],
    ["missing_total", bill("Total", null)],
    ["credit_note", bill("Document", "credit note")],
  ])("goes to review as %s, opens no portal and leaves nothing behind", async (result, document) => {
    const t = setup(document);
    await expect(t.handler.execute(context().ctx)).resolves.toEqual({ status: "review", result });
    expect(t.portal.open).not.toHaveBeenCalled();
    expect(t.approvals.propose).not.toHaveBeenCalled();
    expect(invoices()).toEqual([]);
    expect(files(t.archiveRoot)).toEqual([]);
  });
});

describe("preview", () => {
  it.each([{ preview: true }, { mode: "preview" as const }])("uses the synthetic bill and has no effects (%o)", async (over) => {
    const t = setup();
    await expect(t.handler.execute(context("run_1", over).ctx)).resolves.toEqual({ status: "succeeded", result: "preview_ok" });
    expect(t.attachment).not.toHaveBeenCalled();
    expect(t.portal.open).not.toHaveBeenCalled();
    expect(t.approvals.propose).not.toHaveBeenCalled();
    expect(invoices()).toEqual([]);
    expect(fs.existsSync(t.archiveRoot)).toBe(false);
  });

  it("says when the provider cannot be read yet", async () => {
    const { ctx } = context("run_1", { preview: true, parameters: { provider: "acme-energy" } });
    await expect(setup().handler.execute(ctx)).resolves.toEqual({ status: "review", result: "unsupported_provider" });
  });
});

describe("live run", () => {
  it("archives the bill privately and asks to approve half, rounded down", async () => {
    const t = setup();
    const { ctx, steps } = context();
    await expect(t.handler.execute(ctx)).resolves.toEqual({ status: "waiting_for_approval", result: "approval_requested" });

    const [row] = invoices();
    expect(row).toMatchObject({ number: "FX-2026-0042", year: 2026, totalCents: 8341, runId: "run_1" });
    expect(row.archivedAt).toBeTruthy();
    expect(row.proposedAt).toBeTruthy();
    expect(t.approvals.propose).toHaveBeenCalledExactlyOnceWith(ctx, row.id, expect.objectContaining({ totalCents: 8341 }), 4170);
    expect(files(t.archiveRoot)).toEqual([`${row.id}.pdf`]);
    const file = path.join(t.archiveRoot, `${row.id}.pdf`);
    expect(fs.readFileSync(file).equals(fixturePdf())).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(t.archiveRoot).mode & 0o777).toBe(0o700);
    expect(t.portal.open).not.toHaveBeenCalled();
    expect(steps).toEqual(["retrieve", "validate", "archive", "propose"]);
  });

  it.each([[1, null], [3333, 2780], [9999, 8340], [10_000, 8341]])("a share of %i bps is %s cents", async (shareBps, cents) => {
    const t = setup();
    const outcome = await t.handler.execute(context("run_1", { parameters: { shareBps } }).ctx);
    if (cents === null) expect(outcome).toEqual({ status: "review", result: "share_too_small" });
    else expect(t.approvals.propose.mock.calls[0][3]).toBe(cents);
  });

  it("opens the portal only without an attachment, and waits for the login", async () => {
    const t = setup(null);
    t.portal.open.mockResolvedValueOnce("waiting_for_login");
    await expect(t.handler.execute(context().ctx)).resolves.toEqual({ status: "waiting_for_login", result: "login_required" });
    expect(invoices()).toEqual([]);
    expect(t.portal.close).not.toHaveBeenCalled();
    await expect(t.handler.execute(context().ctx)).resolves.toMatchObject({ status: "waiting_for_approval" });
    expect(t.portal.open).toHaveBeenCalledTimes(2);
  });

  it("asks for review when there is neither an attachment nor a portal", async () => {
    const handler = createBillHandler({ database, archiveRoot: dir, attachment: async () => null, approvals: fakeBridge() });
    await expect(handler.execute(context().ctx)).resolves.toEqual({ status: "review", result: "no_document" });
  });

  it("retries a failed download without leaking its error", async () => {
    const t = setup(null);
    t.attachment.mockRejectedValueOnce(new Error("secret mailbox detail"));
    await expect(t.handler.execute(context().ctx)).resolves.toEqual({ status: "transient", result: "attachment_unavailable" });
    expect(t.portal.open).not.toHaveBeenCalled();
    t.portal.open.mockRejectedValueOnce(new Error("secret portal detail"));
    await expect(t.handler.execute(context().ctx)).resolves.toEqual({ status: "transient", result: "portal_unavailable" });
  });

  it("keeps a bill of another account out of the archive", async () => {
    const t = setup(bill("Account", "OTHER-9"));
    await expect(t.handler.execute(context().ctx)).resolves.toEqual({ status: "review", result: "identity_mismatch" });
    expect(invoices()).toEqual([]);
    expect(files(t.archiveRoot)).toEqual([]);
  });

  it("has no effects once the lease is lost or the run is cancelled during the download", async () => {
    const lost = context();
    const t = setup();
    t.attachment.mockImplementation(async () => {
      lost.guard.mockImplementation(() => { throw new Error("lease lost"); });
      return fixturePdf();
    });
    await expect(t.handler.execute(lost.ctx)).rejects.toThrow("lease lost");

    const cancelled = context("run_2");
    t.attachment.mockImplementation(async () => {
      cancelled.abort.abort(new Error("cancelled"));
      throw new Error("socket closed");
    });
    await expect(t.handler.execute(cancelled.ctx)).rejects.toThrow("cancelled");
    expect(invoices()).toEqual([]);
    expect(files(t.archiveRoot)).toEqual([]);
    expect(actions()).toEqual([]);
  });

  it("does not ask for approval when the lease is lost after archiving", async () => {
    const t = setup();
    const { ctx, guard } = context();
    ctx.checkpoint = (step) => {
      if (step === "propose") guard.mockImplementation(() => { throw new Error("lease lost"); });
    };
    await expect(t.handler.execute(ctx)).rejects.toThrow("lease lost");
    expect(t.approvals.propose).not.toHaveBeenCalled();
    expect(invoices()[0].proposedAt).toBeNull();
  });
});

it("the table can be created twice and matches the Drizzle definition", () => {
  database.sqlite.exec(billingSql);
  const names = (pragma: string) => database.sqlite.prepare(`SELECT name FROM ${pragma}('automation_invoices')`).pluck().all();
  const { columns, indexes } = getTableConfig(automationInvoices);
  expect(names("pragma_table_info")).toEqual(columns.map((column) => column.name));
  expect(names("pragma_index_list")).toEqual(expect.arrayContaining(indexes.map((index) => index.config.name)));
});
