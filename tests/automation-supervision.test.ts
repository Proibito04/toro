import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerAutomationRoutes } from "../src/api/automations.routes.js";
import { createLogger } from "../src/utils/logger.js";
import type { Execution } from "../src/automations/contracts.js";
import { BrowserError } from "../src/automations/browser/errors.js";
import { migrateSupervision, SupervisionStop } from "../src/automations/supervision/index.js";
import { NavigationBudget } from "../src/automations/navigation/budget.js";
import { createDatabase } from "../src/db/client.js";
import {
  cleanUp, Desk, FakeSession, gate, JPEG, ORIGIN, OWNER, TABLET, type DeskOptions, type Work,
} from "./automation-supervision-fixture.js";

afterEach(cleanUp);

const done = { status: "succeeded", result: "archived" } as const;
const tablet = { ...OWNER, "x-toro-device": TABLET };

/** Opens the browser, then does the steps one by one. Each waits for its gate, if it has one. */
function visit(session: FakeSession, steps: Record<string, Promise<unknown> | null>, made: string[] = []): Work {
  return async (ctx, { supervision, lifecycle }) => {
    const { id } = ctx.run;
    const desk = { supervision, lifecycle };
    desk.supervision.lifecycle(id, session, "open");
    desk.supervision.lifecycle(id, session, "verified");
    desk.supervision.lifecycle(id, session, "working");
    try {
      for (const [step, wait] of Object.entries(steps)) {
        await desk.supervision.boundary(ctx);
        desk.supervision.event(id, step, "attempted", "worker");
        made.push(step);
        await wait;
        desk.supervision.event(id, step, "verified", "worker");
        ctx.checkpoint(step);
      }
      return done;
    } finally {
      desk.supervision.lifecycle(id, session, "closed");
    }
  };
}

/** One run in the middle of its first step. */
async function busy(options: DeskOptions = {}, more: Record<string, null> = { validate: null }) {
  const desk = new Desk(options);
  const session = new FakeSession();
  const first = gate();
  const made: string[] = [];
  const id = desk.add("Rapporto", visit(session, { browser_click: first.passed, ...more }, made));
  desk.dispatcher.start();
  await vi.waitFor(() => expect(made).toEqual(["browser_click"]));
  return { desk, session, first, made, id };
}

