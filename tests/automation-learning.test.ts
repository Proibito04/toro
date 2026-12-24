import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { StagedDownloads } from "../src/automations/learning/downloads.js";
import { Learning, migrateLearning } from "../src/automations/learning/index.js";
import { outline, pageState, resolve, savePage, type Control, type PageModel, type SavedPage } from "../src/automations/learning/page.js";
import { providerFor } from "../src/automations/learning/provider.js";
import { LearningStore } from "../src/automations/learning/store.js";
import { preview, validate } from "../src/automations/learning/validate.js";
import { buildStep, isStableName, TASK, withTarget, workflowSchema, type ControlStep, type Target, type Workflow } from "../src/automations/learning/workflow.js";
import { AutomationStore } from "../src/automations/store.js";
import { context, database, dir, openDatabase, parameters } from "./automation-learning-harness.js";
import { SITE_ID, sitePdf, siteProvider } from "./automation-site-fixture.js";

/** Everything here runs without a browser. */

const PDF: Target = { role: "button", name: "Download PDF", exact: true };
const LINK: Target = { role: "link", name: "Scarica documento", exact: true };
const open = buildStep("open_documents", "documents", { action: "navigate" });
const download = (target = PDF) => buildStep("download_requested_item", "documents", { action: "download", target, role: "row" }) as ControlStep;
const workflow = (step = download()): Workflow => ({ schema: 1, task: TASK, selection: "latest", steps: [open, step] });

let ref = 0;
const control = (target: Target, over: Partial<Control> = {}): Control => ({
  ref: `e${++ref}`, role: target.role, name: "name" in target ? target.name : null, identifier: null, action: "download", disabled: false, ...over,
});
const page = (targets: Target[] = [PDF], numbers = ["2026-0041", "2026-0043", "2026-0042"]): PageModel => ({
  route: "documents", accounts: ["DEMO-001"], controls: [],
  items: numbers.map((number) => ({
    role: "row", number: `DOC-${number}`, period: `2026-${Number(number.slice(-2)) - 31}`, controls: targets.map((target) => control(target)),
  })),
});
const WANTED = { number: "DOC-2026-0043", period: "2026-12" };
const saved = (targets?: Target[]): SavedPage[] => [savePage("download_requested_item", page(targets), WANTED)];

describe("workflow schema", () => {
  test("accepts what the recorder writes and survives storage", () => {
    expect(workflowSchema.parse(JSON.parse(JSON.stringify(workflow())))).toEqual(workflow());
  });

  const step = download() as unknown as Record<string, unknown>;
  test.each([
    ["an unknown field", { ...workflow(), script: "alert(1)" }],
    ["an unknown step field", { ...workflow(), steps: [open, { ...step, xpath: "/html/body/a[2]" }] }],
    ["an unknown action", { ...workflow(), steps: [open, { ...step, action: "pay" }] }],
    ["an unknown route", { ...workflow(), steps: [open, { ...step, route: "https://example.com" }] }],
    ["a missing check of the result", { ...workflow(), steps: [open, { ...step, requiresAfter: ["verified_pdf"] }] }],
    ["an invented condition", { ...workflow(), steps: [open, { ...step, requires: ["anything_goes"] }] }],
    ["the first of several items", { ...workflow(), steps: [open, { ...step, scope: { ...(step.scope as object), expectedMatches: 3 } }] }],
    ["an item matched by its number only", { ...workflow(), steps: [open, { ...step, scope: { role: "row", match: { invoice_number: { param: "invoiceNumber" } }, expectedMatches: 1 } }] }],
    ["a stored value", { ...workflow(), steps: [open, { ...step, target: { ...PDF, name: "Download DOC-2026-0043" } }] }],
    ["a partial name", { ...workflow(), steps: [open, { ...step, target: { ...PDF, exact: false } }] }],
    ["another action after the download", { ...workflow(), steps: [download(), open] }],
    ["no download", { ...workflow(), steps: [open] }],
    ["a repeated alternative", { ...workflow(), steps: [open, { ...step, alternatives: [PDF] }] }],
  ])("refuses %s", (_, definition) => {
    expect(workflowSchema.safeParse(definition).success).toBe(false);
  });

  test("a name is stable only without values, amounts and addresses", () => {
    for (const name of ["Download PDF", "Download document", "Download {invoiceNumber}", "Copy 2"]) expect(isStableName(name), name).toBe(true);
    for (const name of ["", "42", "Statement 2026", "Pay € 83", "Total 83,41", "rudy@example.com", "x".repeat(81), "{account}", "a\nb"]) {
      expect(isStableName(name), name).toBe(false);
    }
  });
});

