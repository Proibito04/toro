import { createServer, connect, type AddressInfo } from "node:net";
import { describe, expect, test, vi } from "vitest";
import { parseIntent } from "../src/automations/tasks/intent.js";
import { calculate } from "../src/automations/tasks/invoice.js";
import { isConsequential, isPublicAddress, pin, publicOrigin, safeLabel, withoutIdentifiers } from "../src/automations/tasks/policy.js";
import { startRelay } from "../src/automations/tasks/relay.js";
import { finalControl } from "../src/automations/tasks/run.js";
import { amounts, dates } from "../src/automations/tasks/text.js";
import { rowsWithReference } from "../src/automations/tasks/travel.js";
import type { Page } from "../src/automations/tasks/types.js";

describe("task policy", () => {
  test("accepts only public https origins and pins their address", async () => {
    for (const bad of ["http://a.it", "https://a.it:8443", "https://u:p@a.it", "https://a.it/x", "https://10.0.0.1", "https://localhost", "https://router.lan", "https://a"]) {
      expect(() => publicOrigin(bad), bad).toThrow();
    }
    for (const address of ["127.0.0.1", "10.1.2.3", "100.64.0.1", "169.254.169.254", "192.168.1.1", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "2002:0a00:0001::"]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    expect(await pin("https://portal.it", new Map(), async () => [{ address: "93.184.216.34" }])).toEqual({ host: "portal.it:443", address: "93.184.216.34", port: 443 });
    // One private answer among public ones is a rebinding attempt
    await expect(pin("https://portal.it", new Map(), async () => [{ address: "93.184.216.34" }, { address: "192.168.1.1" }])).rejects.toThrow("navigation_blocked");
    await expect(pin("https://portal.it", new Map([["https://portal.it", "192.168.1.1:80"]]))).rejects.toThrow("navigation_blocked");
  });

  test("a relay forwards to one address, and fresh() leaves no old connection", async () => {
    const accepted: number[] = [];
    const server = createServer((socket) => { accepted.push(1); socket.on("error", () => {}); socket.pipe(socket); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const relay = await startRelay("127.0.0.1", (server.address() as AddressInfo).port);
    const open = async () => {
      const socket = connect(relay.port, "127.0.0.1");
      const closed = vi.fn();
      socket.on("close", closed).on("error", () => {});
      const echo = new Promise<string>((resolve) => socket.once("data", (data) => resolve(String(data))));
      socket.write("ping");
      expect(await echo).toBe("ping");
      return closed;
    };
    const first = await open();
    await relay.fresh();
    await vi.waitFor(() => expect(first).toHaveBeenCalled());
    const second = await open();
    expect(accepted).toHaveLength(2);
    await relay.close();
    await vi.waitFor(() => expect(second).toHaveBeenCalled());
    await new Promise((resolve) => server.close(resolve));
  });

  test("recognises controls that may change something, and hides numbers and secrets from models", () => {
    for (const label of ["Paga ora", "Conferma", "Invia richiesta", "Salva bozza", "Buy now", "Submit request", "Annulla ordine", "Accetta"]) expect(isConsequential(label), label).toBe(true);
    for (const label of ["Cerca", "Le mie richieste", "Dettagli", "Find rides", "Aiuto"]) expect(isConsequential(label), label).toBe(false);
    expect(safeLabel("Ordine 12345 di anna@example.test")).toBe("Ordine … di …");
    expect(safeLabel("Password")).toBe("");
  });

  test("a single consequential button must still match the approved effect", () => {
    const buttons = (...labels: string[]) => labels.map((name) => ({ ref: name, role: "button" as const, name, required: false }));
    expect(finalControl(buttons("Prenota"), "booking")).toBe("Prenota");
    expect(finalControl(buttons("Submit request"), "support_request")).toBe("Submit request");
    expect(finalControl(buttons("Trasmetti fattura"), "invoice_transmission")).toBe("Trasmetti fattura");
    for (const name of ["Paga ora", "Pay now", "Buy", "Prenota e paga", "Salva bozza", "Annulla", "Invia richiesta"]) {
      expect(finalControl(buttons(name), "booking"), name).toBeNull();
    }
    expect(finalControl(buttons("Paga ora"), "payment")).toBeNull();
    expect(finalControl(buttons("Invia richiesta", "Annulla"), "support_request")).toBeNull();
  });

  test("a reviewer's text keeps meaning, dates and prices, not identities", () => {
    expect(withoutIdentifiers("Consulenza gennaio 2027 per Maria Di Rosa del 15/01/2027 e 2027-01-31, 560,00 €", ["Maria Di Rosa"]))
      .toBe("Consulenza gennaio 2027 per … del 15/01/2027 e 2027-01-31, 560,00 €");
    const identifiers = ["RSSMRA80A01H501U", "IT01234567890", "+39 333 1234567", "a@b.it", "https://b.it/x", "FX-4587"];
    for (const id of identifiers) expect(withoutIdentifiers(id, []), id).toBe("…");
    expect(withoutIdentifiers("CF " + identifiers.join(", "), [])).toBe("CF …, …, …, …, …, …");
    expect(withoutIdentifiers("Bo Li: sito", ["Bo Li"])).toBe("…: sito");
  });

  test("a row counts only with one clear reference of its own", () => {
    const page = (...lines: string[]) => ({ rows: [{ lines, text: lines.join(" · "), controls: [] }] }) as unknown as Page;
    const found = (quoted: string[], ...lines: string[]) => rowsWithReference(page(...lines), quoted).map(({ reference }) => reference);
    expect(found([], "RQ-10001", "Fattura FX-4587 doppia")).toEqual(["RQ-10001"]);
    expect(found(["FX-4587"], "Pratica RQ-10001: fattura FX-4587")).toEqual(["RQ-10001"]);
    expect(found([], "Pratica RQ-10001: fattura FX-4587")).toEqual([]);
    expect(found([], "RQ-10001", "FX-4587")).toEqual([]);
    expect(found([], "TK-2026-0042", "Fattura doppia")).toEqual(["TK-2026-0042"]);
    expect(rowsWithReference({ rows: ["TK-2026-0042", "TK-2026-0043"].map((id) => ({ lines: [id], text: id, controls: [] })) } as unknown as Page).map(({ reference }) => reference))
      .toEqual(["TK-2026-0042", "TK-2026-0043"]);
    // Part of a longer code would point at something else
    for (const longer of ["TK-2026-0042-B", "XTK/RQ-10001", "RQ-10001/2", "aRQ-10001"]) expect(found([], longer), longer).toEqual([]);
    // Without a number of its own, the quoted document is not the request
    expect(found(["FX-4587"], "FX-4587", "Aperta")).toEqual([]);
  });
});

describe("task text and amounts", () => {
  test("reads the three example requests, in both languages", () => {
    expect(parseIntent("Buy me a FlixBus ticket to Amsterdam for the dates of the hostel reservation in my email.")).toMatchObject({ kind: "travel" });
    expect(parseIntent("Open a support ticket on the provider's portal about the duplicate invoice. Show me the text before sending it.")).toMatchObject({ kind: "support" });
    expect(parseIntent("Prepare a €560 invoice for Rudy.")).toMatchObject({ kind: "invoice" });
  });

  test("leaves ordinary messages to the ordinary assistant", () => {
    for (const text of [
      "Che tempo fa domani?", "Scrivi a Marco che la fattura è pronta", "Manda a Luca gli orari del treno", "Manda la fattura a Rudy",
      "Ricordami di comprare un biglietto del treno per Roma", "Remind me to buy a train ticket to Rome", "Trova la mail con il biglietto del treno",
      "Crea un promemoria per la fattura di Rudy", "Prepara un messaggio per Rudy sulla fattura", "Send Luca the train times", "Tell Anna the invoice is ready",
      "Apri il ticket 45", "Scrivi a Luce Demo che il reclamo è chiuso", "Compra due biglietti per il concerto di sabato", "Rispondi ad Anna: compra un biglietto del treno",
      "Buy a ticket to the concert", "Compra un biglietto per il museo",
      "Fammi vedere la fattura di gennaio", "Prenota un tavolo per due", `Prepara ${"1".repeat(1500)}`,
    ]) expect(parseIntent(text), text).toBeNull();
    for (const [text, kind] of [
      ["Comprami un biglietto FlixBus per Amsterdam per le date dell'ostello nella mia email", "travel"], ["Ciao, puoi prenotarmi un treno per Roma?", "travel"],
      ["Vorrei un biglietto del bus per Milano", "travel"], ["Please book two train tickets to Rome", "travel"],
      ["Comprami un biglietto per Roma", "travel"], ["Book two tickets to Rome", "travel"],
      ["Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte", "support"], ["Invia una richiesta di assistenza per la bolletta", "support"],
      ["Submit a complaint about the bill", "support"], ["Prepara la fattura per Rudy", "invoice"], ["Crea una nuova fattura da 1.200,50 € per Rudy", "invoice"],
      ["Potresti prepararmi una bozza di fattura per Rudy?", "invoice"],
    ]) expect(parseIntent(text)?.kind, text).toBe(kind);
  });

  test("reads amounts and dates without guessing", () => {
    expect([amounts("1.234,56 €"), amounts("EUR 44.98"), amounts("€ 560")]).toEqual([[123456], [4498], [56000]]);
    expect(dates("19 febbraio 2027")).toEqual(["2027-02-19"]);
    expect(dates("31 febbraio 2027")).toEqual([]);
    // No year, no date
    expect(dates("19 febbraio")).toEqual([]);
  });

  test("a final total is reached exactly in cents, or not at all", () => {
    const settings = { version: "v1", issuer: "Demo", reviewed: true, charges: [{ label: "Contributo", bps: 400 }, { label: "Marca", cents: 200 }] };
    expect(calculate(56000, "fee", "x", settings)).toMatchObject({ feeCents: 56000, totalCents: 58440 });
    for (let total = 50_000; total < 50_200; total++) {
      const draft = calculate(total, "total", "x", settings);
      if (draft) expect(draft.lines.reduce((sum, { cents }) => sum + cents, 0)).toBe(total);
    }
    // 4% of any whole fee never gives this total
    expect(calculate(213, "total", "x", { ...settings, charges: [{ label: "Doppio", bps: 10_000 }] })).toBeNull();
    for (const bad of [0, -1, 1.5, NaN]) expect(calculate(bad, "fee", "x", settings)).toBeNull();
    for (const invalid of [{}, { cents: 1, bps: 400 }, { bps: -5 }, { cents: 2.5 }]) {
      expect(calculate(56000, "fee", "x", { ...settings, charges: [{ label: "Voce", ...invalid }] })).toBeNull();
    }
  });
});
