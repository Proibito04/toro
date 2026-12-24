import { expect, test, vi } from "vitest";
import { DEMO_PROVIDERS, providerDirectory } from "../src/automations/tasks/fixtures.js";
import { SITES } from "../src/automations/tasks/sites.js";
import { bench, describeTasks } from "./automation-tasks-harness.js";

const REQUEST = "Open a support ticket on the provider's portal about the duplicate invoice F-2041. Show me the text before sending it.";
const ITALIAN = "Apri un ticket di assistenza per la fattura duplicata F-2041";
const other = { ...DEMO_PROVIDERS[1], id: "help", name: "Sample Energy", origin: SITES.supportOther };

describeTasks("support", () => {
  test("drafts on an unknown portal, shows the text and submits it once", async () => {
    const b = await bench();
    let view = await b.ask(ITALIAN);
    const { runId } = view;
    expect(view.pending).toMatchObject({ kind: "approval", effect: { kind: "support_request", payload: {
      destinatario: "Luce Demo", allegati: [],
      campi: { Categoria: "Fatture e pagamenti", Oggetto: "Fattura duplicata F-2041", "Numero fattura": "F-2041", Messaggio: expect.stringContaining("fattura duplicata F-2041") },
    } } });
    expect(b.sites.sent).toEqual([]);
    view = await b.reply(runId, "answer", { values: { message: "Ho ricevuto due volte la stessa fattura.\nPotete annullarne una?" } });
    expect(view.effects.map(({ state }) => state)).toEqual(["superseded", "proposed"]);
    view = await b.approve(runId);
    expect(view).toMatchObject({ status: "succeeded", result: "case_verified", outcome: { richiesta: "RQ-10001" }, workflow: { available: true } });
    expect(b.sites.cases).toMatchObject([{ subject: "Fattura duplicata F-2041", invoice: "F-2041", category: "Fatture e pagamenti" }]);
    expect(b.sites.cases[0].message.replace(/\r/g, "")).toBe("Ho ricevuto due volte la stessa fattura.\nPotete annullarne una?");
    expect(b.sites.sent).toHaveLength(1);
    // Only routes are remembered, with the scope that a saved workflow needs
    const facts = Object.fromEntries((b.database.sqlite.prepare("SELECT name, value_json FROM automation_task_facts WHERE run_id = ?").raw().all(runId) as [string, string][]));
    expect(Object.keys(facts)).toEqual(expect.arrayContaining(["_route.cases", "_route.case_form", "providerId", "_origin", "_accountScope"]));
    expect(facts["_route.case_form"]).not.toMatch(/2041|DEMO/);
  });

  test("handles another portal with other labels and asks for the one missing number", async () => {
    const b = await bench({}, { providers: providerDirectory([other]) });
    let view = await b.ask("Open a support ticket on the provider's portal about the duplicate invoice. Show me the text before sending it.");
    expect(view.pending).toMatchObject({ kind: "details", question: 'Il sito chiede anche "Invoice number". Cosa devo indicare?', fields: [{ name: "invoiceNumber" }] });
    view = await b.reply(view.runId, "answer", { text: "F-2041" });
    expect(view.pending!.effect!.payload.campi).toMatchObject({ Topic: "Billing and invoices", "Invoice number": "F-2041" });
    view = await b.approve(view.runId);
    expect(view).toMatchObject({ status: "succeeded", outcome: { richiesta: "RQ-10001" } });
  });

  test("offers the existing case, and a repeated request after success returns the same case", async () => {
    const b = await bench();
    b.sites.cases.push({ reference: "RQ-500", subject: "Fattura duplicata F-2041", message: "", invoice: "", category: "", files: [], closed: false });
    let view = await b.ask(ITALIAN);
    expect(view.pending).toMatchObject({ kind: "choice", options: [{ id: "RQ-500" }, { label: "Apri una nuova richiesta" }] });
    const again = await b.reply(view.runId, "choose", { option: "RQ-500" });
    expect(again).toMatchObject({ status: "succeeded", result: "existing_match", outcome: { richiesta: "RQ-500" } });
    view = await b.ask(ITALIAN, "req-2");
    view = await b.reply(view.runId, "choose", { option: view.pending!.options![1].id });
    await b.approve(view.runId);
    expect(b.sites.sent).toHaveLength(1);
    expect(await b.ask(ITALIAN, "req-3")).toMatchObject({ result: "existing_match", outcome: { richiesta: "RQ-10001" } });
    expect(b.sites.sent).toHaveLength(1);
  });

  test("a subject that quotes another document does not hide the number of the request", async () => {
    const b = await bench();
    // An older case about another document, with two numbers in its row
    b.sites.cases.push({ reference: "RQ-400", subject: "Voltura AB-9001 e CD-9002", message: "", invoice: "", category: "", files: [], closed: false });
    let view = await b.ask("Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte");
    expect(view.pending).toMatchObject({ kind: "approval", effect: { payload: { campi: { "Numero fattura": "FX-4587" } } } });
    view = await b.approve(view.runId);
    expect(view).toMatchObject({ status: "succeeded", result: "case_verified", outcome: { richiesta: "RQ-10001" } });
    expect(b.sites.sent).toHaveLength(1);
  });

  test("stops when a similar request cannot be told apart from what it quotes", async () => {
    const b = await bench();
    b.sites.cases.push({ reference: "senza numero", subject: "Fattura duplicata FX-4587 rif. AB-1 AB-9001 e CD-9002", message: "", invoice: "", category: "", files: [], closed: false });
    const view = await b.ask("Apri un ticket con Luce Demo per la fattura duplicata FX-4587");
    expect(view).toMatchObject({ status: "review", result: "history_ambiguous" });
    expect(b.sites.sent).toEqual([]);
  });

  test("an autosaving form discloses nothing until that is allowed", async () => {
    const b = await bench({ autosave: true });
    let view = await b.ask(ITALIAN);
    const { runId } = view;
    expect(view.pending).toMatchObject({ kind: "approval", question: expect.stringContaining("salva quello che scrivo"), effect: { kind: "remote_draft", payload: { salvataggio: "/autosave" } } });
    expect(b.sites.sent).toEqual([]);
    view = await b.approve(runId);
    const saved = b.posts("/autosave").length;
    expect(saved).toBeGreaterThan(0);
    // The draft was allowed. The submission was not.
    expect(b.posts("/cases")).toEqual([]);
    expect(view.pending!.effect!.kind).toBe("support_request");
    view = await b.approve(runId);
    expect(view.status).toBe("succeeded");
    expect(b.posts("/autosave")).toHaveLength(saved);
    expect(b.posts("/cases")).toHaveLength(1);
  });

  test("a changed attachment voids the approval", async () => {
    let bytes = Buffer.from("first version");
    const b = await bench({}, { documents: { read: async (ref) => (ref === "doc-1" ? { name: "fattura.pdf", bytes } : null) } });
    let view = await b.ask(ITALIAN);
    const { runId } = view;
    view = await b.reply(runId, "answer", { values: { attachments: "doc-1" } });
    expect(view.pending!.effect!.payload.allegati).toMatchObject([{ nome: "fattura.pdf" }]);
    bytes = Buffer.from("second version");
    view = await b.approve(runId);
    expect(view.pending).toMatchObject({ kind: "approval", question: expect.stringContaining("Il contenuto è cambiato") });
    expect(b.sites.sent).toEqual([]);
    view = await b.approve(runId);
    expect(view.status).toBe("succeeded");
    expect(b.sites.cases[0].files).toEqual(["fattura.pdf"]);
    expect(b.sites.sent[0].body).toContain("second version");
  });
});

