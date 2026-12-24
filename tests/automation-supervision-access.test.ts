import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMobileRoutes } from "../src/api/mobile.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import {
  API, cleanUp, Desk, dial, FakeSession, gate, JPEG, later, listen, ORIGIN, OWNER, PRIVATE_URL, PROXY, TABLET,
  type DeskOptions, type Peer,
} from "./automation-supervision-fixture.js";

afterEach(cleanUp);

const SAME = { ...PROXY, origin: PRIVATE_URL };
const tablet = { ...OWNER, "x-toro-device": TABLET };

/** A run that works on a page until the test lets it go. */
async function busy(options: DeskOptions = {}) {
  const desk = new Desk(options);
  const session = new FakeSession();
  const step = gate();
  const id = desk.add("Rapporto mensile", async (ctx, { supervision }) => {
    for (const phase of ["open", "verified", "working"] as const) supervision.lifecycle(ctx.run.id, session, phase);
    supervision.event(ctx.run.id, "browser_click", "attempted", "worker");
    await step.passed;
    supervision.event(ctx.run.id, "browser_click", "verified", "worker");
    await supervision.boundary(ctx);
    supervision.lifecycle(ctx.run.id, session, "closed");
    return { status: "succeeded", result: "archived" };
  });
  desk.dispatcher.start();
  await desk.until(id, (run) => expect(run.state).toBe("waiting_site"));
  return { desk, session, step, id };
}

/** A dashboard session is shared with the run viewer. */
async function pair(desk: Desk) {
  const answer = await desk.ask("POST", "/api/dashboard/session", {}, { ...SAME, authorization: OWNER.authorization });
  expect(answer.statusCode, answer.body).toBe(200);
  const setCookie = String(answer.headers["set-cookie"]);
  const cookie = setCookie.split(";")[0];
  return { setCookie, cookie, get: { ...PROXY, cookie }, post: { ...SAME, cookie } };
}

describe("who may ask", () => {
  it.each([
    ["no key", { ...PROXY }, 401],
    ["a wrong key", { ...PROXY, authorization: "Bearer wrong" }, 401],
    ["plain HTTP", { ...OWNER, "x-forwarded-proto": "http" }, 403],
    ["another host", { ...OWNER, host: "public.example" }, 403],
    ["a public address", { ...OWNER, "x-forwarded-for": "8.8.8.8" }, 403],
    ["a public tunnel", { ...OWNER, "cf-ray": "1" }, 403],
    ["another web page", { ...OWNER, origin: "https://elsewhere.example" }, 403],
    ["a malformed device", { ...OWNER, "x-toro-device": "me" }, 400],
  ])("refuses %s on every route", async (_name, headers, status) => {
    const { desk, step, id } = await busy();
    for (const [method, path, body] of [
      ["GET", "/runs"], ["GET", `/runs/${id}`], ["POST", `/runs/${id}/control`, { action: "cancel", revision: 1 }],
      ["POST", `/runs/${id}/view`, { mode: "watch" }],
    ] as const) {
      expect((await desk.ask(method, API + path, body, headers)).statusCode).toBe(status);
    }
    expect(await dial(await desk.app(), `${API}/viewer`, { ...headers, "x-toro-run": id, "x-toro-grant": "x" })).toBe(status);
    expect(desk.store.run(id).status).toBe("running");
    step.open();
  });

  it("answers the owner without opening itself to other pages or caches", async () => {
    const { desk, step, id } = await busy();
    const answer = await desk.ask("GET", `${API}/runs/${id}`);
    expect(answer.json()).toMatchObject({ id, goal: "Rapporto mensile" });
    expect(answer.headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await desk.ask("GET", `${API}/runs?api_key=fixture-key`)).json()).toEqual({ error: "query_refused" });
    expect((await desk.ask("GET", `${API}/runs/none`)).json()).toEqual({ error: "not_found" });
    step.open();
  });

  it("refuses bodies it does not know and explains none of them", async () => {
    const { desk, step, id } = await busy();
    for (const body of [{ action: "submit", revision: 1 }, { action: "cancel" }, { action: "cancel", revision: "1" }, { action: "cancel", revision: 1, force: true }]) {
      const answer = await desk.ask("POST", `${API}/runs/${id}/control`, body);
      expect([answer.statusCode, answer.json()]).toEqual([400, { error: "invalid_request" }]);
    }
    const app = await desk.app();
    const form = await app.inject({
      method: "POST", url: `${API}/runs/${id}/control`, headers: { ...OWNER, "content-type": "text/plain" }, payload: "{}",
    });
    expect(form.statusCode).toBe(415);
    // Without a device nobody could give the page back
    const { "x-toro-device": _device, ...anonymous } = OWNER;
    expect((await desk.control(id, "takeover", anonymous)).json()).toMatchObject({ error: "device_required" });
    step.open();
  });
});

