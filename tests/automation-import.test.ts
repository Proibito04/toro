import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Automation, Run } from "../src/automations/contracts.js";
import { LocalImports, MAX_IMPORT_BYTES } from "../src/automations/imports.js";
import { context, fakeStore, PDF, workspace } from "./automation-import-fixture.js";

let space: ReturnType<typeof workspace>;
let fake: ReturnType<typeof fakeStore>;
let imports: LocalImports;

beforeEach(() => {
  space = workspace();
  fake = fakeStore();
  fake.addConfig();
  imports = new LocalImports(space.database, fake.store, space.root);
});
afterEach(() => {
  vi.restoreAllMocks();
  space.dispose();
});

const only = () => path.join(space.directory, space.files()[0]!);
const age = (file: string, minutes: number) => {
  const time = new Date(Date.now() - minutes * 60_000);
  fs.utimesSync(file, time, time);
};
/** Nothing on disk, no reference and no run: a refused import leaves no trace. */
const expectNothingStaged = (runs = 0) => {
  expect(space.files()).toEqual([]);
  expect(space.markers()).toEqual([]);
  expect(fake.runs.size).toBe(runs);
};

describe("stage", () => {
  it("queues a new run that reads exactly the given document", () => {
    const run = imports.stage("auto_bill", 3, PDF);
    expect(run).toMatchObject({ automationId: "auto_bill", revision: 3, status: "queued", preview: false });
    expect(run.eventKey).toMatch(/^import:imp_[0-9a-f]{12}$/);
    expect(imports.read(context(run))).toEqual(PDF);
  });

  it("gives every import its own event, file and run", () => {
    const [first, second] = [imports.stage("auto_bill", 3, PDF), imports.stage("auto_bill", 3, PDF)];
    expect(second.id).not.toBe(first.id);
    expect(second.eventKey).not.toBe(first.eventKey);
    expect(space.files()).toHaveLength(2);
  });

  it("uses generated names and owner-only permissions", () => {
    imports.stage("auto_bill", 3, PDF);
    expect(space.files()).toEqual([expect.stringMatching(/^imp_[0-9a-f]{12}\.pdf$/)]);
    expect(fs.statSync(space.directory).mode & 0o777).toBe(0o700);
    expect(fs.statSync(only()).mode & 0o777).toBe(0o600);
  });

  it("keeps the document out of the database", () => {
    const secret = "IBAN-SYNTHETIC-0001";
    imports.stage("auto_bill", 3, Buffer.from(`%PDF-1.4\n${secret}\n%%EOF`));
    space.database.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    expect(fs.readFileSync(space.dbPath).includes(secret)).toBe(false);
  });

  it("continues a waiting run instead of its login, keeping its identity and checkpoint", () => {
    const waiting = fake.addRun("waiting_for_login");
    const run = imports.stage("auto_bill", 3, PDF, waiting.id);
    expect(run).toEqual({ ...waiting, status: "queued", result: "import_staged" });
    expect(fake.runs.size).toBe(1);
    expect(imports.read(context(run))).toEqual(PDF);
  });

  it("lets only one import resolve a waiting run", () => {
    const { id } = fake.addRun("waiting_for_login");
    const run = imports.stage("auto_bill", 3, PDF, id);
    expect(() => imports.stage("auto_bill", 3, Buffer.from("%PDF-other"), id)).toThrow("not waiting for a login");
    expect(space.files()).toHaveLength(1);
    expect(imports.read(context(run))).toEqual(PDF);
  });

  it.each(["queued", "running", "waiting_for_approval", "review", "uncertain", "failed", "cancelled", "succeeded",
    "rejected", "expired"] as const)("does not touch a run that is %s", status => {
    const { id } = fake.addRun(status);
    expect(() => imports.stage("auto_bill", 3, PDF, id)).toThrow("not waiting for a login");
    expect(fake.runs.get(id)!.status).toBe(status);
    expectNothingStaged(1);
  });

  it.each<[string, Partial<Run>]>([
    ["another automation", { automationId: "auto_other" }], ["an older revision", { revision: 2 }], ["a preview", { preview: true }],
  ])("refuses a waiting run of %s", (_name, over) => {
    const { id } = fake.addRun("waiting_for_login", over);
    expect(() => imports.stage("auto_bill", 3, PDF, id)).toThrow("does not belong");
    expect(fake.runs.get(id)!.status).toBe("waiting_for_login");
    expectNothingStaged(1);
  });

  it.each<[string, Partial<Automation>, string]>([
    ["edited after the review", { revision: 4 }, "revision 4, not 3"], ["paused", { enabled: false }, "not enabled"],
    ["retired", { retired: true }, "not enabled"], ["in preview mode", { mode: "preview" }, "preview mode"],
    ["not a bill", { handler: "heartbeat" }, "Only bill"],
  ])("refuses an automation that is %s, with and without a waiting run", (_name, over, message) => {
    fake.addConfig(over);
    const { id } = fake.addRun("waiting_for_login");
    expect(() => imports.stage("auto_bill", 3, PDF)).toThrow(message);
    expect(() => imports.stage("auto_bill", 3, PDF, id)).toThrow(message);
    expect(fake.runs.get(id)!.status).toBe("waiting_for_login");
    expectNothingStaged(1);
  });

  it("refuses unknown IDs, other formats and oversized documents", () => {
    expect(() => imports.stage("../../etc", 3, PDF)).toThrow("Not found");
    expect(() => imports.stage("auto_bill", 3, PDF, "../run")).toThrow("Not found");
    expect(() => imports.stage("auto_bill", 3, Buffer.alloc(0))).toThrow("not a PDF");
    expect(() => imports.stage("auto_bill", 3, Buffer.from("-----BEGIN KEY-----"))).toThrow("not a PDF");
    expect(() => imports.stage("auto_bill", 3, Buffer.concat([PDF, Buffer.alloc(MAX_IMPORT_BYTES)]))).toThrow("larger than");
    expectNothingStaged();
  });

  it("removes the file when the run cannot be admitted or the disk fails", () => {
    vi.spyOn(fake.store, "admit").mockImplementationOnce(() => { throw new Error("busy"); });
    expect(() => imports.stage("auto_bill", 3, PDF)).toThrow("busy");
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("ENOSPC"); });
    expect(() => imports.stage("auto_bill", 3, PDF)).toThrow("ENOSPC");
    expectNothingStaged();
  });

  it("does not queue a run whose file was removed before the commit", () => {
    vi.spyOn(fs, "accessSync").mockImplementationOnce(() => { throw new Error("ENOENT"); });
    expect(() => imports.stage("auto_bill", 3, PDF)).toThrow("ENOENT");
    expectNothingStaged();
  });
});

