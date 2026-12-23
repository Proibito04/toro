import { mkdtempSync, rmSync, statSync, symlinkSync, existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createBrowserFactory, FIXTURE_LOGIN, startFixture, VIEW } from "../src/automations/browser/index.js";
import { frameReader, startDisplay } from "../src/automations/browser/display.js";
import { platform } from "../src/automations/browser/preflight.js";
import { openProfile } from "../src/automations/browser/profile.js";

/** Everything here runs without Chromium, Xvfb or FFmpeg. */

const PDF = Buffer.from("%PDF-1.4\nsynthetic\n%%EOF");
const bill = { provider: "fixture", account: "DEMO-001", recipient: "", shareBps: 0 };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "toro-browser-unit-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("portal fixture", () => {
  test("serves the bill only after both factors, with a cookie that ends with the browser", async () => {
    const fixture = await startFixture(PDF);
    try {
      expect(fixture.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      let cookie = "";
      const call = (path: string, fields?: Record<string, string>, origin = fixture.origin) => fetch(fixture.origin + path, {
        method: fields ? "POST" : "GET",
        redirect: "manual",
        headers: { cookie, ...(fields && { origin }) },
        ...(fields && { body: new URLSearchParams(fields) }),
      });
      const { user, password, code } = FIXTURE_LOGIN;

      expect((await call("/session")).status).toBe(401);
      expect((await call("/invoice.pdf")).headers.get("location")).toBe("/login");
      expect((await call("/login", { user, password }, "http://evil.test")).status).toBe(403);
      expect((await call("/login", { user, password: "wrong" })).headers.get("set-cookie")).toBeNull();

      const first = (await call("/login", { user, password })).headers.get("set-cookie") ?? "";
      expect(first).toMatch(/; HttpOnly; SameSite=Strict$/);
      expect(first).not.toMatch(/expires|max-age/i);
      cookie = first.split(";")[0];
      // The password alone is not a session.
      expect((await call("/session")).status).toBe(401);
      expect((await call("/invoice.pdf")).headers.get("location")).toBe("/login");

      cookie = ((await call("/mfa", { code })).headers.get("set-cookie") ?? "").split(";")[0];
      expect(await (await call("/session")).json()).toEqual({ account: "DEMO-001" });
      expect(Buffer.from(await (await call("/invoice.pdf")).arrayBuffer())).toEqual(PDF);
      // The token from before the second factor no longer works.
      cookie = first.split(";")[0];
      expect((await call("/session")).status).toBe(401);
    } finally {
      await fixture.close();
    }
    await expect(fetch(fixture.origin)).rejects.toThrow();
  });

  test("refuses another host name", async () => {
    const fixture = await startFixture(PDF);
    try {
      const status = await new Promise((resolve, reject) => {
        request(`${fixture.origin}/login`, { headers: { host: "evil.test" } }, (r) => { r.resume(); resolve(r.statusCode); })
          .on("error", reject).end();
      });
      expect(status).toBe(421);
    } finally {
      await fixture.close();
    }
  });
});

describe("browser factory", () => {
  test.each([
    ["provider", { ...bill, provider: "acme" }, "http://127.0.0.1:4000"],
    ["account", { ...bill, account: "DEMO-002" }, "http://127.0.0.1:4000"],
    ["public origin", bill, "https://example.com"],
    ["private network", bill, "http://192.168.1.1:80"],
    ["host name", bill, "http://localhost:4000"],
    ["missing port", bill, "http://127.0.0.1"],
    ["path", bill, "http://127.0.0.1:4000/login"],
    ["scheme", bill, "file:///etc/passwd"],
    ["empty origin", bill, ""],
  ])("refuses an unreviewed %s before touching the disk", async (_, parameters, origin) => {
    const root = join(dir, "profiles");
    await expect(createBrowserFactory(root, origin)(parameters, new AbortController().signal))
      .rejects.toThrow(/^unsupported_provider$/);
    expect(existsSync(root)).toBe(false);
  });

  test("starts nothing for a cancelled job", async () => {
    const root = join(dir, "profiles");
    await expect(createBrowserFactory(root, "http://127.0.0.1:4000")(bill, AbortSignal.abort())).rejects.toThrow(/^aborted$/);
    expect(existsSync(root)).toBe(false);
  });
});

describe("profiles", () => {
  test("are private, separate per account and locked together", async () => {
    const root = join(dir, "profiles");
    const first = await openProfile(root, "fixture", "DEMO-001");
    for (const path of [root, first.data, first.runtime]) expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(first.data).not.toContain("DEMO");
    // One browser at a time, whichever account asks.
    await expect(openProfile(root, "fixture", "DEMO-001")).rejects.toThrow(/^browser_busy$/);
    await expect(openProfile(root, "fixture", "DEMO-002")).rejects.toThrow(/^browser_busy$/);
    await first.release();
    expect(existsSync(first.runtime)).toBe(false);
    const second = await openProfile(root, "fixture", "DEMO-002");
    expect(second.data).not.toBe(first.data);
    await second.release();
  });

  test("refuse a symbolic link as their root", async () => {
    symlinkSync(tmpdir(), join(dir, "link"));
    await expect(openProfile(join(dir, "link"), "fixture", "DEMO-001")).rejects.toThrow(/^unsafe_profile$/);
  });
});

test("a missing Xvfb is reported instead of retried", async () => {
  const path = process.env.PATH;
  process.env.PATH = dir;
  try {
    await expect(startDisplay(dir)).rejects.toThrow(/^display_unavailable$/);
  } finally {
    process.env.PATH = path;
  }
});

describe("frames", () => {
  const jpeg = (...body: number[]) => Buffer.from([0xff, 0xd8, ...body, 0xff, 0xd9]);

  test("survive any chunk boundary, skip repeats and drop all but the newest of a burst", () => {
    const seen: Buffer[] = [];
    const read = frameReader((frame) => seen.push(frame));
    for (const byte of Buffer.concat([jpeg(1), jpeg(1), jpeg(2)])) read(Buffer.from([byte]));
    expect(seen).toEqual([jpeg(1), jpeg(2)]);
    read(Buffer.concat([jpeg(3), jpeg(4), Buffer.from([0xff, 0xd8])]));
    expect(seen.at(-1)).toEqual(jpeg(4));
    expect(seen).toHaveLength(3);
  });

  test("have a size limit", () => {
    const read = frameReader(() => {});
    expect(() => read(Buffer.alloc(VIEW.maxFrameBytes + 1))).toThrow(/^viewer_unavailable$/);
  });
});

test("the preflight compares the actual distribution and processor with Playwright's targets", () => {
  const release = (id: string, version: string) => `PRETTY_NAME="x"\nVERSION_ID="${version}"\nID=${id}\nID_LIKE=debian\n`;
  expect(platform(release("debian", "12"), "arm64")).toEqual({ name: "debian12-arm64", supported: true });
  expect(platform(release("debian", "13"), "arm64").supported).toBe(true);
  expect(platform(release("raspbian", "12"), "arm").supported).toBe(false);
  expect(platform(release("debian", "11"), "arm64").supported).toBe(false);
  expect(platform(release("ubuntu", "26.04"), "x64")).toEqual({ name: "ubuntu26.04-x64", supported: true });
});
