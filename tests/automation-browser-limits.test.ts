import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { describeLive, hits, neighbour, never, open, PDF, portal, signIn } from "./automation-browser-live.js";

describeLive("browser limits", () => {
  test("supervised input is exclusive and is drained before learned steps resume", async () => {
    const session = await open(await portal());
    await expect(session.control("owner")).rejects.toThrow("login_required");
    await signIn(session);
    await session.automate(never, async (browser) => {
      await expect(session.view(() => {})).rejects.toThrow("browser_busy");
      await session.control("owner");
      await session.view(() => {});
      await session.input({ type: "scroll", dy: 20 });
      await expect(browser.goto("account")).rejects.toThrow("browser_busy");
      await expect(session.download(never)).rejects.toThrow("browser_busy");
      await session.control("toro");
      await expect(session.input({ type: "key", key: "Enter" })).rejects.toThrow("viewer_closed");
      await expect(session.view(() => {})).rejects.toThrow("browser_busy");
      expect(await session.check()).toBe("signed_in");
      await browser.goto("account");
    });
    expect(hits).not.toContain("GET /document.pdf");
  });

  test("never follows the portal to another address", async () => {
    const other = await neighbour();
    let entry = "/login";
    let documentTo = "";
    let signInTo = "";
    const origin = await portal((request, response) => {
      // The fixture's own policy would stop the form before the browser's network rule has to.
      response.setHeader("Content-Security-Policy", "");
      const to = request.url === "/" ? entry : request.url === "/document.pdf" ? documentTo
        : request.method === "POST" && request.url === "/login" ? signInTo : "";
      if (to) response.writeHead(302, { Location: to }).end();
      return !!to;
    });
    entry = `${other.origin}/start`;
    await expect(open(origin)).rejects.toThrow(/^navigation_blocked$/);

    entry = "/login";
    const session = await open(origin);
    await signIn(session);
    documentTo = `${other.origin}/document.pdf`;
    await expect(session.download(never)).rejects.toThrow(/^download_rejected$/);
    expect(other.visits()).toBe(0);

    // Mid-login the owner would be stuck on Chromium's error page. A new view starts again from the portal.
    await session.close();
    const again = await open(origin);
    documentTo = "";
    signInTo = `${other.origin}/phish`;
    await again.view(() => {});
    await again.input({ type: "key", key: "Enter" });
    await vi.waitFor(() => expect(hits.at(-1)).toBe("POST /login"), 5_000);
    await sleep(500);
    expect(await again.check()).toBe("login");
    await again.view(() => {});
    expect(hits.slice(-2)).toEqual(["GET /", "GET /login"]);
    expect(other.visits()).toBe(0);
  });

  test("rejects a changed page, a foreign link and an oversized or fake document", async () => {
    let account = "";
    let body = PDF;
    const session = await open(await portal((request, response) => {
      if (request.url === "/account" && account) response.setHeader("Content-Type", "text/html").end(account);
      else if (request.url === "/document.pdf") response.setHeader("Content-Type", "application/pdf").end(body);
      else return false;
      return true;
    }));
    await signIn(session);
    const page = (link: string) => `<b data-account>DEMO-001</b>${link}`;
    for (const [html, code] of [
      ["<h1>New portal</h1>", /^layout_changed$/],
      [page(""), /^layout_changed$/],
      [page('<a data-document href="/other.pdf">x</a>'), /^download_rejected$/],
      [page('<a data-document href="https://example.com/document.pdf">x</a>'), /^download_rejected$/],
      [page('<a data-document href="/document.pdf">x</a>').replace("001", "002"), /^account_mismatch$/],
    ] as const) {
      account = html;
      await expect(session.download(never)).rejects.toThrow(code);
    }
    expect(hits).not.toContain("GET /document.pdf");
    account = "";
    body = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]);
    await expect(session.download(never)).rejects.toThrow(/^download_rejected$/);
    body = Buffer.from("<html>not a document</html>");
    await expect(session.download(never)).rejects.toThrow(/^download_rejected$/);
    // The session is still usable afterwards.
    body = PDF;
    expect(await session.download(never)).toEqual(PDF);
  });

  test("an interrupted account navigation rechecks the reviewed origin with the same signed-in profile", async () => {
    let disconnected = false;
    const session = await open(await portal((request, response) => {
      if (!disconnected || request.url !== "/account") return false;
      response.destroy();
      return true;
    }));
    await signIn(session);
    disconnected = true;
    await expect(session.download(never)).rejects.toThrow(/^portal_unavailable$/);
    expect(hits).not.toContain("GET /document.pdf");
    disconnected = false;
    // Chromium may still be committing its error page. Use the broker's three probes at one-second intervals.
    await vi.waitFor(async () => expect(await session.check()).toBe("signed_in"), { interval: 1000, timeout: 2900 });
    expect(await session.download(never)).toEqual(PDF);
    expect(hits.filter(hit => hit === "POST /mfa")).toHaveLength(1);
    expect(hits.filter(hit => hit === "GET /document.pdf")).toHaveLength(1);
  });

  test("gives the owner no way out of the page", async () => {
    const other = await neighbour();
    // Invisible rows on a plain page, so that any window left open over it changes the picture.
    const rows = [
      '<input type="file">',
      '<button onclick="print()"></button>',
      '<button onclick="showOpenFilePicker()"></button>',
      '<button onclick="showSaveFilePicker()"></button>',
      '<button onclick="showDirectoryPicker()"></button>',
      '<a target="_blank" href="/login"></a>',
      `<a href="${other.origin}/"></a>`,
      '<form method="post" action="/pay"><button></button></form>',
    ];
    const html = `<style>*{margin:0;outline:0}body{background:#123}
      input,button,a{display:block;width:100%;height:100px;opacity:0}</style>${rows.join("")}`;
    const session = await open(await portal((request, response) => {
      if (request.url !== "/login") return false;
      response.setHeader("Content-Security-Policy", "");
      response.setHeader("Content-Type", "text/html").end(html);
      return true;
    }));
    let picture = Buffer.alloc(0);
    await session.view((jpeg) => { picture = Buffer.from(jpeg); });
    await sleep(500);
    const before = picture;
    for (const [index, row] of rows.entries()) {
      await session.input({ type: "tap", x: 0.5, y: (index * 100 + 50) / 960 });
      await sleep(900);
      expect(picture.equals(before), row).toBe(true);
    }
    expect(other.visits()).toBe(0);
    expect(hits).not.toContain("POST /pay");
  });
});
