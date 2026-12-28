import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { mkdtempSync, rmSync, statSync, symlinkSync, existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createBrowserFactory, VIEW } from "../src/automations/browser/index.js";
import { screencast } from "../src/automations/live/screencast.js";
import { startDisplay } from "../src/automations/browser/display.js";
import { platform } from "../src/automations/browser/preflight.js";
import { openProfile } from "../src/automations/browser/profile.js";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { SITE_ID, SITE_LOGIN, siteDescriptor, siteSessionConfig, startSiteFixture } from "./automation-site-fixture.js";

/** Everything here runs without Chromium or Xvfb. */

const PDF = Buffer.from("%PDF-1.4\nsynthetic\n%%EOF");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "toro-browser-unit-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("test site fixture", () => {
  test("serves the document only after both factors, with a cookie that ends with the browser", async () => {
    const fixture = await startSiteFixture(PDF);
    try {
      expect(fixture.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      let cookie = "";
      const call = (path: string, fields?: Record<string, string>, origin = fixture.origin) => fetch(fixture.origin + path, {
        method: fields ? "POST" : "GET",
        redirect: "manual",
        headers: { cookie, ...(fields && { origin }) },
        ...(fields && { body: new URLSearchParams(fields) }),
      });
      const { user, password, code } = SITE_LOGIN;

      expect((await call("/session")).status).toBe(401);
      expect((await call("/document.pdf")).headers.get("location")).toBe("/login");
      expect((await call("/login", { user, password }, "http://evil.test")).status).toBe(403);
      expect((await call("/login", { user, password: "wrong" })).headers.get("set-cookie")).toBeNull();

      const first = (await call("/login", { user, password })).headers.get("set-cookie") ?? "";
      expect(first).toMatch(/; HttpOnly; SameSite=Strict$/);
      expect(first).not.toMatch(/expires|max-age/i);
      cookie = first.split(";")[0];
      // The password alone is not a session.
      expect((await call("/session")).status).toBe(401);
      expect((await call("/document.pdf")).headers.get("location")).toBe("/login");

      cookie = ((await call("/mfa", { code })).headers.get("set-cookie") ?? "").split(";")[0];
      expect(await (await call("/session")).json()).toEqual({ account: "DEMO-001" });
      expect(Buffer.from(await (await call("/document.pdf")).arrayBuffer())).toEqual(PDF);
      // The token from before the second factor no longer works.
      cookie = first.split(";")[0];
      expect((await call("/session")).status).toBe(401);
    } finally {
      await fixture.close();
    }
    await expect(fetch(fixture.origin)).rejects.toThrow();
  });

  test("refuses another host name", async () => {
    const fixture = await startSiteFixture(PDF);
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

describe("browser factory and site registry", () => {
  test.each([
    ["blank siteId", { siteId: "  ", account: "DEMO-001", origin: "http://127.0.0.1:4000" }],
    ["blank account", { siteId: SITE_ID, account: "  ", origin: "http://127.0.0.1:4000" }],
    ["public plain HTTP", { siteId: SITE_ID, account: "DEMO-001", origin: "http://example.com" }],
    ["private network HTTP", { siteId: SITE_ID, account: "DEMO-001", origin: "http://192.168.1.1:80" }],
    ["host name HTTP", { siteId: SITE_ID, account: "DEMO-001", origin: "http://localhost:4000" }],
    ["loopback missing port", { siteId: SITE_ID, account: "DEMO-001", origin: "http://127.0.0.1" }],
    ["origin with path", { siteId: SITE_ID, account: "DEMO-001", origin: "http://127.0.0.1:4000/login" }],
    ["origin with credentials", { siteId: SITE_ID, account: "DEMO-001", origin: "https://user:pass@example.com" }],
    ["file scheme", { siteId: SITE_ID, account: "DEMO-001", origin: "file:///etc/passwd" }],
    ["empty origin", { siteId: SITE_ID, account: "DEMO-001", origin: "" }],
  ])("refuses an invalid %s before touching the disk", async (_, site) => {
    const root = join(dir, "profiles");
    await expect(createBrowserFactory(root)(site, new AbortController().signal))
      .rejects.toThrow(/^unsupported_provider$/);
    expect(existsSync(root)).toBe(false);
  });

  test("site registry separates production HTTPS sites from loopback test sites and refuses unknown ids", () => {
    const sites = new SiteRegistry();
    expect(() => sites.register({ siteId: "bad", origin: "http://127.0.0.1:4000" })).toThrow(/^unsupported_provider$/);
    expect(() => sites.registerTestSite({ siteId: "bad", origin: "https://example.com" })).toThrow();
    sites.registerTestSite(siteDescriptor("http://127.0.0.1:4000"));
    expect(sites.sessionConfig(SITE_ID, "DEMO-001")).toMatchObject({
      siteId: SITE_ID, account: "DEMO-001", origin: "http://127.0.0.1:4000",
    });
    expect(() => sites.sessionConfig("unregistered", "DEMO-001")).toThrow(/^unsupported_provider$/);
    expect(() => sites.sessionConfig(SITE_ID, " ")).toThrow(/^account_mismatch$/);
  });

  test("starts nothing for a cancelled job", async () => {
    const root = join(dir, "profiles");
    await expect(createBrowserFactory(root)(siteSessionConfig("http://127.0.0.1:4000"), AbortSignal.abort()))
      .rejects.toThrow(/^aborted$/);
    expect(existsSync(root)).toBe(false);
  });
});

describe("profiles", () => {
  test("are private, separate per account and locked together", async () => {
    const root = join(dir, "profiles");
    const first = await openProfile(root, SITE_ID, "DEMO-001");
    for (const path of [root, first.data, first.runtime]) expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(first.data).not.toContain("DEMO");
    // One browser at a time, whichever account asks.
    await expect(openProfile(root, SITE_ID, "DEMO-001")).rejects.toThrow(/^browser_busy$/);
    await expect(openProfile(root, SITE_ID, "DEMO-002")).rejects.toThrow(/^browser_busy$/);
    await first.release();
    expect(existsSync(first.runtime)).toBe(false);
    const second = await openProfile(root, SITE_ID, "DEMO-002");
    expect(second.data).not.toBe(first.data);
    await second.release();
  });

  test("refuse a symbolic link as their root", async () => {
    symlinkSync(tmpdir(), join(dir, "link"));
    await expect(openProfile(join(dir, "link"), SITE_ID, "DEMO-001")).rejects.toThrow(/^unsafe_profile$/);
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

describe("on-demand CDP frames", () => {
  const jpeg = (byte: number) => Buffer.from([0xff, 0xd8, byte, 0xff, 0xd9]);
  function fixture() {
    const cdp = Object.assign(new EventEmitter(), {
      send: vi.fn(async (_method: string, _args?: object) => undefined),
      detach: vi.fn(async () => undefined),
    });
    const newCDPSession = vi.fn(async () => cdp);
    const main = {};
    const page = Object.assign(new EventEmitter(), { context: () => ({ newCDPSession }), mainFrame: () => main });
    const frame = (sessionId: number, bytes: Buffer) =>
      cdp.emit("Page.screencastFrame", { sessionId, data: bytes.toString("base64") });
    const seen: Buffer[] = [];
    const start = (allowed: () => boolean | Promise<boolean> = () => true) =>
      screencast(page as unknown as Page, (image) => seen.push(image), allowed);
    return { page, newCDPSession, cdp, seen, frame, start };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  test("acknowledges every frame, skips repeats and limits burst traffic to the latest frame", async () => {
    const { page, newCDPSession, cdp, seen, frame, start } = fixture();
    expect(newCDPSession).not.toHaveBeenCalled();
    const starting = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(newCDPSession).toHaveBeenCalledExactlyOnceWith(page);
    expect(cdp.send).toHaveBeenCalledWith("Page.startScreencast", expect.objectContaining({
      format: "jpeg", maxWidth: VIEW.width, maxHeight: VIEW.height,
    }));
    frame(1, jpeg(1));
    const stop = await starting;
    frame(2, jpeg(1));
    await vi.advanceTimersByTimeAsync(100);
    frame(3, jpeg(2));
    frame(4, jpeg(3));
    frame(5, jpeg(4));
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual([jpeg(1), jpeg(4)]);
    frame(6, Buffer.alloc(VIEW.maxFrameBytes + 1, 0xff));
    frame(7, Buffer.from("invalid image"));
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toHaveLength(2);
    for (let sessionId = 1; sessionId <= 7; sessionId++) {
      expect(cdp.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId });
    }
    await Promise.all([stop(), stop()]);
    expect(cdp.send).toHaveBeenCalledWith("Page.stopScreencast");
    expect(cdp.detach).toHaveBeenCalledOnce();
    expect(cdp.listenerCount("Page.screencastFrame")).toBe(0);
    expect(page.listenerCount("close")).toBe(0);
    expect(page.listenerCount("framenavigated")).toBe(0);
  });

  test("does not display images from a previous document after an asynchronous privacy check", async () => {
    const { page, frame, start, seen } = fixture();
    let release!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { release = resolve; });
    const starting = start(() => pending);
    await vi.advanceTimersByTimeAsync(0);
    frame(1, jpeg(1));
    frame(2, jpeg(2));
    page.emit("framenavigated", page.mainFrame());
    release(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual([]);
    frame(3, jpeg(3));
    const stop = await starting;
    expect(seen).toEqual([jpeg(3)]);
    await stop();
  });

  test("redacts failed attachments and times out an unresponsive start command", async () => {
    const { cdp, newCDPSession, start } = fixture();
    newCDPSession.mockRejectedValueOnce(new Error("private page details"));
    await expect(start()).rejects.toThrow(/^viewer_unavailable$/);
    cdp.send.mockImplementationOnce(() => new Promise(() => {}));
    const ended = expect(start()).rejects.toThrow("viewer_unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    await ended;
    expect(cdp.detach).toHaveBeenCalledOnce();
  });

  test("drops an in-flight frame and a queued frame when the page closes during a privacy check", async () => {
    const { page, cdp, seen, frame, start } = fixture();
    let release!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { release = resolve; });
    const starting = start(() => pending);
    const ended = expect(starting).rejects.toThrow("viewer_unavailable");
    await vi.advanceTimersByTimeAsync(0);
    frame(1, jpeg(1));
    frame(2, jpeg(2));
    page.emit("close");
    release(true);
    await ended;
    expect(seen).toEqual([]);
    expect(cdp.detach).toHaveBeenCalledOnce();
  });

  test("ends a stream with no safe first picture and drops protocol details on failure", async () => {
    const { cdp, seen, frame, start } = fixture();
    const timeout = expect(start(() => false)).rejects.toThrow("viewer_unavailable");
    await vi.advanceTimersByTimeAsync(0);
    frame(1, jpeg(1));
    await vi.advanceTimersByTimeAsync(5_000);
    await timeout;
    expect(seen).toEqual([]);
    expect(cdp.detach).toHaveBeenCalledOnce();
    cdp.send.mockRejectedValueOnce(new Error("private page details"));
    await expect(start()).rejects.toThrow(/^viewer_unavailable$/);
    expect(cdp.detach).toHaveBeenCalledTimes(2);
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