describe("what the owner sees", () => {
  it("takes one job snapshot per list, independent of the number of cards", () => {
    const desk = new Desk();
    for (let i = 0; i < 10; i++) desk.add(`Report ${i}`, async () => done);
    const active = vi.spyOn(desk.jobs, "listActive");
    expect(desk.supervision.list().active).toHaveLength(10);
    expect(active).toHaveBeenCalledTimes(1);
  });

  it("keeps the checkpoint reference and latest sequence on a compact history card", async () => {
    const desk = new Desk();
    const id = desk.add("Riepilogo", async (ctx, { supervision }) => {
      ctx.checkpoint("archive");
      supervision.event(ctx.run.id, "browser_snapshot", "verified", "agent");
      return done;
    });
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.status).toBe("succeeded"));
    const detail = desk.supervision.snapshot(id);
    const [card] = desk.supervision.list().history;
    expect(detail).toMatchObject(card);
    expect(card.step?.ref).toMatch(/^E\d+$/);
    expect(card.seq).toBe(detail.timeline.at(-1)?.seq);
    expect(card.step?.ref).not.toBe(`E${card.seq}`);
  });

  it("lists a run before its browser opens, while it works and after it closed", async () => {
    const desk = new Desk({
      usage: () => ({ mode: "repair", limits: { models: 10 }, models: 5, navigationCalls: 3, reviews: 2, note: "PRIVATE" }),
    });
    const session = new FakeSession();
    const first = gate();
    const id = desk.add("Rapporto", visit(session, { browser_click: first.passed }));
    expect(desk.card(id)).toMatchObject({ state: "queued", goal: "Rapporto", mode: "live", page: null, allowed: ["pause", "cancel"] });
    expect(desk.supervision.snapshot().active.map((run) => run.id)).toEqual([id]);

    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.step?.code).toBe("browser_click"));
    session.page.goto("/account?customer=4471902");
    expect(desk.card(id)).toMatchObject({
      state: "waiting_site", page: { origin: ORIGIN, label: "Area clienti" }, attempts: 1,
      wait: { reason: "site", until: expect.any(String) }, health: { worker: "ok", browser: "connected" },
      allowed: ["pause", "takeover", "cancel", "watch"],
    });
    const { sessions, activity, budget } = desk.supervision.snapshot(id);
    expect(sessions[0]).toMatchObject({ phase: "working", attempt: 1, closedAt: null, tabs: [{ acting: true, parentId: null }] });
    expect(activity.attempted?.label).toBe("Uso di un comando della pagina");
    expect(budget).toMatchObject({ mode: "Riparazione", items: expect.arrayContaining([
      { id: "models", label: "Chiamate al modello", used: 5, limit: 10 },
      { id: "navigationCalls", label: "Di cui per navigare", used: 3, limit: null },
      { id: "reviews", label: "Di cui per controllare", used: 2, limit: null },
    ]) });
    expect(JSON.stringify(desk.supervision.snapshot(id))).not.toMatch(/4471902|PRIVATE/);

    first.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(desk.supervision.snapshot()).toMatchObject({ active: [], history: [{ id, result: { outcome: "success" }, allowed: [] }] });
    expect(desk.supervision.snapshot(id).sessions[0]).toMatchObject({ endReason: "closed", closedAt: expect.any(String) });
    expect(desk.codes(id)).toEqual([
      "status:queued", "status:running", "browser:tab_opened", "browser:session_open", "browser:session_verified",
      "browser:session_working", "step:browser_click:attempted", "browser:page_changed", "step:browser_click:verified",
      "step:browser_click:reached", "browser:session_closed", "status:succeeded",
    ]);
  });

  it("keeps two runs that want the browser apart and says why one waits", async () => {
    const desk = new Desk({ workers: 2 });
    const first = gate();
    const session = new FakeSession();
    const winner = desk.add("Prima", visit(session, { browser_click: first.passed }));
    const waits: Work = async (ctx) => {
      ctx.checkpoint("waiting_for_browser");
      return { status: "waiting_for_login", result: "login_required" };
    };
    desk.dispatcher.start();
    await desk.until(winner, (run) => expect(run.state).toBe("waiting_site"));
    const same = desk.add("Stesso account", waits);
    const other = desk.add("Altro account", waits, "DEMO-002");
    await desk.until(same, (run) => expect(run.wait?.reason).toBe("profile_lock"));
    await desk.until(other, (run) => expect(run.wait?.reason).toBe("browser_slot"));
    expect(desk.card(same)).toMatchObject({ state: "queued", need: null, page: null });
    expect(desk.supervision.attention()).toEqual([]);
    first.open();
  });

  it("keeps simultaneous tasks visible to one owner even with a full queue", async () => {
    const desk = new Desk({ workers: 2 });
    const hold = gate();
    const report = desk.add("Rapporto", visit(new FakeSession(), { browser_click: hold.passed }), "DEMO-002");
    const request = desk.request("Visita", visit(new FakeSession(), { browser_click: hold.passed }));
    desk.dispatcher.start();
    try {
      for (const id of [report, request]) {
        await desk.until(id, (run) => expect(run.allowed).toContain("watch"));
      }
      const first = await desk.view(report, "watch");
      const second = await desk.view(request, "watch");
      await vi.waitFor(() => {
        expect(first.frames[0]).toEqual(JPEG);
        expect(second.frames[0]).toEqual(JPEG);
      });
      for (let i = 0; i < 51; i++) desk.add(`In coda ${i}`, async () => done);
      const visible = desk.supervision.snapshot().active.filter((item) => item.allowed.includes("watch"));
      expect(visible.map((item) => item.id).sort()).toEqual([report, request].sort());
      expect(first.socket.readyState).toBe(first.socket.OPEN);
      expect(second.socket.readyState).toBe(second.socket.OPEN);
    } finally {
      hold.open();
    }
  });

  it.each([
    ["waiting_for_login", "login_required", "login"],
    ["waiting_for_approval", "needs_payment", "payment"],
    ["waiting_for_approval", "needs_takeover", "takeover"],
  ] as const)("keeps an open private browser visible through a backlog during %s (%s)", async (status, result, kind) => {
    const desk = new Desk();
    const session = new FakeSession();
    const id = desk.request("Biglietto", async (ctx) => {
      desk.lifecycle(ctx, session, "open", "working", "login");
      return { status, result };
    });
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.status).toBe(status));
    for (let i = 0; i < 51; i++) desk.add(`In coda ${i}`, async () => done);
    const { active } = desk.supervision.snapshot();
    expect(active).toHaveLength(50);
    expect(active.find((run) => run.id === id)).toMatchObject({
      need: { kind }, health: { browser: "connected" }, allowed: ["cancel"],
    });
    desk.supervision.lifecycle(id, session, "closed");
    expect(desk.supervision.snapshot().active.some((run) => run.id === id)).toBe(false);
  });

  it("maps a popup to the tab that opened it and keeps the acting page", async () => {
    const { desk, session, id } = await busy();
    const popup = session.context.open("https://elsewhere.example/private/path", session.page);
    await vi.waitFor(() => expect(desk.supervision.snapshot(id).sessions[0].tabs).toHaveLength(2));
    await vi.waitFor(() => expect(desk.supervision.snapshot(id).sessions[0].tabs[1].parentId).not.toBeNull());
    const [main, child] = desk.supervision.snapshot(id).sessions[0].tabs;
    expect(main).toMatchObject({ acting: true, origin: ORIGIN });
    expect(child).toMatchObject({ acting: false, origin: null, label: "Altro sito", parentId: main.id });
    popup.close();
    expect(desk.supervision.snapshot(id).sessions[0].tabs.map((tab) => tab.id)).toEqual([main.id]);
    expect(JSON.stringify(desk.supervision.snapshot(id))).not.toMatch(/elsewhere|private\/path/);
  });

  it("calls a silent worker stalled although it still answers, once, and lets the owner stop it", async () => {
    const { desk, session, first, id, made } = await busy();
    const changes = vi.fn();
    desk.supervision.onChange(changes);
    desk.skew = 80_000;
    desk.supervision.tick();
    expect(desk.card(id).state).toBe("waiting_site");
    expect(desk.supervision.attention()).toEqual([]);

    desk.skew = 100_000;
    desk.supervision.tick();
    desk.supervision.tick();
    expect(desk.card(id)).toMatchObject({ state: "stalled", health: { worker: "ok", browser: "connected" } });
    expect(desk.supervision.snapshot(id).activity.advice).toContain("non viene ripetuta");
    const [notice] = desk.supervision.attention();
    expect(notice).toMatchObject({ runId: id });
    expect(desk.codes(id).filter((code) => code === "health:stalled")).toHaveLength(1);
    expect(changes).toHaveBeenCalledTimes(1);

    desk.supervision.tick();
    expect(desk.supervision.attention()).toEqual([notice]);
    expect((await desk.control(id, "cancel")).json()).toMatchObject({ status: "cancelled" });
    expect(desk.supervision.attention()).toEqual([]);
    first.open();
    session.page.close();
    await vi.waitFor(() => expect(desk.jobs.listActive()).toEqual([]));
    expect(made).toEqual(["browser_click"]);
  });

  it("distinguishes model and site waits even when their configured deadlines match", async () => {
    const { desk, id, first } = await busy();
    desk.supervision.event(id, "review_preview", "attempted", "agent");
    expect(desk.card(id).wait?.reason).toBe("model");
    desk.supervision.event(id, "review_preview", "verified", "agent");
    desk.supervision.event(id, "read_page", "attempted", "agent");
    expect(desk.card(id).wait?.reason).toBe("site");
    first.open();
  });

  it("sees a loop of one failing action before any deadline", async () => {
    const desk = new Desk();
    const hold = gate();
    const id = desk.add("Rapporto", async (ctx, { supervision }) => {
      for (let i = 0; i < 3; i++) {
        supervision.event(ctx.run.id, "browser_click", "attempted", "agent");
        supervision.event(ctx.run.id, "browser_click", "blocked", "agent");
      }
      await hold.passed;
      return done;
    });
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.state).toBe("stalled"));
    hold.open();
  });

  it("never calls a slow sign-in stalled and hides its page", async () => {
    const desk = new Desk();
    const session = new FakeSession();
    const id = desk.add("Rapporto", async (ctx, { supervision }) => {
      supervision.lifecycle(ctx.run.id, session, "open");
      ctx.checkpoint("waiting_for_login");
      supervision.lifecycle(ctx.run.id, session, "login");
      return { status: "waiting_for_login", result: "login_required" };
    });
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.status).toBe("waiting_for_login"));
    desk.skew = 3 * 60 * 60_000;
    desk.supervision.tick();
    expect(desk.card(id)).toMatchObject({ state: "owner", need: { kind: "login" }, allowed: ["cancel"], health: { browser: "connected" } });
    // The sign-in has its own notification
    expect(desk.supervision.attention()).toEqual([]);
    expect(desk.codes(id)).not.toContain("health:stalled");
    expect((await desk.grant(id, "watch")).json().error).toBe("not_available");
  });

  it.each([
    ["waiting_for_approval", "needs_approval", "approval"], ["waiting_for_approval", "needs_payment", "payment"],
    ["waiting_for_approval", "needs_details", "information"], ["waiting_for_approval", "needs_takeover", "takeover"],
    ["waiting_for_approval", "needs_choice", "information"], ["waiting_for_approval", "needs_review", "review"],
    ["waiting_for_login", "login_required", "login"],
  ] as const)("announces a request that waits with %s (%s) once", async (status, result, kind) => {
    const desk = new Desk();
    await desk.app();
    const wait: Work = async () => ({ status, result });
    const task = desk.request("Biglietto", wait);
    const report = desk.add("Rapporto", wait);
    desk.dispatcher.start();
    await desk.until(report, (run) => expect(run.status).toBe(status));
    expect(desk.card(task)).toMatchObject({ state: "owner", need: { kind } });
    const notices = desk.supervision.attention();
    expect(notices.filter((notice) => notice.runId === task)).toEqual([{ runId: task, key: expect.stringContaining(`:${kind}:`) }]);
    // The report announces its sign-in and its approval itself
    expect(notices.some((notice) => notice.runId === report)).toBe(kind !== "approval" && kind !== "login");
    expect(desk.supervision.attention()).toEqual(notices);
  });

  it("links the page of a request only if this server has it", async () => {
    const register = async (withPage: boolean) => {
      const desk = new Desk({ page: withPage ? "/richieste" : undefined });
      await desk.app();
      const waits: Work = async () => ({ status: "waiting_for_approval", result: "needs_payment" });
      return { desk, task: desk.request("Biglietto", waits), report: desk.add("Rapporto", waits) };
    };
    const { desk, task, report } = await register(true);
    expect(desk.card(task).request).toBe(`https://toro.fixture.test/richieste#${task}`);
    expect(desk.card(report).request).toBeNull();
    const other = await register(false);
    expect(other.desk.card(other.task)).toMatchObject({ task: true, request: null });
  });

  it("shows a real task budget with two reviews and no navigation calls, without the review input", async () => {
    const database = createDatabase(":memory:");
    const usage = new NavigationBudget(database.sqlite);
    const desk = new Desk({ database, usage: (id) => usage.usage(id) });
    const id = desk.request("Fattura", async (ctx, { supervision }) => {
      const release = usage.acquire(ctx.run.id, "repair", ctx.token);
      try {
        for (const code of ["review_understood", "review_preview"]) {
          await usage.charge(ctx.run.id, "repair", "review", async () => "private comparison");
          supervision.event(ctx.run.id, code, "verified", "agent");
        }
        return { status: "waiting_for_approval", result: "needs_approval" };
      } finally { release(); }
    });
    desk.dispatcher.start();
    await desk.until(id, (card) => expect(card.need?.kind).toBe("approval"));
    const detail = desk.supervision.snapshot(id);
    expect(detail.budget).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ id: "models", used: 2 }),
      expect.objectContaining({ id: "reviews", used: 2 }),
      expect.objectContaining({ id: "navigationCalls", used: 0 }),
    ]) });
    expect(detail.activity.verified.map((item) => item.label)).toEqual(["Revisione della richiesta", "Revisione dell'anteprima"]);
    expect(JSON.stringify(detail)).not.toContain("private comparison");
  });

  it("does not count a query change on the same page as verified progress", async () => {
    const { desk, session, first, id } = await busy();
    session.page.goto("/account");
    const before = desk.card(id);
    desk.skew += 10_000;
    session.page.goto("/account?token=redacted");
    expect(desk.card(id)).toMatchObject({ progressAt: before.progressAt, seq: before.seq });
    expect(JSON.stringify(desk.supervision.snapshot(id))).not.toContain("redacted");
    first.open();
  });

  it("tells a lost worker from a lost browser", async () => {
    const { desk, session, first, id } = await busy();
    session.context.emit("close");
    expect(desk.card(id).health).toMatchObject({ worker: "ok", browser: "lost" });
    expect(desk.codes(id)).toContain("browser:session_disconnected");
    desk.database.sqlite.prepare("UPDATE automation_runs SET lease_until = ? WHERE id = ?").run(new Date(0).toISOString(), id);
    expect(desk.card(id).health.worker).toBe("lost");
    first.open();
  });

  it("shows a scheduled retry with its time and its reason", async () => {
    const desk = new Desk();
    const id = desk.add("Rapporto", async () => ({ status: "transient", result: "portal_unavailable" }));
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.state).toBe("retry"));
    expect(desk.card(id).wait).toMatchObject({ reason: "retry", label: "Il sito non risponde", until: expect.any(String) });
  });

  it("does not offer to repeat an action whose outcome is missing", async () => {
    const desk = new Desk();
    const unsafe = desk.add("Invio", async (ctx, { supervision }) => {
      supervision.event(ctx.run.id, "submit_invoice", "attempted", "worker");
      return { status: "failed", result: "handler_error" };
    });
    const safe = desk.add("Lettura", async (ctx, { supervision }) => {
      supervision.event(ctx.run.id, "browser_snapshot", "attempted", "agent");
      return { status: "failed", result: "handler_error" };
    });
    desk.dispatcher.start();
    await desk.until(safe, (run) => expect(run.status).toBe("failed"));
    expect(desk.card(unsafe)).toMatchObject({ state: "unverified", result: { outcome: "unverified" }, allowed: [] });
    expect(desk.card(safe)).toMatchObject({ state: "finished", allowed: ["retry"] });
    expect((await desk.control(unsafe, "retry")).json().error).toBe("not_allowed");
    expect(desk.supervision.attention().map((item) => item.runId)).toEqual([unsafe]);
  });

  it("keeps earlier effects and partial success when the event window rolls over", async () => {
    const desk = new Desk();
    const run = desk.add("Invio", async (ctx, { supervision }) => {
      supervision.event(ctx.run.id, "validate", "verified", "worker");
      supervision.event(ctx.run.id, "submit_invoice", "attempted", "worker");
      desk.database.sqlite.prepare(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1000)
        INSERT INTO automation_run_events (run_id, at, attempt, kind, code, actor)
        SELECT ?, ?, 1, 'browser', 'page_changed', 'worker' FROM n
      `).run(ctx.run.id, new Date().toISOString());
      return { status: "failed", result: "handler_error" };
    });
    desk.dispatcher.start();
    await desk.until(run, (view) => expect(view.status).toBe("failed"));
    const expected = { state: "unverified", result: { outcome: "unverified", partial: true }, allowed: [] };
    expect(desk.supervision.list().history[0]).toMatchObject(expected);
    expect(desk.card(run)).toMatchObject(expected);
    expect((await desk.control(run, "retry")).statusCode).toBe(409);
    // Reviewing the automation definition is not verification of the external effect.
    const app = Fastify();
    registerAutomationRoutes(app, desk.controls, {
      logger: createLogger("silent"), requireOwner: async () => {}, supervision: desk.supervision,
    });
    const { automationId, revision } = desk.store.run(run);
    try {
      const retry = await app.inject({
        method: "POST", url: `/api/automations/runs/${run}/retry`,
        payload: { automationId, revision, mode: "live", next: [] },
      });
      expect(retry.statusCode).toBe(409);
      expect(retry.json().error).toMatch(/uncertain/);
    } finally {
      await app.close();
    }
    desk.supervision.event(run, "submit_invoice", "blocked", "worker");
    expect(desk.card(run)).toMatchObject({ state: "finished", allowed: ["retry"], result: { partial: true } });
  });

  it("clears unverified status once the owner reconciles the last effect, without claiming success", async () => {
    const desk = new Desk();
    const run = desk.request("Biglietto", async (ctx, { supervision }) => {
      supervision.event(ctx.run.id, "submit_order", "attempted", "worker");
      return { status: "uncertain", result: "outcome_unverified" };
    });
    desk.dispatcher.start();
    await desk.until(run, (view) => expect(view.state).toBe("unverified"));
    // The owner surface sets this terminal result only after every outstanding effect is settled.
    desk.database.sqlite.prepare("UPDATE automation_runs SET status='cancelled', result='owner_recorded_receipt' WHERE id=?").run(run);
    expect(desk.card(run)).toMatchObject({
      state: "finished", result: { outcome: "cancelled", partial: true, label: expect.stringContaining("ricevuta") }, allowed: [],
    });
    expect(desk.supervision.attention()).toEqual([]);
  });

  it("stores only codes: free text from a caller never reaches the owner or the ledger", async () => {
    const { desk, id } = await busy();
    desk.supervision.event(id, "il mio numero 3471234567 <b>", "proposed", "agent");
    const stored = JSON.stringify(desk.database.sqlite.prepare("SELECT * FROM automation_run_events").all());
    expect(stored).not.toContain("347");
    expect(desk.supervision.snapshot(id).activity.next).toMatchObject({ code: "step", label: "Passaggio «step»" });
  });
});

describe("pause, takeover and return", () => {
  it("acknowledges a pause only between two actions and goes on from there", async () => {
    const { desk, first, made, id } = await busy();
    const asked = (await desk.control(id, "pause")).json();
    expect(asked).toMatchObject({ state: "waiting_site", control: { state: "pause_requested" } });
    first.open();
    await desk.until(id, (run) => expect(run.state).toBe("paused"));
    expect(made).toEqual(["browser_click"]);
    desk.skew += 60_000;
    desk.supervision.tick();
    expect(desk.card(id).state).toBe("paused");
    desk.skew = 0;

    await desk.control(id, "resume");
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(made).toEqual(["browser_click", "validate"]);
    expect(desk.card(id).attempts).toBe(1);
  });

  it("gives the page to one of two devices and takes the agent's hand off first", async () => {
    const { desk, session, first, made, id } = await busy();
    const { revision } = desk.card(id);
    const answers = await Promise.all([desk.control(id, "takeover", OWNER, revision), desk.control(id, "takeover", tablet, revision)]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
    const [winner, loser] = answers[0].statusCode === 200 ? [OWNER, tablet] : [tablet, OWNER];
    expect(answers.find((answer) => answer.statusCode === 409)!.json()).toMatchObject({ error: "changed", run: { control: { mine: false } } });
    // Still Toro's: the action in progress has not ended
    expect((await desk.grant(id, "control", winner)).statusCode).toBe(409);

    first.open();
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    expect(desk.supervision.epoch(id)).toBe(1);
    expect((await desk.grant(id, "control", loser)).json().error).toBe("controlled_elsewhere");
    expect((await desk.control(id, "return", loser)).json().error).toBe("not_allowed");
    const view = await desk.view(id, "control", winner);
    await vi.waitFor(() => expect(view.frames).toEqual([JPEG]));
    view.send({ type: "text", text: "ciao" });
    await vi.waitFor(() => expect(session.inputs).toEqual([{ type: "text", text: "ciao" }]));
    expect(made).toEqual(["browser_click"]);

    await desk.control(id, "return", winner);
    expect((await view.closed)[0]).toBe(1000);
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(session.check).toHaveBeenCalled();
    expect(session.viewing).toBe(0);
    expect(made).toEqual(["browser_click", "validate"]);
    expect(desk.codes(id)).toEqual(expect.arrayContaining(["control:owner", "control:returning", "control:resumed"]));
  });

  it.each([
    ["another site", (session: FakeSession) => session.page.goto("https://elsewhere.example/"), "resume_wrong_origin"],
    ["another account", (session: FakeSession) => { session.state = "mismatch"; }, "resume_wrong_account"],
    ["no account", (session: FakeSession) => { session.state = "login"; }, "resume_login_required"],
    ["a closed page", (session: FakeSession) => session.page.close(), "resume_page_lost"],
  ])("does not go on when the owner leaves %s behind", async (_case, change, result) => {
    const { desk, session, first, made, id } = await busy();
    await desk.control(id, "takeover");
    first.open();
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    change(session);
    await desk.control(id, "return");
    await desk.until(id, (run) => expect(run.status).toBe("review"));
    expect(desk.card(id)).toMatchObject({ result: null, state: "owner", need: { kind: "review" }, control: { state: "toro" } });
    expect(desk.store.run(id).result).toBe(result);
    expect(made).toEqual(["browser_click"]);
    expect(desk.supervision.attention()).toHaveLength(1);
  });

  it("frees the browser when a pause lasts too long and resumes the same run later", async () => {
    const { desk, session, first, made, id } = await busy({ supervision: { pauseMs: 60 } });
    await desk.control(id, "pause");
    first.open();
    await desk.until(id, (run) => expect(run.status).toBe("review"));
    expect(desk.card(id)).toMatchObject({ state: "paused", need: null, allowed: ["resume", "cancel"], health: { browser: "none" } });
    expect(desk.supervision.attention()).toEqual([]);
    expect(session.viewing).toBe(0);

    const answer = await desk.control(id, "resume");
    expect(answer.json()).toMatchObject({ id, control: { state: "toro" } });
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(desk.card(id)).toMatchObject({ attempts: 2, result: { outcome: "success" } });
    expect(made).toEqual(["browser_click", "browser_click", "validate"]);
  });

  it("stops a queued run before its first action", async () => {
    const desk = new Desk();
    const work = vi.fn(async () => done);
    const id = desk.add("Rapporto", work);
    await desk.control(id, "pause");
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.state).toBe("paused"));
    expect(work).not.toHaveBeenCalled();
    await desk.control(id, "resume");
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("cancels while the owner has the page and lets nothing more through", async () => {
    const { desk, session, first, made, id } = await busy();
    await desk.control(id, "takeover");
    first.open();
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    const view = await desk.view(id, "control");
    expect((await desk.control(id, "cancel")).json().status).toBe("cancelled");
    expect((await view.closed)[0]).toBe(4001);
    await vi.waitFor(() => expect(desk.jobs.listActive()).toEqual([]));
    expect(desk.card(id)).toMatchObject({ state: "finished", result: { outcome: "cancelled", partial: true }, control: { state: "toro" } });
    expect(desk.supervision.snapshot(id).summary).toContain("Alcuni passaggi sono riusciti");
    expect(session.inputs).toEqual([]);
    expect(made).toEqual(["browser_click"]);
  });

  it("withdraws a request before the worker has met it", async () => {
    const { desk, first, id } = await busy();
    await desk.control(id, "pause");
    await desk.control(id, "resume");
    await desk.control(id, "takeover");
    await desk.control(id, "return");
    first.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(desk.supervision.epoch(id)).toBe(0);
    expect(desk.codes(id)).not.toContain("control:owner");
  });

  it("drains the browser if the request is withdrawn during the handoff", async () => {
    const { desk, session, first, id } = await busy();
    const requested = gate();
    const completing = gate();
    const hands: string[] = [];
    Object.assign(session, { control: async (who: "owner" | "toro") => {
      hands.push(who);
      if (who === "owner") {
        requested.open();
        await completing.passed;
      }
    } });
    await desk.control(id, "takeover");
    first.open();
    await requested.passed;
    await desk.control(id, "return");
    completing.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    expect(hands).toEqual(["owner", "toro"]);
    expect(desk.supervision.epoch(id)).toBe(0);
    expect(desk.codes(id)).not.toContain("control:owner");
  });

  it.each([
    ["account_mismatch", "resume_wrong_account"],
    ["login_required", "resume_login_required"],
    ["browser_busy", "resume_page_lost"],
  ] as const)("stops for review when the browser refuses takeover with %s", async (code, reason) => {
    const { desk, session, first, made, id } = await busy();
    Object.assign(session, { control: async () => { throw new BrowserError(code); } });
    await desk.control(id, "takeover");
    first.open();
    await desk.until(id, (run) => expect(run.status).toBe("review"));
    expect(desk.store.run(id).result).toBe(reason);
    expect(made).toEqual(["browser_click"]);
    expect(desk.supervision.epoch(id)).toBe(0);
  });

  it("refuses a control on a state the owner has not seen", async () => {
    const { desk, first, id } = await busy();
    const { revision } = desk.card(id);
    await desk.control(id, "pause");
    const late = await desk.control(id, "cancel", OWNER, revision);
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ error: "changed", run: { id, control: { state: "pause_requested" } } });
    expect(desk.store.run(id).status).toBe("running");
    first.open();
  });

  it("lets the worker of a session without an account check be paused but not replaced", async () => {
    const desk = new Desk();
    const { check: _check, ...session } = Object.assign(new FakeSession(), {});
    const first = gate();
    const id = desk.add("Richiesta", async (ctx, { supervision }) => {
      supervision.lifecycle(ctx.run.id, session as FakeSession, "working");
      await first.passed;
      await supervision.boundary(ctx);
      return done;
    });
    desk.dispatcher.start();
    await desk.until(id, (run) => expect(run.health.browser).toBe("connected"));
    expect(desk.card(id).allowed).toEqual(["pause", "cancel"]);
    await desk.control(id, "pause");
    first.open();
    await desk.until(id, (run) => expect(run.state).toBe("paused"));
    await desk.control(id, "resume");
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
  });
});

describe("restart and history", () => {
  it("closes what a crash left open and never gives the page back by itself", async () => {
    const { desk, first, id } = await busy();
    await desk.control(id, "takeover");
    first.open();
    await desk.until(id, (run) => expect(run.control.state).toBe("owner"));
    const before = desk.supervision.cursor();
    // Another process opens the same database. The first one is still there only because this is a test
    const next = new Desk({ database: desk.database });
    const run = next.card(id);
    expect(run).toMatchObject({ id, control: { state: "paused", mine: false }, health: { browser: "lost" } });
    expect(next.supervision.snapshot(id).sessions).toMatchObject([{ endReason: "orphaned" }]);
    expect(next.codes(id)).toEqual(expect.arrayContaining(["browser:session_orphaned", "control:controller_lost"]));
    expect(next.supervision.since(before).changes).toMatchObject([{ runId: id }]);
    expect((await next.grant(id, "control")).statusCode).toBe(409);
  });

  it("reports each run once after a gap, and asks for a reload when the gap is too big", async () => {
    const { desk, first, id } = await busy();
    const cursor = desk.supervision.cursor();
    expect(desk.supervision.since(cursor)).toEqual({ reset: false, cursor, changes: [] });
    first.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
    const missed = desk.supervision.since(cursor);
    expect(missed.changes).toEqual([{ runId: id, seq: missed.cursor, revision: desk.card(id).revision }]);
    expect(desk.supervision.since(missed.cursor + 1).reset).toBe(true);
    desk.skew = 25 * 60 * 60_000;
    expect(desk.supervision.since(cursor).reset).toBe(true);
    expect(desk.supervision.since(missed.cursor).reset).toBe(false);
  });

  it("adds runs that are older than supervision and keeps their history", async () => {
    const database = createDatabase(":memory:");
    for (const name of ["admitted", "status", "step"]) database.sqlite.exec(`DROP TRIGGER automation_supervision_${name}`);
    const old = new Desk({ database });
    const id = old.add("Vecchia", async () => done);
    expect(old.codes(id)).toEqual([]);
    expect(old.card(id)).toMatchObject({ state: "queued", revision: 1, allowed: ["pause", "cancel"] });
    migrateSupervision(database.sqlite);
    migrateSupervision(database.sqlite);
    expect((await old.control(id, "cancel")).json().status).toBe("cancelled");
    expect(old.codes(id)).toEqual(["control:cancel_requested", "status:cancelled"]);
  });

  it("shows runs that no worker holds in the jobs list and cancels them there", async () => {
    const desk = new Desk();
    const id = desk.add("Rapporto", async () => done);
    expect(desk.jobs.getJob(id)).toMatchObject({ id, kind: "automation", status: "queued", title: "Rapporto", canCancel: true });
    expect(desk.jobs.cancelJob(id)).toBeTruthy();
    expect(desk.store.run(id).status).toBe("cancelled");
    expect(desk.jobs.getJob(id)).toMatchObject({ status: "cancelled", canCancel: false });
    desk.supervision.close();
    expect(desk.jobs.runs).toBeUndefined();
  });

  it("does not let a failing ledger or listener stop the work", async () => {
    const { desk, session, first, id } = await busy();
    desk.supervision.onChange(() => { throw new Error("broken reader"); });
    const prepare = vi.spyOn(desk.database.sqlite, "transaction").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => {
      desk.supervision.event(id, "browser_click", "verified", "worker");
      desk.supervision.lifecycle(id, session, "verified");
    }).not.toThrow();
    prepare.mockRestore();
    expect(desk.supervision.snapshot().degraded).toBe(true);
    first.open();
    await desk.until(id, (run) => expect(run.state).toBe("finished"));
  });

  it("ends an attempt with the outcome the dispatcher stores", () => {
    expect(new SupervisionStop("paused_by_owner").outcome).toEqual({ status: "review", result: "paused_by_owner" });
    expect(({} as Execution).run).toBeUndefined();
  });
});
