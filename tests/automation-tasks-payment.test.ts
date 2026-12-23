import { expect, test } from "vitest";
import { REDELIVERY_MS } from "../src/automations/store.js";
import { bench, describeTasks, type Bench } from "./automation-tasks-harness.js";

const REQUEST = "Comprami un biglietto FlixBus da Milano per Amsterdam, solo andata, per le date dell'ostello nella mia email";

async function approved(b: Bench) {
  let view = await b.ask(REQUEST);
  view = await b.reply(view.runId, "choose", { option: view.pending!.options![0].id });
  return b.approve(view.runId);
}

describeTasks("travel effects", () => {
  test("a lost answer is settled from the site's own list, without a second reservation", async () => {
    const b = await bench({ lostAck: true });
    const view = await approved(b);
    expect(view.pending).toMatchObject({ kind: "payment", effect: { payload: { ordine: "VD-10001" } } });
    expect(view.effects).toMatchObject([{ kind: "booking", state: "verified", reference: "VD-10001" }, { kind: "payment", state: "claimed" }]);
    expect(b.posts("/reserve")).toHaveLength(1);
  });

  test("without any trace on the site the outcome stays unverified, and nobody can send it again", async () => {
    const b = await bench({ forgets: true });
    const view = await approved(b);
    expect(view).toMatchObject({ status: "uncertain", result: "outcome_unverified", effects: [{ state: "uncertain" }] });
    expect(view.summary).toContain("Il sito potrebbe aver ricevuto la richiesta");
    expect(b.posts("/reserve")).toHaveLength(1);
    expect(() => b.store.retry(view.runId)).toThrow();
    // Neither can the same request under another name
    b.sites.behaviour.forgets = false;
    expect(await b.ask(REQUEST, "req-2")).toMatchObject({ status: "review", result: "prior_outcome_unverified" });
    expect(b.posts("/reserve")).toHaveLength(1);
  });

  test("a higher total at the checkout needs a new decision before the owner pays", async () => {
    const b = await bench({ checkoutExtra: 300 });
    let view = await approved(b);
    const { runId } = view;
    expect(view.pending).toMatchObject({ kind: "approval", question: expect.stringContaining("47,98 € invece dei 44,98 €"), effect: { kind: "payment" } });
    expect(b.tasks.handoff(runId)).toBeNull();
    view = await b.approve(runId);
    expect(view.pending).toMatchObject({ kind: "payment", effect: { payload: { totaleCents: 4798 } } });
    // Coming back without paying opens the same order again, never another one
    view = await b.reply(runId, "returned");
    expect(view.pending).toMatchObject({ kind: "payment", effect: { payload: { ordine: "VD-10001" } } });
    await b.onScreen(runId);
    view = await b.reply(runId, "returned");
    expect(view.status).toBe("succeeded");
    expect(b.sites.sent.map(({ path }) => path.split("/")[1])).toEqual(["reserve", "pay"]);
  });

  test("a payment without a ticket is reported as partial, and only the ticket is looked for", async () => {
    const b = await bench({ ticketReady: false });
    let view = await approved(b);
    const { runId } = view;
    await b.onScreen(runId);
    view = await b.reply(runId, "returned");
    expect(view).toMatchObject({ status: "review", result: "ticket_missing", outcome: { tratte: [{ status: "pagato, biglietto non ancora disponibile" }] } });
    expect(view.effects.map(({ state }) => state)).toEqual(["verified", "verified"]);
    b.sites.behaviour.ticketReady = true;
    b.store.retry(runId);
    view = await b.work(runId);
    expect(view).toMatchObject({ status: "succeeded", outcome: { tratte: [{ status: "verificato", documento: expect.stringMatching(/^doc_/) }] } });
    expect(b.sites.sent).toHaveLength(2);
  });

  test("survives a restart while the owner pays, and believes the site when the owner declines", async () => {
    const b = await bench();
    let view = await approved(b);
    const { runId } = view;
    await b.restart();
    expect(b.view(runId)).toMatchObject({ runId, status: "waiting_for_approval", pending: { kind: "payment" } });
    expect(b.tasks.handoff(runId)).toBeNull();
    view = await b.reply(runId, "returned");
    expect(view.pending!.kind).toBe("payment");
    expect(b.tasks.handoff(runId)).not.toBeNull();
    // While the owner has the page, Toro has not
    await expect(b.tasks.handoff(runId)!.read()).rejects.toThrow("browser_busy");
    view = await b.reply(runId, "reject");
    expect(view).toMatchObject({ status: "rejected", result: "payment_declined", effects: [{ state: "verified" }, { state: "void" }] });
    expect(b.sites.sent).toHaveLength(1);
  });

  test("two attempts at the same time never share or lose the browser", async () => {
    const b = await bench();
    const first = b.tasks.intake(REQUEST, "req-1").runId;
    const second = b.tasks.intake("Apri un ticket di assistenza per la fattura duplicata F-2041", "req-2").runId;
    // The first attempt stops in the middle of its work, with the browser open
    let release = () => {};
    const reached = new Promise<void>((resolve) => {
      b.boundary = async (ctx) => {
        if (ctx.run.id !== first || b.store.run(first).step !== "browser_opening") return;
        b.boundary = async () => {};
        resolve();
        await new Promise<void>((go) => { release = go; });
      };
    });
    const working = b.attempt();
    await reached;
    expect(await b.attempt()).toMatchObject({ result: "needs_browser" });
    expect(b.view(second)).toMatchObject({ status: "waiting_for_approval", pending: { kind: "browser" } });
    release();
    expect(await working).toMatchObject({ result: "needs_choice" });
    // Once the first one is done, the other wakes up by itself
    await expect.poll(() => { b.tasks.tick(); return b.view(second).status; }).toBe("queued");
    // Simulate a queued delivery that has not reached a worker yet. Otherwise work(first)
    // drains the older dispatch for the second task before it can reach checkout.
    const [delivery] = b.store.due(1);
    expect(delivery.runId).toBe(second);
    b.store.dispatched(delivery);
    let view = b.view(first);
    view = await b.reply(first, "choose", { option: view.pending!.options![0].id });
    await b.approve(first);
    const page = b.tasks.handoff(first);
    expect(page).not.toBeNull();
    expect(page!.ownerOrigin).toBe("http://viaggi.demo.test");
    // An attempt that finds the page with the owner leaves it there
    b.clock += REDELIVERY_MS;
    expect((await b.work(second)).pending?.kind).toBe("browser");
    expect(b.tasks.handoff(first)).toBe(page);
    await b.onScreen(first);
    expect((await b.reply(first, "returned")).status).toBe("succeeded");
  });

  test("one browser: another task waits for it and then continues by itself", async () => {
    const b = await bench();
    const { runId } = await approved(b);
    let other = await b.ask("Apri un ticket di assistenza per la fattura duplicata F-2041", "req-2");
    expect(other).toMatchObject({ result: "needs_browser", pending: { kind: "browser", actions: [] } });
    b.store.cancel(runId);
    b.tasks.tick();
    await expect.poll(() => { b.tasks.tick(); return b.view(other.runId).status; }).toBe("queued");
    other = await b.work(other.runId);
    expect(other.pending!.kind).toBe("approval");
  });
});
