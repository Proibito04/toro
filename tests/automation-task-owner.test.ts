import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { routeUpgrade } from "../src/automations/login/upgrade.js";
import type { ViewerInput } from "../src/automations/contracts.js";
import { dial, effect, fixture, JPEG, serve, SITE, SOCKET_HEADERS, type Owner } from "./automation-task-owner-fixture.js";
import { API_KEY, cleanUp, HEADERS, later, PRIVATE_URL, PROXY } from "./private-page-fixture.js";

// Sockets need real timeouts. The screen's own interval would make the order depend on speed
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  await cleanUp();
  vi.useRealTimers();
});

/** A task that waits for its owner in the page, with that page on the owner's screen. */
async function inThePage(kind: "login" | "payment" | "takeover" = "login") {
  const f = fixture();
  const api = serve(f);
  const runId = f.add();
  const page = f.hand(runId, kind);
  const { revision } = f.tasks.inspect(runId);
  const show = async (): Promise<Owner> => {
    const { grant } = (await api.open(runId, revision)).json() as { grant: string };
    const owner = await dial(api.app) as Owner;
    owner.send({ runId, grant });
    await vi.waitFor(() => expect(owner.frames.length).toBeGreaterThan(0));
    return owner;
  };
  return { ...f, api, runId, page, revision, show };
}

