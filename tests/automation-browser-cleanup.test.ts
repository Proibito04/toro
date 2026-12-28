import { spawn } from "node:child_process";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { closers, describeLive, never, open, ours, portal, root, signIn } from "./automation-browser-live.js";

describeLive("browser cleanup", () => {
  test("cleans up after cancellation while opening and while downloading", async () => {
    const stall: ServerResponse[] = [];
    let stalled = "/";
    const origin = await portal((request, response) => {
      if (request.url !== stalled) return false;
      stall.push(response);
      return true;
    });
    const opening = new AbortController();
    const pending = open(origin, opening.signal);
    await vi.waitFor(() => expect(stall).toHaveLength(1), 15_000);
    opening.abort();
    await expect(pending).rejects.toThrow(/^aborted$/);
    expect(ours()).toEqual([]);

    stalled = "/document.pdf";
    const session = await open(origin);
    await signIn(session);
    const downloading = new AbortController();
    const doc = session.download(downloading.signal);
    await vi.waitFor(() => expect(stall).toHaveLength(2), 5_000);
    downloading.abort();
    await expect(doc).rejects.toThrow(/^aborted$/);
    expect(ours()).toEqual([]);
    await (await open(origin)).close();
  });

  test("ends the session when Chromium dies", async () => {
    const origin = await portal();
    const session = await open(origin);
    process.kill(session.group!, "SIGKILL");
    await vi.waitFor(() => expect(ours()).toEqual([]), 5_000);
    await expect(session.check()).rejects.toThrow(/^browser_closed$/);
    await vi.waitFor(async () => (await open(origin)).close(), 5_000);
  });

  test("leaves nothing running and no stale lock when Toro is killed", async () => {
    const origin = await portal();
    const toro = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      const { createBrowserFactory } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "src/automations/browser/index.ts")).href)});
      const session = await createBrowserFactory(process.argv[1])(
        { siteId: "test-site", account: "DEMO-001", origin: process.argv[2], allowedPaths: ["GET /", "GET /login"] },
        new AbortController().signal,
      );
      await session.view(() => {});
      console.log("open");
      setInterval(() => {}, 1000);
    `, root, origin], { stdio: ["ignore", "pipe", "inherit"] });
    closers.push(() => toro.kill("SIGKILL"));
    await new Promise<void>((resolve, reject) => {
      toro.stdout.once("data", () => resolve());
      toro.once("exit", () => reject(new Error("The child ended early")));
    });
    await expect(open(origin)).rejects.toThrow(/^browser_busy$/);
    toro.kill("SIGKILL");
    await vi.waitFor(async () => (await open(origin)).close(), { timeout: 10_000, interval: 200 });
    // Xvfb waits five seconds for a last client before it ends itself.
    await vi.waitFor(() => expect(ours()).toEqual([]), { timeout: 10_000, interval: 200 });
  });
});