describe("the private page", () => {
  it("accepts only the secret key and leaves the phone API header-only", async () => {
    const { desk, step, id } = await busy();
    expect((await desk.ask("GET", "/attivita/api/runs", undefined, PROXY)).json()).toEqual({ error: "session_required" });
    const pc = await pair(desk);
    expect(pc.setCookie).toContain("__Host-toro=");
    expect((await desk.ask("GET", "/attivita/api/runs", undefined, pc.get)).json().active).toMatchObject([{ id }]);
    expect((await desk.ask("GET", API + "/runs", undefined, pc.get)).statusCode).toBe(401);
    expect((await desk.ask("POST", API + "/web-code", {})).statusCode).toBe(404);
    expect((await desk.ask("POST", "/attivita/api/session", {code: "old"}, SAME)).statusCode).toBe(404);
    step.open();
  });

  it("changes nothing for a request that another site started", async () => {
    const { desk, step, id } = await busy();
    const pc = await pair(desk);
    const { revision } = desk.card(id);
    const cancel = (headers: Record<string, string>) =>
      desk.ask("POST", `/attivita/api/runs/${id}/control`, { action: "cancel", revision }, headers);
    expect((await cancel(pc.get)).statusCode).toBe(403);
    expect((await cancel({ ...pc.post, origin: "https://elsewhere.example" })).statusCode).toBe(403);
    expect((await cancel({ ...pc.post, "sec-fetch-site": "same-site" })).statusCode).toBe(403);
    expect(await dial(await desk.app(), "/attivita/viewer", pc.get)).toBe(403);
    expect(desk.store.run(id).status).toBe("running");
    expect((await cancel({ ...pc.post, "sec-fetch-site": "same-origin" })).json().status).toBe("cancelled");
    step.open();
  });

  it("ends its streams and views with its session", async () => {
    const { desk, step, id } = await busy();
    const pc = await pair(desk);
    const app = await desk.app();
    const stream = await listen(app, "/attivita/api/events", pc.get);
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    await vi.waitFor(() => expect(stream.runs()[0].data).toEqual({ reset: true }));
    const { grant } = (await desk.ask("POST", `/attivita/api/runs/${id}/view`, { mode: "watch", revision: desk.card(id).revision }, pc.post)).json();
    const page = await dial(app, "/attivita/viewer", pc.post) as Peer;
    page.send({ run: id, grant });
    await vi.waitFor(() => expect(page.frames).toContainEqual(JPEG));

    const left = await app.inject({ method: "DELETE", url: "/api/dashboard/session", headers: pc.post });
    expect(String(left.headers["set-cookie"])).toContain("Max-Age=0");
    await stream.ended;
    expect((await page.closed)[0]).toBe(4002);
    expect((await desk.ask("GET", "/attivita/api/runs", undefined, pc.get)).statusCode).toBe(401);
    expect(await dial(app, "/attivita/viewer", pc.post)).toBe(401);
    step.open();
  });

  it("allows supervision for 30 days before the dashboard session expires", async () => {
    const desk = new Desk();
    const pc = await pair(desk);
    desk.skew = 29 * 86_400_000;
    expect((await desk.ask("GET", "/attivita/api/runs", undefined, pc.get)).statusCode).toBe(200);
    desk.skew = 30 * 86_400_000;
    expect((await desk.ask("GET", "/attivita/api/runs", undefined, pc.get)).statusCode).toBe(401);
  });

});