const without = (base: Record<string, string>, change: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries({ ...base, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined));

describe("access", () => {
  const place: Array<[string, number, Record<string, string | undefined>]> = [
    ["plain HTTP", 403, { "x-forwarded-proto": undefined }],
    ["HTTP at the proxy", 403, { "x-forwarded-proto": "http" }],
    ["another host", 403, { host: "public.fixture.test" }],
    ["a public client", 403, { "x-forwarded-for": "203.0.113.9" }],
    ["a public client behind a claimed private one", 403, { "x-forwarded-for": "100.101.102.103, 203.0.113.9" }],
    ["Tailscale Funnel", 403, { "tailscale-funnel-request": "?1" }],
    ["a Cloudflare tunnel", 403, { "cf-connecting-ip": "100.101.102.103" }],
    ["another origin", 403, { origin: "https://evil.fixture.test" }],
    ["an opaque origin", 403, { origin: "null" }],
  ];
  const identity: Array<[string, number, Record<string, string | undefined>]> = [
    ["no key", 401, { authorization: undefined }],
    ["a wrong key", 401, { authorization: "Bearer wrong" }],
    ["an OAuth token of an MCP client", 401, { authorization: "Bearer toro_at_0123456789" }],
    ["the key in another header", 401, { authorization: undefined, "x-api-key": API_KEY }],
    ["a desktop paired for sign-ins", 401, { authorization: undefined, cookie: `__Host-toro_accessi=${"a".repeat(43)}`, "x-toro-csrf": "b" }],
  ];

  test.each([...place, ...identity])("%s is refused on every call and changes nothing", async (_name, status, change) => {
    const { tasks, api, runId, revision } = await inThePage();
    const headers = without(HEADERS, change);
    const calls: Array<["GET" | "POST", string, object?]> = [
      ["GET", ""], ["GET", `/${runId}`],
      ["POST", `/${runId}/respond`, { revision, action: "returned", input: {} }],
      ["POST", `/${runId}/decision`, { revision, action: "accept_review", input: { checkpoint: "preview" } }],
      ["POST", `/${runId}/screen`, { revision, origin: SITE }],
    ];
    for (const [method, path, body] of calls) {
      const response = await api.call(method, path, body, headers);
      expect([path, response.statusCode]).toEqual([path, status]);
      expect(response.body).not.toContain("fattura");
    }
    expect(tasks.respond).not.toHaveBeenCalled();
    expect(tasks.inspect(runId).revision).toBe(revision);
  });

  test.each([...place, ["a caller that names no origin", 403, { origin: undefined }] as const])("%s cannot open the socket", async (_name, status, change) => {
    const { api, runId, revision } = await inThePage();
    const { grant } = (await api.open(runId, revision)).json() as { grant: string };
    expect(await dial(api.app, without(SOCKET_HEADERS, change))).toBe(status);
    // A refused socket does not use the grant up
    const owner = await dial(api.app) as Owner;
    owner.send({ runId, grant });
    await vi.waitFor(() => expect(owner.frames).toEqual([JPEG]));
  });

  test("a key in a query is refused, also for the page", async () => {
    const f = fixture();
    const { app, call } = serve(f);
    expect((await call("GET", `?api_key=${API_KEY}`, undefined, PROXY)).statusCode).toBe(401);
    expect((await call("GET", "?limit=1")).statusCode).toBe(400);
  });

  test("nobody gets in without a configured key or an HTTPS address", async () => {
    const f = fixture();
    expect((await serve(f, " ").call("GET", "")).statusCode).toBe(503);
    expect((await serve(f, API_KEY, "http://toro.fixture.test").call("GET", "")).statusCode).toBe(503);
    expect((await serve(f, API_KEY, "").app.inject({ url: "/richieste", headers: PROXY })).statusCode).toBe(404);
  });

  test("answers are private to this page", async () => {
    const f = fixture();
    const runId = f.add();
    const { call } = serve(f);
    for (const path of ["", `/${runId}`, "/missing"]) {
      const { headers } = await call("GET", path);
      expect(Object.keys(headers).filter((name) => name.startsWith("access-control"))).toEqual([]);
      expect(headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    }
  });
});

describe("list and details", () => {
  test("lists browser tasks only, open ones first, without their facts", async () => {
    const f = fixture();
    const { call } = serve(f);
    const done = f.add({ goal: "Prima", status: "succeeded" });
    f.store.cancel(done);
    const open = f.add({ goal: "Seconda", facts: [{ name: "origin", label: "Partenza", value: "Milano", source: "owner", evidence: null }] });
    f.wait(open, { kind: "details", question: "Da dove parti?", actions: ["answer"] });
    const orphan = f.add();
    f.tasks.views.delete(orphan);
    f.add({}, "heartbeat");
    const { items } = (await call("GET", "")).json() as { items: Record<string, unknown>[] };
    expect(items.map(({ runId }) => runId)).toEqual([open, done]);
    expect(items[0]).toMatchObject({ goal: "Seconda", status: "waiting_for_approval", pending: { kind: "details", question: "Da dove parti?" } });
    expect(JSON.stringify(items)).not.toContain("Milano");
  });

  test("shows the owner's whole view and the site they can open now", async () => {
    const { api, runId, tasks, page } = await inThePage("payment");
    const view = (await api.call("GET", `/${runId}`)).json();
    expect(view).toMatchObject({ ...JSON.parse(JSON.stringify(tasks.inspect(runId))), screen: { origin: SITE }, monitor: null });
    expect(view.corrections).toContainEqual({ name: "issue", label: "Problema", type: "text" });
    // The browser is only offered while the task waits for the owner in it
    tasks.change(runId, { pending: { kind: "browser", question: "", actions: [] } });
    expect(page.views).toBe(0);
    expect((await api.call("GET", `/${runId}`)).json().screen).toBeNull();
    expect((await api.call("GET", "/missing")).json()).toEqual({ error: "refused", message: "Attività non trovata." });
  });

  test("links to the run's controls only when this server has them", async () => {
    const f = fixture();
    const { app, call } = serve(f);
    app.get("/attivita", async () => "");
    const runId = f.add();
    expect((await call("GET", `/${runId}`)).json().monitor).toBe(`/attivita#${runId}`);
  });

  test("hands out a task's own document as a file, never as a page", async () => {
    const f = fixture();
    const { call } = serve(f);
    const [runId, other] = [f.add(), f.add()];
    f.tasks.documents.set(`${runId}/doc_1`, { name: "biglietto \"BUS-1\"\r\n.pdf", bytes: Buffer.from("%PDF-1.7 synthetic") });
    f.tasks.documents.set(`${runId}/doc_2`, { name: "pagina.html", bytes: Buffer.from("<script>alert(1)</script>") });
    const file = await call("GET", `/${runId}/documents/doc_1`);
    expect([file.statusCode, file.body]).toEqual([200, "%PDF-1.7 synthetic"]);
    expect(file.headers).toMatchObject({
      "content-type": "application/pdf", "content-disposition": 'attachment; filename="biglietto_BUS-1_.pdf"',
      "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'none'; sandbox",
    });
    expect((await call("GET", `/${runId}/documents/doc_2`)).headers["content-type"]).toBe("application/octet-stream");
    expect((await call("GET", `/${other}/documents/doc_1`)).statusCode).toBe(404);
    expect((await call("GET", `/${runId}/documents/doc_1`, undefined, PROXY)).statusCode).toBe(401);
  });

  test("an unexpected error says nothing about the task", async () => {
    const f = fixture();
    const { call } = serve(f);
    const runId = f.add();
    f.tasks.inspect.mockImplementation(() => { throw new Error("private page text"); });
    for (const path of ["", `/${runId}`]) {
      const response = await call("GET", path);
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain("private page text");
    }
  });
});

describe("answers and decisions", () => {
  test("answers, corrections and choices reach the engine with the revision the owner saw", async () => {
    const f = fixture();
    const { respond } = serve(f);
    const cases: Array<[string, object]> = [
      ["answer", { values: { origin: "Milano", returnTrip: false } }],
      ["answer", { text: "Milano, solo andata" }],
      ["choose", { option: "trip-1" }],
      ["reject", {}], ["keep_draft", {}],
    ];
    for (const [action, input] of cases) {
      const runId = f.add();
      f.wait(runId, { kind: "details", actions: ["answer", "choose", "reject", "keep_draft"] });
      const response = await respond(runId, 2, action, input);
      expect([action, response.statusCode]).toEqual([action, 200]);
      expect(f.tasks.respond).toHaveBeenLastCalledWith(runId, 2, action, input);
      expect(response.json()).toMatchObject({ runId, revision: 3, pending: null, screen: null });
    }
  });

  const bodies: Array<[string, "respond" | "decision", unknown]> = [
    ["an approval among the ordinary answers", "respond", { revision: 2, action: "approve", input: { effectId: "e", hash: "a".repeat(64) } }],
    ["a review accepted among the ordinary answers", "respond", { revision: 2, action: "accept_review", input: { checkpoint: "preview" } }],
    ["an answer among the decisions", "decision", { revision: 2, action: "answer", input: { text: "sì, approva" } }],
    ["several approvals in a list", "decision", [{ revision: 2, action: "approve", input: { effectId: "e", hash: "a".repeat(64) } }]],
    ["several effects in one approval", "decision", { revision: 2, action: "approve", input: { effectId: ["e", "f"], hash: "a".repeat(64) } }],
    ["an approval without the reviewed hash", "decision", { revision: 2, action: "approve", input: { effectId: "e" } }],
    ["an approval that adds to the payload", "decision", { revision: 2, action: "approve", input: { effectId: "e", hash: "a".repeat(64), payload: {} } }],
    ["no revision", "respond", { action: "reject", input: {} }],
    ["an unknown action", "respond", { revision: 2, action: "cancel", input: {} }],
    ["an empty answer", "respond", { revision: 2, action: "answer", input: { values: {} } }],
    ["a nested value", "respond", { revision: 2, action: "answer", input: { values: { origin: { approve: true } } } }],
  ];
  test.each(bodies)("%s is refused before the engine", async (_name, route, body) => {
    const f = fixture();
    const { call } = serve(f);
    const runId = f.add();
    f.wait(runId, { kind: "approval", effect: effect("e", {}), actions: ["approve", "reject", "accept_review"] });
    expect((await call("POST", `/${runId}/${route}`, body as object)).statusCode).toBe(400);
    expect(f.tasks.respond).not.toHaveBeenCalled();
  });

  test("a form post cannot decide", async () => {
    const f = fixture();
    const { app } = serve(f);
    const runId = f.add();
    const response = await app.inject({
      method: "POST", url: `/api/browser-tasks/${runId}/decision`, headers: { ...HEADERS, "content-type": "text/plain" }, payload: "{}",
    });
    expect(response.statusCode).toBe(415);
  });

  test("approves the reviewed effect once, and never one that changed", async () => {
    const f = fixture();
    const { decide } = serve(f);
    const runId = f.add();
    const first = effect("first", { subject: "Fattura doppia" });
    f.wait(runId, { kind: "approval", effect: first, actions: ["approve", "reject"] });
    const second = effect("second", { subject: "Fattura doppia", text: "Nuovo testo" });
    const { revision } = f.wait(runId, { kind: "approval", effect: second, actions: ["approve", "reject"] });

    expect((await decide(runId, revision - 1, "approve", { effectId: first.id, hash: first.hash })).statusCode).toBe(409);
    expect((await decide(runId, revision, "approve", { effectId: first.id, hash: first.hash })).statusCode).toBe(409);
    expect((await decide(runId, revision, "approve", { effectId: second.id, hash: first.hash })).statusCode).toBe(409);
    expect(f.tasks.log).toEqual([]);

    const answers = await Promise.all([1, 2].map(() => decide(runId, revision, "approve", { effectId: second.id, hash: second.hash })));
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    expect(f.tasks.log).toEqual(["approve"]);
    expect(f.tasks.inspect(runId).effects.map(({ state }) => state)).toEqual(["superseded", "approved"]);
  });
});

describe("the page in the owner's hands", () => {
  test.each(["logout", "expiry"])("binds a dashboard payment view to its session until %s", async end => {
    const { api, runId, revision } = await inThePage("payment");
    const url = "/api/dashboard/session";
    const signedIn = await api.app.inject({ method: "POST", url, headers: { ...HEADERS, origin: PRIVATE_URL } });
    expect(signedIn.statusCode).toBe(200);
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0];
    const headers = { ...SOCKET_HEADERS, cookie };
    const result = await api.call("POST", `/${runId}/screen`, { revision, origin: SITE },
      { ...HEADERS, ...headers, "x-toro-dashboard": "1" });
    expect(result.statusCode).toBe(200);
    expect(await dial(api.app)).toBe(401);
    const owner = await dial(api.app, headers) as Owner;
    owner.send({ runId, grant: result.json().grant });
    await vi.waitFor(() => expect(owner.frames).toEqual([JPEG]));
    if (end === "logout") await api.app.inject({ method: "DELETE", url, headers });
    else {
      vi.setSystemTime(signedIn.json().expiresAt);
      vi.advanceTimersByTime(1_000);
    }
    expect(await owner.closed).toEqual([4007, "access_ended"]);
  });

  test("shows nothing and accepts nothing before the grant", async () => {
    const { api, runId, page, revision } = await inThePage();
    // Nobody with the key asked for it
    expect(await dial(api.app)).toBe(410);
    const { grant } = (await api.open(runId, revision)).json() as { grant: string };
    for (const claim of [{ runId, grant: "x".repeat(43) }, { runId: "run_other", grant }, { type: "tap", x: 0.5, y: 0.5 }, [grant]]) {
      const guess = await dial(api.app) as Owner;
      guess.send(claim);
      expect((await guess.closed)[0]).toBe(4002);
      expect(guess.frames).toEqual([]);
    }
    expect([page.views, page.inputs]).toEqual([0, []]);
    const owner = await dial(api.app) as Owner;
    owner.send({ runId, grant });
    await vi.waitFor(() => expect(owner.frames).toEqual([JPEG]));
    owner.send({ type: "tap", x: 0.25, y: 0.5 });
    await vi.waitFor(() => expect(page.inputs).toEqual([{ type: "tap", x: 0.25, y: 0.5 }]));
    // Used up
    expect(await dial(api.app)).toBe(410);
  });

  test("a grant lasts a minute", async () => {
    const { api, runId, revision } = await inThePage();
    const response = await api.open(runId, revision);
    expect(Date.parse(response.json().expiresAt) - Date.now()).toBe(60_000);
    const early = await dial(api.app) as Owner;
    vi.setSystemTime(Date.now() + 60_000);
    early.send({ runId, grant: response.json().grant });
    expect((await early.closed)[0]).toBe(4002);
    expect(await dial(api.app)).toBe(410);
  });

  test("a silent socket is dropped", async () => {
    const { api, runId, page, revision } = await inThePage();
    await api.open(runId, revision);
    const owner = await dial(api.app) as Owner;
    const since = performance.now();
    await owner.closed;
    expect(performance.now() - since).toBeGreaterThan(4_000);
    expect([owner.frames, page.views]).toEqual([[], 0]);
  }, 10_000);

  test("opens only the address and the revision the owner reviewed", async () => {
    const { api, runId, page, revision, tasks } = await inThePage();
    expect((await api.open(runId, revision - 1)).statusCode).toBe(409);
    expect((await api.open(runId, revision, "https://bus.evil.test")).statusCode).toBe(409);
    expect((await api.open(runId, revision, "javascript:alert(1)")).statusCode).toBe(409);
    expect((await api.open("missing", revision)).statusCode).toBe(404);
    tasks.pages.delete(runId);
    expect((await api.open(runId, revision)).statusCode).toBe(409);
    expect(page.views).toBe(0);
  });

  test("an approval never opens the page", async () => {
    const { api, runId, tasks, wait } = await inThePage();
    const { revision } = wait(runId, { kind: "approval", effect: effect("e", {}), actions: ["approve"] });
    expect(tasks.handoff(runId)).not.toBeNull();
    expect((await api.open(runId, revision)).statusCode).toBe(409);
  });

  test("the last opening wins and the other device learns why", async () => {
    const { page, show } = await inThePage();
    const phone = await show();
    const desk = await show();
    expect(await phone.closed).toEqual([4000, "superseded"]);
    desk.send({ type: "key", key: "Tab" });
    await vi.waitFor(() => expect(page.inputs).toEqual([{ type: "key", key: "Tab" }]));
  });

  test("Toro checks the page only after the owner's last input has arrived", async () => {
    const { api, runId, page, revision, tasks, show } = await inThePage("payment");
    const owner = await show();
    let finish: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    page.input.mockImplementationOnce(async (event: ViewerInput) => {
      await slow;
      page.inputs.push(event);
      tasks.log.push("slow input");
    });
    owner.send({ type: "text", text: "123" });
    await vi.waitFor(() => expect(page.input).toHaveBeenCalledTimes(1));
    owner.send({ type: "key", key: "Enter" });
    const returned = api.respond(runId, revision, "returned");
    expect((await owner.closed)[0]).toBe(4001);
    expect(tasks.respond).not.toHaveBeenCalled();
    finish();
    expect((await returned).statusCode).toBe(200);
    expect(tasks.log).toEqual(expect.arrayContaining(["slow input", "view stopped", "returned"]));
    expect(tasks.log.at(-1)).toBe("returned");
    // The key that waited behind the slow one is dropped, not delivered late
    expect(page.inputs).toEqual([{ type: "text", text: "123" }]);
  });

  test("a refused answer leaves the page with the owner", async () => {
    const { api, runId, page, revision, show } = await inThePage();
    const owner = await show();
    expect((await api.respond(runId, revision - 1, "returned")).statusCode).toBe(409);
    owner.send({ type: "key", key: "Tab" });
    await vi.waitFor(() => expect(page.inputs).toHaveLength(1));
  });

  test.each([
    ["the task moved on", 4001, (t: Awaited<ReturnType<typeof inThePage>>) => t.tasks.change(t.runId, {})],
    ["the browser was replaced", 4001, (t: Awaited<ReturnType<typeof inThePage>>) => void t.tasks.pages.delete(t.runId)],
    ["the site's address changed", 4006, (t: Awaited<ReturnType<typeof inThePage>>) => { t.page.origin = "https://other.fixture.test"; }],
  ])("closes when %s, before the next image or input", async (_name, code, change) => {
    const t = await inThePage();
    const owner = await t.show();
    change(t);
    owner.send({ type: "text", text: "late" });
    t.page.show!(Buffer.concat([JPEG, Buffer.from([9])]));
    expect((await owner.closed)[0]).toBe(code);
    expect(owner.frames).toEqual([JPEG]);
    expect(t.page.inputs).toEqual([]);
  });

  test("a still page is watched too", async () => {
    const t = await inThePage();
    const owner = await t.show();
    t.tasks.pages.delete(t.runId);
    vi.advanceTimersByTime(1_000);
    expect((await owner.closed)[0]).toBe(4001);
  });

  test("closing the view decides nothing", async () => {
    const { runId, revision, tasks, show } = await inThePage();
    const owner = await show();
    owner.socket.close(1000);
    await owner.closed;
    await vi.waitFor(() => expect(tasks.log).toContain("view stopped"));
    expect(tasks.respond).not.toHaveBeenCalled();
    expect(tasks.inspect(runId).revision).toBe(revision);
  });

  test("a stopping server ends the view first", async () => {
    const { api, show } = await inThePage();
    const owner = await show();
    await api.app.close();
    expect((await owner.closed)[0]).toBe(1001);
  });

  test("other sockets and ordinary requests with an Upgrade header still work", async () => {
    const { api } = await inThePage();
    routeUpgrade(api.app, "/other", { active: () => true, connect: (_req, socket) => socket.end("HTTP/1.1 418 I'm a teapot\r\nConnection: close\r\n\r\n") });
    expect(await dial(api.app, SOCKET_HEADERS, "/other")).toBe(418);
    const { port } = api.app.server.address() as AddressInfo;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/health", headers: { connection: "Upgrade", upgrade: "h2c" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    expect(status).toBe(200);
  });
});

test("binds a payment view to the actual authorized challenge origin, including changes within the same tab",async()=>{
  const {page,api,runId,revision,show}=await inThePage("payment");
  const owner=await show();
  const origin="https://challenge.bank.test";
  Object.assign(page,{ownerOrigin:origin});
  vi.advanceTimersByTime(1_100);
  expect((await owner.closed)[0]).toBe(4006);
  expect((await api.open(runId,revision)).statusCode).toBe(409);
  expect((await api.call("GET","/"+runId)).json().screen).toEqual({origin});
  expect((await api.open(runId,revision,origin)).statusCode).toBe(200);
  Object.assign(page,{ownerOrigin:null});
  expect((await api.open(runId,revision,origin)).statusCode).toBe(409);
  expect((await api.call("GET","/"+runId)).json().screen).toBeNull();
});