describe("folder", () => {
  it("must be absolute and outside the checkout, also through a link", () => {
    const link = path.join(space.base, "link");
    fs.symlinkSync(process.cwd(), link);
    const open = (root: string) => () => new LocalImports(space.database, fake.store, root);
    expect(open("automations")).toThrow("absolute");
    expect(open(path.join(process.cwd(), "data"))).toThrow("outside");
    expect(open(path.join(link, "not/yet/there"))).toThrow("outside");
    expect(open(`${process.cwd()}-data`)).not.toThrow();
    expect(fs.existsSync(path.join(process.cwd(), "data/imports"))).toBe(false);
  });

  it("is refused when others can open it or it is a link", () => {
    fs.mkdirSync(space.directory, { recursive: true });
    fs.chmodSync(space.directory, 0o750);
    expect(() => imports.stage("auto_bill", 3, PDF)).toThrow("Only the user running Toro");
    fs.rmdirSync(space.directory);
    const target = path.join(space.base, "elsewhere");
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, space.directory);
    expect(() => imports.stage("auto_bill", 3, PDF)).toThrow("Only the user running Toro");
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fake.runs.size).toBe(0);
  });
});

describe("read", () => {
  it("is null for a run without an import, and creates nothing", () => {
    expect(imports.read(context(fake.addRun("running")))).toBeNull();
    expect(fs.existsSync(space.root)).toBe(false);
  });

  it("does not offer one run's document to another", () => {
    imports.stage("auto_bill", 3, PDF);
    expect(imports.read(context(fake.addRun("running")))).toBeNull();
  });

  it("fails instead of falling back when the document is altered or missing", () => {
    const run = imports.stage("auto_bill", 3, PDF);
    fs.appendFileSync(only(), "x");
    expect(() => imports.read(context(run))).toThrow("has changed");
    fs.rmSync(only());
    expect(() => imports.read(context(run))).toThrow("ENOENT");
  });
});

describe("sweep", () => {
  it("does nothing before the first import", () => {
    imports.sweep();
    expect(fs.existsSync(space.root)).toBe(false);
  });

  it.each(["succeeded", "cancelled", "rejected", "expired", "uncertain"] as const)("deletes the input of a run that is %s", status => {
    const run = imports.stage("auto_bill", 3, PDF);
    fake.runs.get(run.id)!.status = status;
    imports.sweep();
    expectNothingStaged(1);
    expect(imports.read(context(run))).toBeNull();
  });

  it.each(["queued", "running", "waiting_for_login", "waiting_for_approval", "review", "failed"] as const)(
    "keeps the input of a run that is %s, however old", status => {
      const run = imports.stage("auto_bill", 3, PDF);
      fake.runs.get(run.id)!.status = status;
      age(only(), 60 * 24 * 365);
      imports.sweep();
      expect(imports.read(context(run))).toEqual(PDF);
    });

  it.each([{ revision: 4 }, { retired: true }])("deletes a failed run's input once a retry is impossible (%j)", over => {
    fake.runs.get(imports.stage("auto_bill", 3, PDF).id)!.status = "failed";
    fake.addConfig(over);
    imports.sweep();
    expectNothingStaged(1);
  });

  it("removes what an interrupted import left, but not one in progress or files it did not create", () => {
    const run = imports.stage("auto_bill", 3, PDF);
    const [stale, recent, foreign] = ["imp_000000000001.pdf", "imp_000000000002.pdf", "notes.pdf"]
      .map(name => path.join(space.directory, name));
    for (const file of [stale!, recent!, foreign!]) fs.writeFileSync(file, "%PDF-");
    age(stale!, 11);
    age(foreign!, 11);
    imports.sweep();
    expect([stale, recent, foreign].map(file => fs.existsSync(file!))).toEqual([false, true, true]);
    expect(imports.read(context(run))).toEqual(PDF);
  });
});