describe("reading a page", () => {
  const provider = siteProvider();
  const cell = (...children: unknown[]) => ({ role: "cell", children });
  const link = (name: string, id: string) => ({ role: "link", name, ref: id, url: "/documents/x.pdf" });

  test("keeps each control with its own item, whatever holds it, and ignores the rest of the page", () => {
    const { items, controls } = outline([{ role: "generic", children: [
      { role: "complementary", children: [link("Banner", "a1")] },
      { role: "main", children: [
        link("Documents", "m1"),
        { role: "row", children: [{ role: "columnheader", name: "Number" }, { role: "columnheader", name: "Period" }] },
        { role: "row", children: [cell("DOC-2026-0042"), cell("2026-11"), cell(link("PDF", "r1"))] },
        { role: "listitem", children: ["DOC-2026-0041 2026-10", link("PDF", "l1")] },
        { role: "article", children: [{ role: "listitem", children: ["DOC-2026-0040"] }, { role: "listitem", children: ["2026-09"] }, link("PDF", "c1")] },
        // Two numbers: nobody can say which item this is
        { role: "row", children: [cell("DOC-2026-0039"), cell("DOC-2026-0038"), cell("2026-08"), cell(link("PDF", "x1"))] },
      ] },
    ] }], provider);
    expect(items.map((item) => [item.role, item.number, item.period, item.controls.map((c) => c.ref)])).toEqual([
      ["row", "DOC-2026-0042", "2026-11", ["r1"]], ["listitem", "DOC-2026-0041", "2026-10", ["l1"]], ["article", "DOC-2026-0040", "2026-09", ["c1"]],
    ]);
    expect(controls.map((item) => item.ref)).toEqual(["m1", "x1"]);
  });

  test("finds exactly one control or says why not", () => {
    const step = { ...download(), alternatives: [LINK] } as ControlStep;
    expect(resolve(step, page(), WANTED)).toMatchObject({ kind: "found", used: 0 });
    expect(resolve(step, page([LINK]), WANTED)).toMatchObject({ kind: "found", used: 1 });
    expect(resolve(step, page([{ ...PDF, name: "Other" }]), WANTED)).toEqual({ kind: "missing" });
    expect(resolve(step, page([PDF, PDF]), WANTED)).toEqual({ kind: "ambiguous_control" });
    expect(resolve(step, page([PDF], ["2026-0043", "2026-0043"]), WANTED)).toEqual({ kind: "ambiguous_item" });
    expect(resolve(step, page(), { ...WANTED, period: "2026-11" })).toEqual({ kind: "ambiguous_item" });
    expect(resolve(step, page(), { ...WANTED, number: "DOC-2026-0099" })).toEqual({ kind: "item_not_found" });
    const forbidden = page();
    forbidden.items[1].controls = [control(PDF, { action: null })];
    expect(resolve(step, forbidden, WANTED)).toEqual({ kind: "navigation_blocked" });
    forbidden.items[1].controls = [control(PDF, { disabled: true })];
    expect(resolve(step, forbidden, WANTED)).toEqual({ kind: "control_disabled" });
  });

  test("a redraw or another order is the same state, a new label is not", () => {
    const state = pageState(page(), WANTED);
    expect(pageState({ ...page(), items: page().items.reverse() }, WANTED)).toBe(state);
    expect(pageState(page([LINK]), WANTED)).not.toBe(state);
  });

  test("what is saved for later tests has no item number, reference or private label", () => {
    const model = page();
    model.controls = [control({ role: "link", name: "Rossi Rodolfo", exact: true }, { action: null })];
    const text = JSON.stringify(savePage("download_requested_item", model, WANTED));
    expect(text).not.toMatch(/DOC-|2026|DEMO|Rossi|"e\d+"/);
    expect(text).toContain("Download PDF");
  });
});