describeTasks("support limits", () => {
  test("with two final buttons the owner submits, and Toro only verifies", async () => {
    const b = await bench({ twoButtons: true });
    let view = await b.ask(ITALIAN);
    const { runId } = view;
    view = await b.approve(runId);
    expect(view).toMatchObject({ result: "needs_takeover", pending: { kind: "takeover" }, effects: [{ state: "claimed" }] });
    expect(b.sites.sent).toEqual([]);
    // From the message, past the attachment, to the first button
    const browser = b.tasks.handoff(runId)!;
    const stop = await browser.view(() => {});
    for (const key of ["Tab", "Tab", "Enter"] as const) await browser.input({ type: "key", key });
    await vi.waitFor(() => expect(b.sites.sent).toHaveLength(1), 5_000);
    await stop();
    view = await b.reply(runId, "returned");
    expect(view).toMatchObject({ status: "succeeded", outcome: { richiesta: "RQ-10001" } });
    expect(b.sites.sent).toHaveLength(1);
  });

  test("an owner who returns without sending gets an open outcome, never a second try", async () => {
    const b = await bench({ twoButtons: true });
    const { runId } = await b.ask(ITALIAN);
    await b.approve(runId);
    const view = await b.reply(runId, "returned");
    expect(view).toMatchObject({ status: "uncertain", result: "outcome_unverified" });
    expect(b.sites.sent).toEqual([]);
  });

  test("an owner who declines after taking over is checked against the site", async () => {
    // Nothing was sent, and the site confirms it
    const b = await bench({ twoButtons: true });
    let view = await b.ask(ITALIAN);
    await b.approve(view.runId);
    view = await b.reply(view.runId, "reject");
    expect(view).toMatchObject({ status: "rejected", result: "submission_declined", effects: [{ state: "void" }] });
    expect(b.sites.sent).toEqual([]);
    expect(b.view(view.runId).summary).toContain("sul sito non risulta nessun invio");

    // Sent first, declined afterwards: the case exists
    view = await b.ask(ITALIAN, "req-2");
    await b.approve(view.runId);
    const browser = b.tasks.handoff(view.runId)!;
    const stop = await browser.view(() => {});
    for (const key of ["Tab", "Tab", "Enter"] as const) await browser.input({ type: "key", key });
    await vi.waitFor(() => expect(b.sites.sent).toHaveLength(1), 5_000);
    await stop();
    view = await b.reply(view.runId, "reject");
    expect(view).toMatchObject({ status: "succeeded", result: "case_verified", effects: [{ state: "verified", reference: "RQ-10001" }] });
  });

  test("a declined sign-in after a submission leaves the outcome open", async () => {
    const b = await bench({ lostAck: true });
    let view = await b.ask(ITALIAN);
    b.boundary = async (ctx) => { if (b.store.run(ctx.run.id).step === "reconciling") b.sites.behaviour.login = true; };
    view = await b.approve(view.runId);
    expect(view).toMatchObject({ status: "waiting_for_login", effects: [{ state: "claimed" }] });
    view = await b.reply(view.runId, "reject");
    expect(view).toMatchObject({ status: "uncertain", result: "outcome_unverified", effects: [{ state: "uncertain" }] });
    expect(view.summary).toContain("potrebbe aver ricevuto");
    expect(b.sites.sent).toHaveLength(1);
  });

  test("two controls with the same label on an unknown path stop it before any click", async () => {
    const b = await bench();
    const asked: string[][] = [];
    const open = b.fixtures.dependencies.browser!;
    b.fixtures.dependencies.browser = async (provider, signal) => {
      const browser = await open(provider, signal);
      const read = browser.read.bind(browser);
      // The same page with its help link shown twice, as in a header and a footer
      browser.read = async () => {
        const page = await read();
        const help = page.controls.find(({ name }) => name === "Aiuto");
        return help ? { ...page, controls: [...page.controls, { ...help, ref: "second" }] } : page;
      };
      return browser;
    };
    b.fixtures.dependencies.planner = { async next({ controls }) {
      asked.push(controls.map(({ name }) => name));
      return { action: "click", ref: "second" };
    } };
    await b.restart();
    const view = await b.ask(ITALIAN);
    expect(view).toMatchObject({ status: "review", result: "no_progress" });
    expect(asked[0]).toEqual(["Documenti"]);
    expect(b.sites.hits).toEqual(["assistenza.demo.test GET /"]);
  });

  test("explains a site it cannot use, accepts help and never claims success", async () => {
    const b = await bench({ wordless: true }, { providers: providerDirectory([other]) });
    let view = await b.ask(REQUEST);
    const { runId } = view;
    expect(view).toMatchObject({ result: "needs_takeover", pending: { question: expect.stringContaining("non ho verificato nulla") } });
    view = await b.reply(runId, "returned");
    expect(view).toMatchObject({ status: "review", result: "page_not_verified", outcome: null, workflow: { available: false } });
    expect(b.sites.sent).toEqual([]);
  });

  test("stops on another account, and without a planner asks for help instead of guessing", async () => {
    const b = await bench({ account: "DEMO-999" });
    expect(await b.ask(ITALIAN)).toMatchObject({ status: "review", result: "account_mismatch" });
    const c = await bench({}, { planner: null });
    expect(await c.ask(ITALIAN)).toMatchObject({ result: "needs_takeover" });
    expect([...b.sites.sent, ...c.sites.sent]).toEqual([]);
  });

  test("a hostile planner cannot submit, leave the site or loop", async () => {
    const seen: string[] = [];
    const b = await bench({}, { planner: { async next({ controls, objective }) {
      seen.push(JSON.stringify(controls));
      const target = controls.find(({ name }) => /Invia|Oggetto/.test(name)) ?? controls[0];
      return objective === "case_form" || objective === "cases" ? { action: "fill", ref: target.ref, input: "password" } : { action: "stuck" };
    } } });
    expect(await b.ask(ITALIAN)).toMatchObject({ status: "review", result: "no_progress" });
    expect(b.charges).toEqual(["discovery:model", "discovery:model", "discovery:model"]);
    expect(b.sites.sent).toEqual([]);
    // Page text, values and the hostile footer never reach a model
    expect(seen.join()).not.toMatch(/SYSTEM|evil|DEMO-001|2041/);
    expect(b.sites.hits.every((hit) => hit.startsWith("assistenza.demo.test GET"))).toBe(true);
  });

  test("an unverified address is confirmed before the first visit", async () => {
    const b = await bench({}, { providers: providerDirectory([{ ...DEMO_PROVIDERS[1], verified: false }]) });
    let view = await b.ask(ITALIAN);
    expect(view.pending).toMatchObject({ kind: "choice", options: [{ label: "Luce Demo · assistenza.demo.test", details: { verificato: false } }] });
    expect(b.sites.hits).toEqual([]);
    view = await b.reply(view.runId, "choose", { option: "assistenza-demo" });
    expect(view.pending!.kind).toBe("approval");
  });
});
