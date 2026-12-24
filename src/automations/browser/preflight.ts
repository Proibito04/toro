import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserError } from "./errors.js";
import { processes, type Process } from "./processes.js";
import { openSession } from "./session.js";

/** Linux targets for Chromium in the pinned Playwright 1.66. Update this list with the Playwright version. */
const SUPPORTED = new Set(
  ["debian12", "debian13", "ubuntu22.04", "ubuntu24.04", "ubuntu26.04"].flatMap((system) => [
    `${system}-x64`,
    `${system}-arm64`,
  ]),
);

const PREFLIGHT_HTML =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Toro Preflight</title></head>" +
  "<body><main data-preflight=\"ok\">Preflight OK</main></body></html>";

export function platform(osRelease: string, arch: string): { name: string; supported: boolean } {
  const field = (key: string) => new RegExp(`^${key}="?([^"\\n]*)`, "m").exec(osRelease)?.[1] ?? "";
  const name = `${field("ID")}${field("VERSION_ID")}-${arch}`;
  return { name, supported: SUPPORTED.has(name) };
}

export interface Preflight {
  os: string;
  platform: string;
  supported: boolean;
  architecture: string;
  node: string;
  memoryMiB: { total: number; available: number };
  diskFreeMiB: number;
  browser:
    | {
        ok: true;
        version: string;
        sandbox: { pidNamespace: boolean; seccomp: boolean };
        openMs: number;
        firstFrameMs: number;
        closeMs: number;
        /** Resident memory added up over Chromium and Xvfb. Shared pages count more than once. */
        peakMiB: number;
        leftoverProcesses: number;
      }
    | { ok: false; reason: string };
}

const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);

function status(pid: number, key: string): string[] {
  try {
    return (
      new RegExp(`^${key}:\\s*(.*)$`, "m")
        .exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]
        .split(/\s+/) ?? []
    );
  } catch {
    return [];
  }
}

function descendants(): Process[] {
  const all = processes();
  const found = all.filter((p) => p.parent === process.pid);
  for (const parent of found) found.push(...all.filter((p) => p.parent === parent.pid));
  return found;
}

/** Starts a minimal neutral loopback HTTP server serving a plain HTML test page for preflight checks. */
async function startPreflightServer(): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(PREFLIGHT_HTML);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Runs the real session code against a neutral loopback page: display, sandboxed launch, frame, and cleanup. */
async function tryBrowser(root: string): Promise<Preflight["browser"]> {
  const profiles = await mkdtemp(path.join(root, "toro-preflight-"));
  const server = await startPreflightServer();
  let peak = 0;
  const measure = () => {
    peak = Math.max(
      peak,
      descendants().reduce((sum, p) => sum + Number(status(p.pid, "VmRSS")[0] ?? 0), 0),
    );
  };
  const sampler = setInterval(measure, 100);
  try {
    const started = performance.now();
    const session = await openSession(
      profiles,
      {
        siteId: "preflight",
        account: "preflight",
        origin: server.origin,
        allowedPaths: ["GET /"],
        verifySession: async (_context, page) =>
          (await page.locator('[data-preflight="ok"]').count()) === 1 ? "signed_in" : "mismatch",
      },
      AbortSignal.timeout(60_000),
    );
    try {
      const opened = performance.now();
      if ((await session.check()) !== "signed_in") return { ok: false, reason: "layout_changed" };
      const viewing = performance.now();
      const stop = await session.view(() => {});
      const framed = performance.now();
      measure();
      const renderers = processes().filter(
        (p) => p.group === session.group && p.command.includes(" --type=renderer "),
      );
      const sandbox = {
        pidNamespace: renderers.length > 0 && renderers.every((p) => status(p.pid, "NSpid").length > 1),
        seccomp: renderers.length > 0 && renderers.every((p) => status(p.pid, "Seccomp")[0] === "2"),
      };
      await stop();
      const closing = performance.now();
      await session.close();
      const closed = performance.now();
      return {
        ok: true,
        version: session.version,
        sandbox,
        openMs: Math.round(opened - started),
        firstFrameMs: Math.round(framed - viewing),
        closeMs: Math.round(closed - closing),
        peakMiB: Math.round(peak / 1024),
        leftoverProcesses: processes().filter(
          (p) => p.group === session.group || p.command.includes(profiles),
        ).length,
      };
    } finally {
      await session.close();
    }
  } catch (error) {
    return { ok: false, reason: error instanceof BrowserError ? error.code : "browser_unavailable" };
  } finally {
    clearInterval(sampler);
    await server.close();
    await rm(profiles, { recursive: true, force: true });
  }
}

/** `root` is where browser profiles will live. The check uses a temporary folder inside it and removes it again. */
export async function preflight(root: string): Promise<Preflight> {
  const target = platform(readFileSync("/etc/os-release", "utf8"), process.arch);
  const disk = await statfs(root);
  return {
    os: `${os.version()} ${os.release()}`,
    platform: target.name,
    supported: target.supported,
    architecture: process.arch,
    node: process.version,
    memoryMiB: { total: mib(os.totalmem()), available: mib(os.freemem()) },
    diskFreeMiB: mib(disk.bavail * disk.bsize),
    browser: await tryBrowser(root),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const report = await preflight(process.argv[2] ?? os.tmpdir());
  console.log(JSON.stringify(report, null, 2));
  if (
    !report.supported ||
    !report.browser.ok ||
    !report.browser.sandbox.pidNamespace ||
    !report.browser.sandbox.seccomp ||
    report.browser.leftoverProcesses
  ) {
    process.exitCode = 1;
  }
}