describe("watching and driving", () => {
  it("binds both the view request and the unopened grant to the reviewed revision", async () => {
    const { desk, session, step, id } = await busy();
    const revision = desk.card(id).revision;
    const path = `${API}/runs/${id}/view`;
    expect((await desk.ask("POST", path, { mode: "watch" })).statusCode).toBe(400);
    const { grant } = (await desk.grant(id, "watch")).json();
    expect(session.page.shots).toBe(0);
    await desk.control(id, "pause");
    const stale = await desk.ask("POST", path, { mode: "watch", revision });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: "changed", run: { id, revision: desk.card(id).revision } });
    expect(await dial(await desk.app(), `${API}/viewer`, { ...OWNER, "x-toro-run": id, "x-toro-grant": grant })).toBe(410);
    expect(session.page.shots).toBe(0);
    await desk.control(id, "resume");
    step.open();
  });

  it("does not capture a page that moved off the reviewed site", async () => {
    const { desk, session, step, id } = await busy();
    const { grant } = (await desk.grant(id, "watch")).json();
    session.page.goto("https://elsewhere.test/elsewhere");
    expect(await dial(await desk.app(), `${API}/viewer`, { ...OWNER, "x-toro-run": id, "x-toro-grant": grant })).toBe(410);
    expect(desk.card(id).allowed).not.toContain("watch");
    expect(desk.card(id).allowed).not.toContain("takeover");
    expect(session.page.shots).toBe(0);
    step.open();
  });

  it("shows the page without touching it and lets a grant open one view", async () => {
    const { desk, session, step, id } = await busy();
    const answer = (await desk.grant(id, "watch")).json();
    expect(answer).toEqual({ grant: expect.any(String), expiresAt: expect.any(String), origin: ORIGIN });
    const app = await desk.app();
    const open = (headers: Record<string, string>) =>
      dial(app, `${API}/viewer`, { ...headers, "x-toro-run": id, "x-toro-grant": answer.grant });
    expect(await open(tablet)).toBe(410);
    const view = await open(OWNER) as Peer;
    expect(await open(OWNER)).toBe(410);
    await vi.waitFor(() => expect(view.frames).toContainEqual(JPEG));
    view.send({ type: "tap", x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(session.page.shots).toBeGreaterThan(1), { timeout: 3_000 });
    expect(session.inputs).toEqual([]);
    expect(session.viewing).toBe(0);
    // Pictures and grants leave no trace
    expect(JSON.stringify(desk.supervision.snapshot(id))).not.toContain(answer.grant);
    step.open();
  });

  it("lets a grant expire on its own", async () => {
    const { desk, step, id } = await busy();
    const { grant } = (await desk.grant(id, "watch")).json();
    desk.skew = 60_001;
    expect(await dial(await desk.app(), `${API}/viewer`, { ...OWNER, "x-toro-run": id, "x-toro-grant": grant })).toBe(410);
    step.open();
  });

  it("closes the view at a private field without sending the picture", async () => {
    const { desk, session, step, id } = await busy();
    session.page.sensitive = true;
    const view = await desk.view(id, "watch");
    expect(await view.closed).toEqual([4008, "sensitive_page"]);
    expect(view.frames).toEqual([]);
    session.page.sensitive = false;
    // Appeared while the picture was taken
    session.page.screenshot = async () => {
      session.page.sensitive = true;
      return JPEG;
    };
    const second = await desk.view(id, "watch");
    expect((await second.closed)[0]).toBe(4008);
    expect(second.frames).toEqual([]);
    step.open();
  });

  it("ends every other view when the sign-in page opens, a payment starts or the owner takes the page", async () => {
    const { desk, session, step, id } = await busy();
    const first = await desk.view(id, "watch");
    desk.supervision.event(id, "payment", "attempted", "owner");
    expect((await first.closed)[0]).toBe(4008);
    expect((await desk.grant(id, "watch")).json().error).toBe("not_available");
    desk.supervision.event(id, "payment", "verified", "owner");
    const second = await desk.view(id, "watch");
    desk.supervision.lifecycle(id, session, "login");
    expect((await second.closed)[0]).toBe(4008);
    expect((await desk.grant(id, "watch")).json().error).toBe("not_available");
    desk.supervision.lifecycle(id, session, "working");

    const third = await desk.view(id, "watch", tablet);
    await desk.control(id, "takeover");
    step.open();
    expect((await third.closed)[0]).toBe(4001);
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    expect((await desk.grant(id, "watch", tablet)).statusCode).toBe(409);
  });

  it.each([
    ["waiting_for_login", "login_required"],
    ["waiting_for_approval", "needs_payment"],
    ["waiting_for_approval", "needs_takeover"],
  ] as const)("keeps a parked task's %s (%s) private even if the browser still reports working", async (status, result) => {
    const desk = new Desk();
    const session = new FakeSession();
    const id = desk.request("Biglietto", async (ctx) => {
      desk.lifecycle(ctx, session, "open", "verified", "working");
      return { status, result };
    });
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.status).toBe(status));
    expect(desk.card(id).allowed).not.toContain("watch");
    expect((await desk.grant(id, "watch")).statusCode).toBe(409);
    expect(session.page.shots).toBe(0);
  });

  it("keeps the page's owner after a lost connection, without repeating anything", async () => {
    const { desk, session, step, id } = await busy();
    await desk.control(id, "takeover");
    step.open();
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    const first = await desk.view(id, "control");
    first.send({ type: "key", key: "Tab" });
    await vi.waitFor(() => expect(session.inputs).toHaveLength(1));
    first.socket.terminate();
    await vi.waitFor(() => expect(session.viewing).toBe(0));
    expect(desk.card(id).control.state).toBe("owner");
    const second = await desk.view(id, "control");
    await vi.waitFor(() => expect(second.frames).toEqual([JPEG]));
    expect(session.inputs).toEqual([{ type: "key", key: "Tab" }]);
    await desk.control(id, "return");
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
  });

  it("takes the page back when the owner's time is over", async () => {
    const { desk, session, step, id } = await busy({ supervision: { controlMs: 120 } });
    await desk.control(id, "takeover");
    step.open();
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    const view = await desk.view(id, "control");
    expect((await view.closed)[0]).toBe(4002);
    await desk.until(id, (run) => expect(run.status).toBe("review"));
    expect(session.viewing).toBe(0);
    expect(desk.card(id)).toMatchObject({ state: "paused", allowed: ["resume", "cancel"] });
  });
});

