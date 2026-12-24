import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { createBrowserFactory, type SiteSession } from "../src/automations/browser/index.js";
import { processes } from "../src/automations/browser/processes.js";
import {
  attachDirectDownload,
  SITE_LOGIN,
  siteSessionConfig,
  startSiteFixture,
} from "./automation-site-fixture.js";

/** Shared by the live tests: real sandboxed Chromium in a private display, against the neutral test portal. */
const missing = [
  ...["Xvfb", "flock"].filter((name) => spawnSync("sh", ["-c", `command -v ${name}`]).status !== 0),
  ...(existsSync(chromium.executablePath()) ? [] : ["Playwright Chromium"]),
];
if (missing.length) console.warn(`Skipping the live browser tests. Missing: ${missing.join(", ")}`);

export const PDF = Buffer.from("%PDF-1.4\nsynthetic\n%%EOF");
export const never = new AbortController().signal;
type Override = (request: IncomingMessage, response: ServerResponse) => boolean;

export type LiveSession = SiteSession & { download(signal: AbortSignal): Promise<Buffer> };

export let root: string;
/** Requests that reached the test portal. */
export let hits: string[];
export const closers: (() => unknown)[] = [];

export function describeLive(name: string, body: () => void) {
  describe.skipIf(missing.length > 0)(name, { timeout: 45_000 }, () => {
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "toro-browser-"));
      hits = [];
    });
    afterEach(async () => {
      for (let close; (close = closers.pop());) await close();
      // Holds for every test: the browser, its helpers and its display have all ended.
      await vi.waitFor(() => expect(ours()).toEqual([]), 5_000);
      rmSync(root, { recursive: true, force: true });
    });
    body();
  });
}

export const ours = () => processes().filter((p) => p.command.includes(root)).map((p) => p.command.slice(0, 80));

export async function portal(override: Override = () => false) {
  const fixture = await startSiteFixture(PDF, (request, response) => {
    hits.push(`${request.method} ${request.url}`);
    return override(request, response);
  });
  closers.push(fixture.close);
  return fixture.origin;
}

export async function open(origin: string, signal = never, account = "DEMO-001"): Promise<LiveSession> {
  const session = (await createBrowserFactory(root)(siteSessionConfig(origin, account), signal)) as SiteSession;
  closers.push(() => session.close());
  return attachDirectDownload(session, account);
}

/** Types like the owner does in the Android viewer. */
export async function signIn(session: SiteSession, user: string = SITE_LOGIN.user) {
  const frames: Buffer[] = [];
  const accountPages = () => hits.filter((hit) => hit === "GET /account").length;
  const before = accountPages();
  await session.view((jpeg) => frames.push(jpeg));
  await session.input({ type: "text", text: user });
  await session.input({ type: "key", key: "Tab" });
  await session.input({ type: "text", text: SITE_LOGIN.password });
  await session.input({ type: "key", key: "Enter" });
  await vi.waitFor(() => expect(hits).toContain("GET /mfa"), 5_000);
  await sleep(300);
  expect(await session.check()).toBe("login");
  await session.input({ type: "text", text: SITE_LOGIN.code });
  await session.input({ type: "key", key: "Enter" });
  await vi.waitFor(() => expect(accountPages()).toBeGreaterThan(before), 5_000);
  await sleep(300);
  return frames;
}

/** Another service on this machine that the portal must not reach. */
export async function neighbour() {
  let visits = 0;
  const server = createServer((_, response) => { visits++; response.end("private"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, visits: () => visits };
}
