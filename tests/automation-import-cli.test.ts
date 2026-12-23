import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importDocument } from "../src/automations/import-cli.js";
import { LocalImports, readBounded } from "../src/automations/imports.js";
import { context, fakeStore, PDF, workspace } from "./automation-import-fixture.js";

let space: ReturnType<typeof workspace>;
let fake: ReturnType<typeof fakeStore>;
beforeEach(() => {
  space = workspace();
  fake = fakeStore();
  fake.addConfig();
});
afterEach(() => space.dispose());

const config = (enabled = true) =>
  ({ TORO_AUTOMATIONS_ENABLED: enabled, TORO_AUTOMATION_DIR: space.root, resolvedDbPath: space.dbPath });

describe("readBounded", () => {
  it("joins the chunks of a document up to the limit", async () => {
    expect(await readBounded(Readable.from([Buffer.from("%PDF"), Buffer.from("-1.4")]), 8)).toEqual(Buffer.from("%PDF-1.4"));
  });

  it("stops an endless input at the limit", async () => {
    let sent = 0;
    const endless = Readable.from((function* () { for (;;) { sent += 1024; yield Buffer.alloc(1024); } })());
    await expect(readBounded(endless, 10 * 1024)).rejects.toThrow("larger than 10240 bytes");
    expect(endless.destroyed).toBe(true);
    expect(sent).toBeLessThan(1024 * 1024);
  });

  it("stops an input that never ends", async () => {
    const silent = new PassThrough();
    silent.write("%PDF-");
    await expect(readBounded(silent, 1024, 20)).rejects.toThrow("did not arrive in time");
    expect(silent.destroyed).toBe(true);
  });
});

describe("importDocument", () => {
  it("stages a new run, or continues a waiting one", async () => {
    const imports = new LocalImports(space.database, fake.store, space.root);
    expect(await importDocument(["auto_bill", "3"], Readable.from([PDF]), config(), () => fake.store))
      .toBe("Document staged. Run run_1 is queued.");
    const { id } = fake.addRun("waiting_for_login");
    expect(await importDocument(["auto_bill", "3", id], Readable.from([PDF]), config(), () => fake.store))
      .toBe(`Document staged. Run ${id} is queued.`);
    for (const run of ["run_1", id]) expect(imports.read(context(fake.runs.get(run)!))).toEqual(PDF);
  });

  it.each([
    [[]], [["auto_bill"]], [["auto_bill", "0"]], [["auto_bill", "latest"]], [["auto_bill", "3.5"]],
    [["auto_bill", "3", ""]], [["auto_bill", "3", "run_1", "/tmp/bill.pdf"]],
  ])("explains itself for the arguments %j", async args => {
    const createStore = vi.fn(() => fake.store);
    await expect(importDocument(args, Readable.from([PDF]), config(), createStore)).rejects.toThrow("Usage:");
    expect(createStore).not.toHaveBeenCalled();
  });

  it("does not wait for a document typed at a terminal", async () => {
    const terminal = Object.assign(new PassThrough(), { isTTY: true });
    await expect(importDocument(["auto_bill", "3"], terminal, config(), () => fake.store)).rejects.toThrow("Usage:");
  });

  it("reads nothing while automations are off", async () => {
    const input = Readable.from([PDF]);
    await expect(importDocument(["auto_bill", "3"], input, config(false), () => fake.store)).rejects.toThrow("Automations are off");
    expect(input.readableDidRead).toBe(false);
  });
});

it("fails as a process with one line, without touching disk, while automations are off", async () => {
  const cwd = path.join(space.base, "cwd");
  fs.mkdirSync(cwd);
  const child = spawn(process.execPath, [
    "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
    fileURLToPath(new URL("../src/automations/import-cli.ts", import.meta.url)), "auto_bill", "3",
  ], { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: space.base }, timeout: 12_000 });
  child.stdin.on("error", () => undefined);
  child.stdin.end(PDF);
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", data => { output.stdout += data; });
  child.stderr.on("data", data => { output.stderr += data; });
  const code = await new Promise(resolve => child.on("close", resolve));
  expect({ code, ...output }).toEqual({ code: 1, stdout: "", stderr: "Automations are off (TORO_AUTOMATIONS_ENABLED)\n" });
  expect(fs.readdirSync(cwd)).toEqual([]);
});