describe("live updates for the app", () => {
  /** Only what these two routes read. */
  async function phone(desk: Desk) {
    const app = Fastify();
    later(() => app.close());
    registerMobileRoutes(app, {
      jobTracker: desk.jobs, approvalService: new ApprovalService(desk.database), memoryService: new MemoryService(desk.database),
      supervision: desk.supervision,
      attentionService: { isQuietHours: () => false, listBoardEntries: () => ({ waiting: [] }), onChange: () => () => {} },
    } as unknown as ApiServerDeps);
    await app.listen({ host: "127.0.0.1", port: 0 });
    return app;
  }

  it("links a waiting task on the phone and clears its generic notification after resolution", async () => {
    const desk = new Desk({ page: "/richieste" });
    await desk.app();
    const id = desk.request("Richiesta di prova", async () => ({ status: "waiting_for_login", result: "login_required" }));
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.status).toBe("waiting_for_login"));
    const mobile = await phone(desk);
    const notifications = async () => (await mobile.inject("/api/mobile/notifications")).json().items;
    const items = await notifications();
    expect(items).toEqual([{ kind: "run", id, ring: true, key: expect.stringContaining(`run:${id}:login:`),
      title: "Attività nel browser", body: "Apri Toro per continuare." }]);
    expect(await notifications()).toEqual(items);
    const snapshot = (await mobile.inject("/api/mobile/jobs")).json().runs;
    expect(snapshot.active).toMatchObject([{ id, task: true, request: `${PRIVATE_URL}/richieste#${id}` }]);
    expect((await desk.control(id, "cancel")).json().status).toBe("cancelled");
    expect(await notifications()).toEqual([]);
  });

  it("reports a run although the number of jobs stays the same", async () => {
    const { desk, step, id } = await busy();
    const app = await phone(desk);
    const stream = await listen(app, "/api/mobile/events");
    await vi.waitFor(() => expect(stream.updates.map((update) => update.event)).toEqual(["connected", "runs"]));
    expect(stream.updates[0].id).toBeNull();
    expect(stream.runs()[0].data).toMatchObject({ reset: true });
    desk.supervision.event(id, "validate", "proposed", "agent");
    await vi.waitFor(() => expect(stream.runs()).toHaveLength(2));
    expect(stream.runs()[1]).toMatchObject({ id: String(desk.supervision.cursor()), data: { runId: id, revision: desk.card(id).revision } });
    expect(stream.updates.filter((update) => update.event === "jobs")).toEqual([]);
    expect(desk.jobs.listActive()).toHaveLength(1);
    step.open();
  });

  it("sends a returning phone what it missed, once", async () => {
    const { desk, step, id } = await busy();
    const app = await phone(desk);
    const before = await listen(app, "/api/mobile/events");
    await vi.waitFor(() => expect(before.runs()).toHaveLength(1));
    const last = before.runs()[0].id!;
    before.drop();
    step.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    const after = await listen(app, "/api/mobile/events", { "last-event-id": last });
    await vi.waitFor(() => expect(after.runs()).toHaveLength(1));
    expect(after.runs()[0].data).toMatchObject({ runId: id });
    const current = await listen(app, "/api/mobile/events", { "last-event-id": after.runs()[0].id! });
    const unknown = await listen(app, "/api/mobile/events", { "last-event-id": "999999" });
    await vi.waitFor(() => expect(unknown.runs()[0].data).toMatchObject({ reset: true }));
    expect(current.runs()).toEqual([]);
  });

  it("adds the runs to the jobs list only while supervision is on", async () => {
    const { desk, step, id } = await busy();
    const app = await phone(desk);
    const jobs = async () => (await app.inject("/api/mobile/jobs")).json();
    expect((await jobs()).runs).toMatchObject({ active: [{ id, state: "waiting_site" }], history: [] });
    step.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect((await jobs()).runs).toMatchObject({ active: [], history: [{ id }] });
    desk.supervision.close();
    expect(await jobs()).not.toHaveProperty("runs");
  });
});
