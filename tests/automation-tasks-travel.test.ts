import { expect, test } from "vitest";
import { DEMO_PROVIDERS, providerDirectory } from "../src/automations/tasks/fixtures.js";
import { SITE_LOGIN, SITES } from "../src/automations/tasks/sites.js";
import type { Mail } from "../src/automations/tasks/types.js";
import { bench, describeTasks, type Bench } from "./automation-tasks-harness.js";

const REQUEST = "Buy me a FlixBus ticket to Amsterdam for the dates of the hostel reservation in my email.";
const OTHER = providerDirectory([{ ...DEMO_PROVIDERS[0], id: "rides", origin: SITES.travelOther }]);

/** Up to the first approval, with the cheapest journey. */
async function toApproval(b: Bench, answer = "Milano, solo andata") {
  let view = await b.ask(REQUEST);
  view = await b.reply(view.runId, "answer", { text: answer });
  while (view.pending?.kind === "choice") view = await b.reply(view.runId, "choose", { option: view.pending.options![0].id });
  expect(view.pending?.kind).toBe("approval");
  return view;
}
async function pay(b: Bench, runId: string) {
  expect(b.view(runId).pending?.kind).toBe("payment");
  await b.onScreen(runId);
  return b.reply(runId, "returned");
}

describeTasks("travel", () => {
  test("goes from one sentence on an unknown site to a verified ticket", async () => {
    const b = await bench();
    let view = await b.ask(REQUEST);
    const { runId } = view;
    expect(view).toMatchObject({ status: "waiting_for_approval", result: "needs_details", pending: { fields: [{ name: "origin" }, { name: "returnTrip" }] } });
    expect(view.pending!.question).toBe("Ho trovato la prenotazione ad Amsterdam per il 19–22 febbraio 2027. Da dove parti? Vuoi anche il ritorno il 22 febbraio?");
    // Nothing is opened before the question is answered, and the cancelled booking plays no part
    expect(b.sites.hits).toEqual([]);

    view = await b.reply(runId, "answer", { text: "Milano, solo andata" });
    expect(view.pending!.options!.map(({ label }) => label)).toEqual([
      "21:30 Milano Nord → 14:45 del 20 febbraio Amsterdam Centrale, 44,98 €", "06:15 Milano Nord → 22:40 Amsterdam Centrale, 69,90 €",
    ]);
    expect(view.pending!.options![0].details).toMatchObject({ attenzione: "Arrivi dopo il giorno del check-in" });
    view = await b.reply(runId, "choose", { option: view.pending!.options![1].id });
    const { effect } = view.pending!;
    expect(effect).toMatchObject({
      kind: "booking", state: "proposed", origin: SITES.travel, account: "••••001",
      payload: { partenza: "2027-02-19 06:15", arrivo: "2027-02-19 22:40", passeggero: "Passeggero Demo", totaleCents: 6990, voci: [{ voce: "Tariffa" }, { voce: "Commissione di servizio", importo: "1,50 €" }] },
    });
    expect(b.sites.sent).toEqual([]);

    view = await b.approve(runId);
    expect(b.posts("/reserve")).toHaveLength(1);
    expect(view.pending).toMatchObject({ kind: "payment", effect: { payload: { totaleCents: 6990 } } });
    expect(b.posts("/pay/VD-10001")).toEqual([]);
    view = await pay(b, runId);
    expect(view).toMatchObject({
      status: "succeeded", result: "tickets_verified", runId,
      outcome: { tratte: [{ leg: "outbound", status: "verificato", reference: "VD-10001" }] },
    });
    const [leg] = view.outcome!.tratte as { documento: string }[];
    expect(b.tasks.document(runId, leg.documento).bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(b.posts("/reserve")).toHaveLength(1);
    expect(b.sites.orders).toMatchObject([{ state: "paid", cents: 6990 }]);
    // The site was explored once, then replayed without a model
    expect(b.charges.every((charge) => charge.startsWith("discovery:"))).toBe(true);
    expect(b.charges.length).toBeLessThan(16);
    expect(view.workflow).toEqual({ available: true, steps: 5 });
    expect(b.phases).toContain("login");
    expect(b.phases.at(-1)).toBe("closed");
  });

  test("books both ways on another site with other words, order and structure", async () => {
    const b = await bench({}, { providers: OTHER });
    let view = await b.ask("Comprami un biglietto FlixBus per Amsterdam per le date dell'ostello nella mia email");
    const { runId } = view;
    view = await b.reply(runId, "answer", { values: { origin: "Milano", returnTrip: true } });
    expect(view.pending!.question).toContain("andata");
    view = await b.reply(runId, "choose", { option: view.pending!.options![0].id });
    expect(view.pending!.question).toContain("ritorno da Amsterdam a Milano del 22 febbraio");
    // Both journeys are chosen before anything is reserved
    expect(b.sites.sent).toEqual([]);
    view = await b.reply(runId, "choose", { option: view.pending!.options![0].id });
    await b.approve(runId);
    view = await pay(b, runId);
    expect(view.pending).toMatchObject({ kind: "approval", effect: { payload: { tratta: "ritorno", da: "Amsterdam North" } } });
    await b.approve(runId);
    view = await pay(b, runId);
    expect(view).toMatchObject({ status: "succeeded", outcome: { tratte: [{ leg: "outbound", status: "verificato" }, { leg: "return", status: "verificato" }] } });
    expect(b.sites.orders.map(({ from, to, date, state }) => [from, to, date, state])).toEqual([
      ["Milano", "Amsterdam", "2027-02-19", "paid"], ["Amsterdam", "Milano", "2027-02-22", "paid"],
    ]);
  });

  test("surfaces a ticket that already exists, in the mail or on the site, and buys nothing", async () => {
    const mail: Mail = { id: "m9", from: "x@y.test", subject: "Il tuo biglietto", receivedAt: "2026-12-20T10:00:00Z", text: "Riferimento: VD-777\nDa: Milano\nA: Amsterdam\nData: 19 febbraio 2027" };
    const b = await bench();
    const { search } = b.fixtures.dependencies.mail!;
    b.fixtures.dependencies.mail!.search = async (topic, signal) => (topic === "ticket" ? [mail] : search(topic, signal));
    let view = await b.ask(REQUEST);
    view = await b.reply(view.runId, "answer", { text: "Milano, solo andata" });
    expect(view).toMatchObject({ status: "succeeded", result: "existing_match", outcome: { tratte: [{ status: "già presente", reference: "VD-777" }] } });

    b.fixtures.dependencies.mail!.search = search;
    b.sites.orders.push({ reference: "VD-555", from: "Milano", to: "Amsterdam", date: "2027-02-19", passenger: "Passeggero Demo", cents: 4498, state: "awaiting" });
    view = await b.ask(REQUEST, "req-2");
    view = await b.reply(view.runId, "answer", { text: "Milano, solo andata" });
    expect(view).toMatchObject({ result: "existing_match", outcome: { tratte: [{ reference: "VD-555" }] } });
    expect(b.sites.sent).toEqual([]);
  });

  test("a changed fare invalidates the approval, and a stale confirmation does nothing", async () => {
    const b = await bench();
    let view = await toApproval(b);
    const { runId, revision } = view;
    const old = view.pending!.effect!;
    b.sites.behaviour.surcharge = 500;
    view = await b.approve(runId);
    expect(view.pending).toMatchObject({ kind: "approval", question: expect.stringContaining("Il prezzo è cambiato da 44,98 € a 49,98 €") });
    expect(view.effects.map(({ state }) => state)).toEqual(["superseded", "proposed"]);
    expect(() => b.tasks.respond(runId, revision, "approve", { effectId: old.id, hash: old.hash })).toThrow(/cambiata/);
    expect(() => b.tasks.respond(runId, view.revision, "approve", { effectId: old.id, hash: old.hash })).toThrow(/non corrisponde/);
    expect(b.sites.sent).toEqual([]);
    // Too late is not approved either
    b.clock += 16 * 60_000;
    expect(() => b.tasks.respond(runId, view.revision, "approve", { effectId: view.pending!.effect!.id, hash: view.pending!.effect!.hash })).toThrow(/scaduta/);
    view = await b.work(runId);
    expect(view.pending!.kind).toBe("approval");
    expect(b.sites.sent).toEqual([]);
    await b.approve(runId);
    expect(b.posts("/reserve")).toHaveLength(1);
  });
});

describeTasks("travel corrections", () => {
  test("asks which stay it is and drops only what a correction touches", async () => {
    const b = await bench();
    const { search } = b.fixtures.dependencies.mail!;
    b.fixtures.dependencies.mail!.search = async (topic, signal) => (await search(topic, signal)).filter(({ id }) => id !== "mail_demo_3");
    let view = await b.ask(REQUEST);
    const { runId } = view;
    expect(view.pending!.options!.map(({ label }) => label)).toEqual(["Amsterdam, 19–22 febbraio 2027", "Amsterdam, 5–7 marzo 2027"]);
    view = await b.reply(runId, "choose", { option: "OST-4821" });
    view = await b.reply(runId, "answer", { text: "Milano, solo andata" });
    view = await b.reply(runId, "choose", { option: view.pending!.options![0].id });
    const stale = view.pending!.effect!;
    view = await b.reply(runId, "answer", { values: { origin: "Torino" } });
    expect(view.pending).toMatchObject({ kind: "choice", question: expect.stringContaining("Torino") });
    expect(view.effects).toMatchObject([{ id: stale.id, state: "superseded" }]);
    const facts = Object.fromEntries(view.facts.map(({ name, value }) => [name, value]));
    expect(facts).toMatchObject({ returnTrip: false, passenger: "Passeggero Demo", outboundDate: "2027-02-19" });
    expect(facts).not.toHaveProperty(["offer.outbound"]);
  });

  test("the owner signs in alone, and later requests reuse the session", async () => {
    const b = await bench({ login: true });
    let view = await b.ask(REQUEST);
    const { runId } = view;
    view = await b.reply(runId, "answer", { text: "Milano, solo andata" });
    expect(view).toMatchObject({ status: "waiting_for_login", result: "login_required", pending: { kind: "login" } });
    const before = b.charges.length;
    await b.onScreen(runId, SITE_LOGIN);
    expect(b.tasks.handoff(runId)).not.toBeNull();
    view = await b.reply(runId, "returned");
    expect(b.tasks.handoff(runId)).toBeNull();
    expect(view.pending!.kind).toBe("choice");
    expect(before).toBe(0);
    await b.restart();
    view = await b.ask(REQUEST, "req-2");
    view = await b.reply(view.runId, "answer", { text: "Milano, solo andata" });
    expect(view.pending!.kind).toBe("choice");
    expect(b.phases.filter((phase) => phase === "login")).toHaveLength(1);
    // The password is nowhere in what Toro keeps
    expect(JSON.stringify([b.events, b.view(runId), b.database.sqlite.prepare("SELECT * FROM automation_task_facts").all()])).not.toContain(`"${SITE_LOGIN}"`);
  });
});
