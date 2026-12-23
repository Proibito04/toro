import { expect, test } from "vitest";
import type { Dependencies } from "../src/automations/tasks/index.js";
import { bench, describeTasks } from "./automation-tasks-harness.js";

const FULL = 'Prepara una fattura da 560 € per Rudy "Manutenzione sito gennaio", totale finale';
const customers = (...list: [string, string][]): Dependencies["billing"] => ({
  customers: async () => list.map(([ref, legalName]) => ({ ref, names: ["Rudy"], legalName, taxId: `DEMO000000000${ref}`, verified: true })),
  settings: async () => ({ version: "demo-1", issuer: "Studio Toro Demo", reviewed: true, charges: [] }),
  history: async () => [],
});

describeTasks("invoice", () => {
  test("a complete request reaches the preview with no questions and no navigation call, and is sent once", async () => {
    const b = await bench();
    let view = await b.ask(FULL);
    const { runId } = view;
    expect(view.pending).toMatchObject({ kind: "approval", actions: ["approve", "reject", "keep_draft"], effect: { kind: "invoice_transmission", payload: {
      emittente: "Studio Toro Demo", destinatario: "Rudy Esempio", codiceFiscale: "••••01R", totaleCents: 56000, righe: [{ voce: "Manutenzione sito gennaio", importo: "560,00 €" }],
    } } });
    // Reviews ran on the clean path. Navigation used no model.
    expect(b.charges).toEqual(["repair:review", "repair:review"]);
    expect(b.reviews.map(({ checkpoint }) => checkpoint)).toEqual(["understood", "preview"]);
    // The reviewer compares amounts and meaning. It cannot tell who the customer is.
    const customer = expect.stringMatching(/^customer_[0-9a-f]{12}$/);
    expect(b.reviews).toEqual([
      { checkpoint: "understood", rules: "demo-1", confirmed: { customer, description: "Manutenzione sito gennaio", amountCents: 56000, amountBasis: "total" },
        proposed: { customer, description: "Manutenzione sito gennaio", lines: [{ label: "Manutenzione sito gennaio", cents: 56000 }], totalCents: 56000 } },
      { checkpoint: "preview", rules: "demo-1", confirmed: { customer, description: "Manutenzione sito gennaio", amountCents: 56000, amountBasis: "total" },
        proposed: { customer, description: "Manutenzione sito gennaio", totalCents: 56000 } },
    ]);
    expect(new Set(b.reviews.flatMap(({ confirmed, proposed }) => [confirmed.customer, proposed.customer])).size).toBe(1);
    expect(b.sites.sent).toEqual([]);
    view = await b.approve(runId);
    expect(view).toMatchObject({ status: "succeeded", result: "invoice_accepted", outcome: { stato: "accettata", riferimento: "FT-10001" } });
    expect(b.sites.documents).toMatchObject([{ customer: "Rudy Esempio", cents: 56000 }]);
    expect(b.sites.sent).toHaveLength(1);
    // The same evidence was not reviewed again
    expect(b.charges).toHaveLength(2);
  });

  test("a description with names and numbers reaches the owner whole and the reviewer without them", async () => {
    const b = await bench();
    const view = await b.ask('Prepara una fattura da 560 € per Rudy "Lavori per Rudy Esempio, ordine AB-9001, tel 333 1234567", totale finale');
    expect(view.pending!.effect!.payload.righe).toEqual([{ voce: "Lavori per Rudy Esempio, ordine AB-9001, tel 333 1234567", importo: "560,00 €" }]);
    expect(b.reviews).toHaveLength(2);
    expect(JSON.stringify(b.reviews)).not.toMatch(/Rudy|Esempio|9001|1234567|Studio|DEMO0000|run_/);
    expect(b.reviews[1].proposed.description).toBe("Lavori per …, ordine …, tel …");
  });

  test("asks only for the gaps, and keeping the draft sends nothing", async () => {
    const b = await bench();
    let view = await b.ask("Prepare a €560 invoice for Rudy.");
    expect(view.pending).toMatchObject({
      kind: "details", fields: [{ name: "description" }, { name: "amountBasis" }],
      question: "Quale descrizione uso nella fattura? 560,00 € è il totale finale o il compenso prima di eventuali altre voci?",
    });
    view = await b.reply(view.runId, "answer", { text: "Manutenzione sito, è il totale finale" });
    expect(view.pending!.effect!.payload.righe).toEqual([{ voce: "Manutenzione sito", importo: "560,00 €" }]);
    view = await b.reply(view.runId, "keep_draft");
    expect(view).toMatchObject({ status: "succeeded", result: "draft_kept", effects: [{ state: "rejected" }], outcome: { stato: "bozza" } });
    expect(b.sites.sent).toEqual([]);
  });

  test("asks who Rudy is before typing anything, and a correction renews review and approval", async () => {
    const b = await bench({}, { billing: customers(["1R", "Rudy Esempio"], ["2S", "Rudy Prova Srl"]) });
    let view = await b.ask(FULL);
    const { runId } = view;
    expect(view.pending).toMatchObject({ kind: "choice", options: [{ label: "Rudy Esempio · ••••01R" }, { label: "Rudy Prova Srl · ••••02S" }] });
    expect(b.sites.hits).toEqual([]);
    view = await b.reply(runId, "choose", { option: "1R" });
    const first = view.pending!.effect!;
    view = await b.reply(runId, "answer", { values: { contact: "Rudy" } });
    expect(view.pending!.kind).toBe("choice");
    view = await b.reply(runId, "choose", { option: "2S" });
    expect(view.pending!.effect!.payload).toMatchObject({ destinatario: "Rudy Prova Srl", righe: first.payload.righe });
    expect(view.effects.map(({ state }) => state)).toEqual(["superseded", "proposed"]);
    expect(b.charges).toHaveLength(4);
    expect(() => b.tasks.respond(runId, view.revision, "approve", { effectId: first.id, hash: first.hash })).toThrow(/non corrisponde/);
  });

  test("a different total on the portal blocks the transmission even if the review says continue", async () => {
    const b = await bench({ surcharge: 500 }, { reviewer: { review: async () => ({ outcome: "continue" }) } });
    const view = await b.ask(FULL);
    expect(view).toMatchObject({ status: "review", result: "preview_total_mismatch", effects: [] });
    expect(view.summary).toContain("L'anteprima mostra 565,00 €. Il totale confermato è 560,00 €. Ho fermato la trasmissione.");
    expect(b.sites.sent).toEqual([]);
  });

  test("repairs only the renamed control", async () => {
    const b = await bench({ renamed: true });
    const view = await b.ask(FULL);
    expect(view.pending!.kind).toBe("approval");
    expect(b.charges).toEqual(["repair:review", "repair:model", "repair:tool", "repair:review"]);
    expect(b.events).toContain("agent repair_step verified");
    expect((await b.approve(view.runId)).status).toBe("succeeded");
    expect(b.charges).toHaveLength(4);
  });
});

