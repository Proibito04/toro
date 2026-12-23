import { expect, test } from "vitest";
import { SupervisionStop } from "../src/automations/supervision/errors.js";
import { PAUSED_RESULT } from "../src/automations/supervision/schema.js";
import { DEMO_PROVIDERS, providerDirectory } from "../src/automations/tasks/fixtures.js";
import { bench, describeTasks } from "./automation-tasks-harness.js";

const SUPPORT = "Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte";
const INVOICE = 'Prepara una fattura da 560 € per Rudy "Manutenzione sito gennaio", totale finale';

describeTasks("exact task decisions", () => {
  test("a rejected approval cannot be used later, and a duplicate chat receipt stays rejected", async () => {
    const b = await bench();
    const { runId, revision, pending } = await b.ask(SUPPORT);
    const { id: effectId, hash } = pending!.effect!;
    expect(() => b.tasks.respond(runId, revision, "approve", { effectId, hash: "0".repeat(64) })).toThrow(/non corrisponde/);
    expect(await b.reply(runId, "reject")).toMatchObject({ status: "rejected", effects: [{ state: "rejected" }] });
    expect(() => b.tasks.respond(runId, revision, "approve", { effectId, hash })).toThrow();
    expect(b.tasks.intake(SUPPORT, "req-1")).toMatchObject({ runId, duplicate: true, status: "rejected" });
    expect(b.sites.sent).toEqual([]);
  });

  test("a provider account with the same masked suffix cannot use an approval", async () => {
    const provider = { ...DEMO_PROVIDERS[1] };
    const b = await bench({}, { providers: providerDirectory([provider]) });
    const { runId, pending } = await b.ask(SUPPORT);
    expect(pending!.effect!.account).toBe("••••001");
    provider.account = b.sites.behaviour.account = "OTHER-001";
    expect(await b.approve(runId)).toMatchObject({
      status: "review", result: "account_mismatch", effects: [{ state: "superseded" }],
    });
    expect(b.sites.sent).toEqual([]);
  });

  test("a changed form action renews the decision before it can send anything", async () => {
    const b = await bench();
    const { runId, pending } = await b.ask(SUPPORT);
    const open = b.fixtures.dependencies.browser!;
    b.fixtures.dependencies.browser = async (provider, signal) => {
      const browser = await open(provider, signal);
      const destination = browser.destination.bind(browser);
      browser.destination = async (ref) => {
        const target = await destination(ref);
        return target && { ...target, path: "/changed" };
      };
      return browser;
    };
    await b.restart();
    const changed = await b.approve(runId);
    expect(changed.pending!.effect!.hash).not.toBe(pending!.effect!.hash);
    expect(changed.effects.map(({ state }) => state)).toEqual(["superseded", "proposed"]);
    expect(b.sites.sent).toEqual([]);
  });

  test("a supervisor pause and restart during reconciliation recover the first case without resubmitting", async () => {
    const b = await bench({ lostAck: true });
    const { runId } = await b.ask(SUPPORT);
    b.boundary = async () => {
      if (b.store.run(runId).step === "submit_support_request") throw new SupervisionStop(PAUSED_RESULT);
    };
    expect(await b.approve(runId)).toMatchObject({
      status: "review", result: PAUSED_RESULT, effects: [{ state: "claimed" }],
    });
    expect(b.posts("/cases")).toHaveLength(1);
    await b.restart();
    b.boundary = async () => {};
    b.store.retry(runId);
    expect(await b.work(runId)).toMatchObject({
      status: "succeeded", result: "case_verified", effects: [{ state: "verified", reference: "RQ-10001" }],
    });
    expect(b.posts("/cases")).toHaveLength(1);
  });

  test("an unreachable account after a lost response leaves the claim uncertain", async () => {
    const b = await bench({ lostAck: true });
    const { runId } = await b.ask(SUPPORT);
    b.boundary = async () => { if (b.sites.cases.length) b.sites.behaviour.account = "OTHER-001"; };
    expect(await b.approve(runId)).toMatchObject({
      status: "uncertain", result: "outcome_unverified", effects: [{ state: "uncertain" }],
    });
    expect(() => b.store.retry(runId)).toThrow();
    expect(b.posts("/cases")).toHaveLength(1);
  });

  test("a different service for the same recipient and total is not an invoice receipt", async () => {
    const b = await bench({ forgets: true });
    const { runId } = await b.ask(INVOICE);
    b.boundary = async () => {
      if (b.sites.sent.length && !b.sites.documents.length) b.sites.documents.push({
        reference: "FT-20001", customer: "Rudy Esempio", description: "Altra prestazione", cents: 56000, status: "Accettata",
      });
    };
    expect(await b.approve(runId)).toMatchObject({
      status: "uncertain", result: "outcome_unverified", effects: [{ state: "uncertain", reference: null }],
    });
    expect(b.posts("/transmit")).toHaveLength(1);
  });

  test("a rejected invoice has a verified transmission and no automatic second submission", async () => {
    const b = await bench();
    const { runId } = await b.ask(INVOICE);
    b.boundary = async () => { if (b.sites.documents.length) b.sites.documents[0].status = "Rifiutata"; };
    expect(await b.approve(runId)).toMatchObject({
      status: "review", result: "invoice_rejected", effects: [{ state: "verified", reference: "FT-10001" }],
      outcome: { stato: "rifiutata", riferimento: "FT-10001" },
    });
    b.store.retry(runId);
    expect(await b.work(runId)).toMatchObject({ status: "review", result: "invoice_rejected" });
    expect(b.posts("/transmit")).toHaveLength(1);
  });
});