describe("offline validation", () => {
  test("passes the recorded steps and shows a preview that touches nothing", () => {
    const result = validate(workflow(), saved(), null);
    expect(result).toMatchObject({ passed: true, compatible: null });
    expect(result.checks.map((check) => check.name)).toEqual([
      "changed_page", "next_item_reordered", "duplicate_item", "duplicate_control", "wrong_account_page", "wrong_account_document",
    ]);
    expect(preview(workflow(), saved())).toEqual({ stopped: null, steps: [
      { step: "open_documents", action: "navigate", target: null, alternative: null },
      { step: "download_requested_item", action: "download", target: 'button "Download PDF"', alternative: null },
    ] });
  });

  test("a repair has to work on the changed page, and on the old one or the owner decides", () => {
    const repaired = workflow(withTarget(download(), LINK));
    expect(validate(repaired, saved([LINK]), saved())).toMatchObject({ passed: true, compatible: true });
    expect(validate(workflow(download(LINK)), saved([LINK]), saved())).toMatchObject({ passed: true, compatible: false });
    expect(validate(workflow(), saved([LINK]), saved())).toMatchObject({ passed: false, compatible: true });
    expect(validate(workflow(), [], null).passed).toBe(false);
  });
});

describe("versions", () => {
  const account = { siteId: SITE_ID, account: "DEMO-001" };
  let store: LearningStore;
  let learning: Learning;
  let id: string;
  const candidate = (definition: Workflow, targets: Target[], parentId: string | null = store.workflow(id).activeVersion, source: "repair" | "discovery" = "repair") =>
    store.addCandidate(id, { parentId, source, definition, pages: saved(targets), runId: null });
  const statuses = () => store.versions(id).map((version) => `${version.number}:${version.status}`);

  beforeEach(() => {
    store = new LearningStore(database);
    learning = new Learning(database, path.join(dir, "learning"));
    id = store.workflowFor(providerFor(SITE_ID)!, account.account).id;
  });
  const approveFirst = () => {
    const first = candidate(workflow(), [PDF], null, "discovery");
    learning.command("approve", { versionId: first.id });
    return first;
  };

  test("belong to one account and one adapter revision, and cannot be edited or deleted", () => {
    const first = candidate(workflow(), [PDF], null, "discovery");
    expect(store.workflowFor({ ...providerFor(SITE_ID)!, revision: "site-2" }, account.account).id).not.toBe(id);
    expect(store.workflowFor(providerFor(SITE_ID)!, "DEMO-002").id).not.toBe(id);
    for (const table of ["automation_workflow_versions", "automation_workflow_decisions"]) {
      expect(() => database.sqlite.exec(`UPDATE ${table} SET created_at = ''`)).toThrow("immutable");
      expect(() => database.sqlite.exec(`DELETE FROM ${table}`)).toThrow("immutable");
    }
    expect(store.version(first.id)).toMatchObject({ number: 1, status: "candidate", change: "first" });
    migrateLearning(database.sqlite);
    expect(statuses()).toEqual(["1:candidate"]);
  });

  test("of two repairs of the same version only one becomes active, also from two processes", () => {
    approveFirst();
    const a = candidate(workflow(withTarget(download(), LINK)), [LINK]);
    const other: Target = { ...LINK, name: "Ottieni copia" };
    const b = candidate(workflow(withTarget(download(), other)), [other]);
    openDatabase();
    const second = new Learning(database, dir);
    expect(second.command("approve", { versionId: a.id })).toMatchObject({ activated: true, workflow: { active: { number: 2 } } });
    expect(learning.command("approve", { versionId: b.id })).toMatchObject({ activated: false, reason: "stale", workflow: { active: { number: 2 } } });
    expect(statuses()).toEqual(["3:stale", "2:active", "1:superseded"]);
    expect(() => learning.command("approve", { versionId: b.id })).toThrow("not_a_candidate");
    // The owner still wants it: the same steps again, on top of what is active now
    const again = learning.command("propose", { workflowId: id, definition: b.definition }) as { id: string; validation: object };
    expect(again.validation).toMatchObject({ passed: true, compatible: false });
    expect(learning.command("approve", { versionId: again.id, acceptIncompatible: true })).toMatchObject({ activated: true });
  });

  test("a rollback restores the version before it, then the adapter, and never by surprise", () => {
    const first = approveFirst();
    const next = candidate(workflow(withTarget(download(), LINK)), [LINK]);
    learning.command("approve", { versionId: next.id });
    expect(() => learning.command("rollback", { workflowId: id, versionId: first.id })).toThrow("version_changed");
    expect(learning.command("rollback", { workflowId: id, versionId: next.id })).toMatchObject({ active: { id: first.id } });
    expect(statuses()).toEqual(["2:superseded", "1:active"]);
    expect(learning.command("rollback", { workflowId: id, versionId: first.id, unsafe: true })).toMatchObject({ active: null });
    expect(store.isRevoked(first.id)).toBe(true);
    expect(() => learning.command("rollback", { workflowId: id, versionId: first.id })).toThrow("version_changed");
  });

  test("only a compatible repair of a name may activate itself, and only when the owner allowed it", () => {
    approveFirst();
    const row = () => store.workflow(id);
    const repair = candidate(workflow(withTarget(download(), LINK)), [LINK]);
    expect(store.mayPromote(row(), repair)).toBe(false);
    learning.command("policy", { workflowId: id, autoPromote: true });
    expect(store.mayPromote(row(), repair)).toBe(true);
    expect(store.mayPromote(row(), candidate(workflow(download(LINK)), [LINK]))).toBe(false);
    const moved = { ...workflow(), steps: [buildStep("open_menu", "account", { action: "click", target: { ...LINK, name: "Documents" }, to: "documents" }), download()] };
    expect(candidate(moved, [PDF])).toMatchObject({ change: "workflow" });
    const proposal = learning.command("propose", { workflowId: id, definition: workflow(withTarget(download(), { ...LINK, name: "Copy" })) }) as { id: string };
    expect(store.mayPromote(row(), store.version(proposal.id))).toBe(false);
  });

  test("a version that failed its tests or was rejected cannot be approved", () => {
    const broken = candidate(workflow(), [LINK], null, "discovery");
    expect(() => learning.command("approve", { versionId: broken.id })).toThrow("validation_failed");
    expect(learning.command("reject", { versionId: broken.id })).toMatchObject({ status: "rejected" });
    expect(() => learning.command("approve", { versionId: broken.id })).toThrow("not_a_candidate");
    expect(learning.command("review", {})).toEqual([]);
  });

  test("commands show masked accounts, compare versions and refuse anything unknown", () => {
    const first = approveFirst();
    const next = candidate(workflow(withTarget(download(), LINK)), [LINK]);
    expect(learning.command("compare", { from: first.id, to: next.id })).toMatchObject({ changes: [
      { step: "download_requested_item", kind: "target", from: 'button "Download PDF"', to: 'link "Scarica documento"' },
      { step: "download_requested_item", kind: "alternatives", from: null, to: 'button "Download PDF"' },
    ] });
    expect(learning.command("preview", { versionId: next.id })).toMatchObject({ live: false, stopped: null });
    const everything = JSON.stringify([
      learning.command("list", {}), learning.command("inspect", { workflowId: id }), learning.command("inspect", { versionId: next.id }), learning.command("metrics", {}),
    ]);
    expect(everything).toContain("••••-001");
    expect(everything).not.toMatch(/DEMO|DOC-/);
    expect(() => learning.command("purge", {})).toThrow();
    expect(() => learning.command("approve", { versionId: next.id, force: true })).toThrow();
    expect(() => learning.command("inspect", { versionId: "wfv_000000000000" })).toThrow(expect.objectContaining({ statusCode: 404 }));
  });

  test("teaching belongs to a saved site automation", () => {
    const automations = new AutomationStore(database);
    const { id: automationId } = automations.create({ name: "Document sync", handler: "site_doc", version: 1, parameters, trigger: { kind: "manual" }, mode: "live" }, null);
    expect(learning.command("teach", { automationId, selection: "latest" })).toMatchObject({ id, pending: "teach" });
    expect(learning.command("cancel", { workflowId: id })).toMatchObject({ pending: null });
    expect(() => learning.command("learn", { automationId: "auto_unknown" })).toThrow(expect.objectContaining({ statusCode: 404 }));
    learning.command("pause", { workflowId: id });
    expect(() => learning.command("teach", { automationId })).toThrow("workflow_paused");
  });

  test("the metrics suggest the alternative that keeps working, and leave unknown usage unknown", () => {
    const first = candidate(workflow({ ...download(), alternatives: [LINK] } as ControlStep), [PDF], null, "discovery");
    learning.command("approve", { versionId: first.id });
    for (let run = 0; run < 3; run++) {
      store.saveRun(`run_${run}`, id, first.id, "replay");
      store.located(id, "download_requested_item", 'button "Download PDF"', false);
      store.located(id, "download_requested_item", 'link "Scarica documento"', true);
      store.finishRun(`run_${run}`, run === 2 ? "portal_unavailable" : null, 40);
    }
    store.updateRun("run_1", { modelCalls: null, tokens: null });
    const [metrics] = learning.command("metrics", { workflowId: id }) as Record<string, unknown>[];
    expect(metrics).toMatchObject({
      runs: 3, succeeded: 2, successRate: 2 / 3, suggestions: [{ step: "download_requested_item", first: 'link "Scarica documento"' }],
      recent: [{ failure: "portal_unavailable", nextAction: "retry" }, { modelCalls: null, tokens: null, nextAction: "none" }, { modelCalls: 0, durationMs: 40 }],
    });
  });
});