describeTasks("invoice interventions", () => {
  test("a new fiscal choice belongs to the owner", async () => {
    const b = await bench({ newField: true });
    let view = await b.ask(FULL);
    expect(view.pending).toMatchObject({ kind: "details", fields: [{ name: "form.regime_fiscale", type: "choice", options: [{ id: "Regime A" }, { id: "Regime B" }] }] });
    view = await b.reply(view.runId, "answer", { values: { "form.regime_fiscale": "Regime B" } });
    expect(view.pending!.kind).toBe("approval");
    expect(view.pending!.effect!.payload.scelte).toEqual({ "Regime fiscale": "Regime B" });
    view = await b.approve(view.runId);
    expect(view.status).toBe("succeeded");
    expect(b.sites.sent[0].body).toContain("regime=Regime+B");
  });

  test("an autosaving portal needs its own permission first", async () => {
    const b = await bench({ autosave: true });
    let view = await b.ask(FULL);
    expect(view.pending).toMatchObject({ effect: { kind: "remote_draft" }, actions: ["approve", "reject", "keep_draft"] });
    expect(b.sites.sent).toEqual([]);
    view = await b.approve(view.runId);
    expect(view.pending!.effect!.kind).toBe("invoice_transmission");
    expect(b.posts("/transmit")).toEqual([]);
    const saved = b.posts("/autosave").length;
    expect(saved).toBeGreaterThan(0);
    view = await b.approve(view.runId);
    expect(view.status).toBe("succeeded");
    expect(b.posts("/autosave")).toHaveLength(saved);
    expect(b.posts("/transmit")).toHaveLength(1);
  });

  test("a missing or failing reviewer never counts as a yes", async () => {
    for (const reviewer of [null, { review: async () => { throw new Error("offline"); } }]) {
      const b = await bench({}, { reviewer });
      let view = await b.ask(FULL);
      const { runId } = view;
      expect(view).toMatchObject({ result: "needs_review", pending: { kind: "manual_review", checkpoint: "understood", actions: ["accept_review", "reject"] } });
      // The owner still compares the real values
      expect(view.pending!.options![0].details).toMatchObject({ richiesti: { destinatario: "Rudy Esempio" }, trovati: { totale: "560,00 €" } });
      view = await b.reply(runId, "accept_review", { checkpoint: "understood" });
      expect(view.pending).toMatchObject({ kind: "manual_review", checkpoint: "preview" });
      view = await b.reply(runId, "accept_review", { checkpoint: "preview" });
      expect(view.pending!.kind).toBe("approval");
      expect(view.reviews.map(({ source }) => source)).toEqual(["owner", "owner"]);
    }
  });

  test("a lost answer after the transmission leads to the original document", async () => {
    const b = await bench({ lostAck: true });
    let view = await b.ask(FULL);
    const { runId } = view;
    view = await b.approve(runId);
    expect(view).toMatchObject({ status: "succeeded", outcome: { riferimento: "FT-10001" } });
    // The same words again: the document exists, so another one needs an explicit yes, and an old approval is useless
    view = await b.ask(FULL, "req-2");
    expect(view.pending).toMatchObject({ kind: "choice", question: expect.stringContaining("FT-10001") });
    expect(b.sites.sent).toHaveLength(1);
  });

  test("a restart in the middle of a review repeats the review and nothing else", async () => {
    const b = await bench();
    const { runId } = b.tasks.intake(FULL, "req-1");
    b.charge = async () => { throw new Error("killed"); };
    const claim = b.claim()!;
    await expect(b.tasks.execute(b.context(claim))).rejects.toThrow("killed");
    // No outcome was stored: the lease runs out as after a crash
    b.clock += 7 * 60_000;
    b.charge = async (_run, mode, kind, work) => { b.charges.push(`${mode}:${kind}`); return work(); };
    await b.restart();
    b.store.recover();
    const view = await b.work(runId);
    expect(view).toMatchObject({ runId, pending: { kind: "approval" } });
    expect(b.charges).toEqual(["repair:review", "repair:review"]);
    expect(b.sites.sent).toEqual([]);
  });

  test("two copies of a request can lead to one transmission only", async () => {
    const b = await bench();
    const first = await b.ask(FULL);
    const second = await b.ask(FULL, "req-2");
    await b.approve(first.runId);
    const view = await b.approve(second.runId);
    expect(view.pending!.kind).toBe("choice");
    expect(b.sites.documents).toHaveLength(1);
  });
});
