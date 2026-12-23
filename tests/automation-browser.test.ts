import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { FIXTURE_LOGIN } from "../src/automations/browser/index.js";
import { processes } from "../src/automations/browser/processes.js";
import type { PortalSession } from "../src/automations/browser/session.js";
import { describeLive, hits, never, open, PDF, portal, root, signIn } from "./automation-browser-live.js";

describeLive("browser login", () => {
  test("signs in through the viewer and downloads once in the same browser, with the viewer already closed", async () => {
    process.env.TORO_TEST_SECRET = "must-not-leak";
    let session: PortalSession;
    try {
      session = await open(await portal());
    } finally {
      delete process.env.TORO_TEST_SECRET;
    }
    expect(await session.check()).toBe("login");
    await expect(session.download(never)).rejects.toThrow(/^login_required$/);
    await expect(session.input({ type: "key", key: "Tab" })).rejects.toThrow(/^viewer_closed$/);

    const browser = processes().find((p) => p.pid === session.group)!;
    expect(browser.command).not.toMatch(/--no-sandbox|--disable-setuid-sandbox|--remote-debugging-port/);
    expect(browser.command).toContain("--remote-debugging-pipe");
    // Chromium overwrites its own copy, so read what it handed to a helper.
    const helper = processes().find((p) => p.command.includes("crashpad_handler") && p.command.includes(root))!;
    const environment = readFileSync(`/proc/${helper.pid}/environ`, "utf8");
    expect(environment).toContain(`HOME=${root}`);
    expect(environment).not.toMatch(/must-not-leak|DBUS_SESSION_BUS_ADDRESS=unix|WAYLAND_DISPLAY/);

    const frames = await signIn(session);
    expect(frames[0].subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(await session.check()).toBe("signed_in");
    // The owner's own tap on the link is not the reviewed download.
    await session.input({ type: "tap", x: 100 / 540, y: 158 / 960 });
    await sleep(300);
    expect(hits).not.toContain("GET /invoice.pdf");

    const download = session.download(never);
    await expect(session.view(() => {})).rejects.toThrow(/^browser_busy$/);
    await expect(session.input({ type: "key", key: "Enter" })).rejects.toThrow(/^viewer_closed$/);
    expect(await download).toEqual(PDF);
    const shown = frames.length;
    await sleep(500);
    expect(frames).toHaveLength(shown);
    expect(hits.filter((hit) => hit === "GET /invoice.pdf")).toHaveLength(1);
  });

  test("keeps the profile but not the session after closing, and allows one browser at a time", async () => {
    const remembered: string[] = [];
    const origin = await portal((request, response) => {
      if (request.url === "/login" && request.method === "GET") {
        remembered.push(request.headers.cookie ?? "");
        response.setHeader("Set-Cookie", "device=known; Max-Age=3600; HttpOnly");
      }
      return false;
    });
    const first = await open(origin);
    await expect(open(origin)).rejects.toThrow(/^browser_busy$/);
    await signIn(first);
    expect(await first.check()).toBe("signed_in");
    await first.close();
    await first.close();
    await expect(first.check()).rejects.toThrow(/^browser_closed$/);

    const second = await open(origin);
    expect(await second.check()).toBe("login");
    expect(remembered).toEqual(["", "device=known"]);
  });

  test("blocks the bill of a different account", async () => {
    const session = await open(await portal());
    await signIn(session, FIXTURE_LOGIN.otherUser);
    expect(await session.check()).toBe("mismatch");
    await expect(session.download(never)).rejects.toThrow(/^account_mismatch$/);
    expect(hits).not.toContain("GET /invoice.pdf");
  });

  test("applies input in order, refuses anything else and lets a new view replace the old one", async () => {
    let typed = "";
    const session = await open(await portal((request) => {
      if (request.method === "POST") request.on("data", (chunk) => { typed += chunk; });
      return false;
    }));
    const first: Buffer[] = [];
    await session.view((jpeg) => first.push(jpeg));
    const stop = await session.view(() => {});
    const count = first.length;

    // Not awaited one by one, as when a phone sends quickly.
    await Promise.all([
      session.input({ type: "tap", x: 0.5, y: 160 / 960 }),
      ...[..."perché 🙂"].map((text) => session.input({ type: "text", text })),
      session.input({ type: "key", key: "Backspace" }),
      session.input({ type: "key", key: "Enter" }),
    ]);
    await vi.waitFor(() => expect(typed).not.toBe(""), 5_000);
    expect(new URLSearchParams(typed).get("user")).toBe("perché ");

    for (const event of [
      { type: "tap", x: 540, y: 1 }, { type: "tap", x: Number.NaN, y: 1 }, { type: "scroll", dy: Infinity },
      { type: "text", text: "a\nb" }, { type: "text", text: "" }, { type: "text", text: "x".repeat(257) },
      { type: "key", key: "Control+O" }, { type: "script", text: "1" },
    ]) await expect(session.input(event as never)).rejects.toThrow(/^input_rejected$/);
    await session.input({ type: "scroll", dy: 100 });

    await stop();
    await stop();
    await expect(session.input({ type: "key", key: "Tab" })).rejects.toThrow(/^viewer_closed$/);
    expect(first).toHaveLength(count);
  });
});