describe("staged downloads", () => {
  test("a press that asked nobody may be repeated, one that may have been answered may not", () => {
    const samplePdf = sitePdf();
    const downloads = new StagedDownloads(database.sqlite, dir, { extension: ".pdf" });
    mkdirSync(path.join(dir, "staged"), { mode: 0o700 });
    downloads.arm("run_1");
    expect(() => downloads.arm("run_1")).toThrow("UNIQUE");
    expect(downloads.open("run_1")).toBeNull();
    const second = downloads.arm("run_1");
    downloads.settle(second, "requested");
    writeFileSync(path.join(dir, "staged", `${second}.pdf.part`), "half a file");
    expect(() => downloads.open("run_1")).toThrow("unverified");
    expect(readdirSync(path.join(dir, "staged"))).toEqual([]);

    // Toro died after the file was complete and before it noted that
    const third = downloads.arm("run_2");
    downloads.stage(third, samplePdf);
    downloads.settle(third, "requested");
    expect(downloads.open("run_2")?.bytes).toEqual(samplePdf);
    downloads.settle(third, "archived");
    expect(readdirSync(path.join(dir, "staged"))).toEqual([]);
  });

  test("a session without a learned page keeps its own download", async () => {
    const samplePdf = sitePdf();
    const learning = new Learning(database, dir);
    const session = { download: vi.fn(async () => samplePdf) };
    expect(await learning.download(context().ctx, session as never, async () => {})).toEqual(samplePdf);
    expect(session.download).toHaveBeenCalledOnce();
    expect(learning.command("list", {})).toEqual([]);
  });
});
