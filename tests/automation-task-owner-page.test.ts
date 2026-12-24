import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devices, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { EffectView } from "../src/automations/tasks/types.js";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { registerTaskOwner } from "../src/automations/task-owner/index.js";
import { MemoryService } from "../src/services/memory.service.js";
import { createLogger } from "../src/utils/logger.js";
import { API_KEY, PROXY, cleanUp, effect, fixture, later, serve } from "./automation-task-owner-fixture.js";
import { certificate, launch, missing, proxy, type Tls } from "./automation-task-owner-phone.js";

let root: string;
let browser: Browser;
let tls: Tls;
/** 540 × 960 like the real screen, red at the top and blue at the bottom. */
let picture: Buffer;

async function owner(device: "phone" | "desk" = "phone") {
  const f = fixture();
  const front = await proxy(tls);
  const app = createApiServer({
    config: loadConfig({ TORO_API_KEY: API_KEY, TORO_PRIVATE_URL: front.url }),
    logger: createLogger("silent"), memoryService: new MemoryService(f.database),
    codexService: { listProjects: () => [] }, emailService: { listAccounts: () => [] },
    approvalService: { listPendingActions: () => [] },
    toolRegistry: { listTools: () => [], listExternalTools: () => [] },
    browserChat: {}, supervision: {},
  } as unknown as ApiServerDeps);
  registerTaskOwner(app, f.database, f.tasks, API_KEY, front.url);
  later(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  front.to((app.server.address() as AddressInfo).port);
  const context: BrowserContext = await browser.newContext({
    ...(device === "phone" ? devices["Pixel 7"] : { viewport: { width: 1280, height: 800 } }), ignoreHTTPSErrors: true, locale: "it-IT",
  });
  later(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  // Only the list of proposals and the activity summary are synthetic. Session,
  // task reads, decisions, downloads, grants and the socket use the real API.
  await context.route("**/api/browser-owner", route => route.fulfill({ json: { proposals: [] } }));
  await context.route("**/attivita/api/events", route => route.fulfill({ status: 204 }));
  await context.route("**/attivita/api/runs", route => route.fulfill({ json: { active: [], history: [] } }));
  await context.route("**/attivita/api/runs/*", route => {
    const id = route.request().url().split("/").at(-1)!;
    const task = f.tasks.views.get(id)!;
    return route.fulfill({ json: {
      id, goal: task.goal, revision: task.revision, task: true, mode: "live", status: task.status,
      state: task.status, need: task.pending, control: {}, activity: {}, allowed: [], sessions: [], timeline: [],
    } });
  });
  const problems: string[] = [];
  const requested: string[] = [];
  page.on("pageerror", (error) => problems.push(String(error)));
  // A refused call is the page's own business, a blocked resource is not
  page.on("console", (message) => { if (message.type() === "error" && !message.text().includes("status of")) problems.push(message.text()); });
  page.on("request", (request) => requested.push(request.url()));
  const visit = async (runId = "") => {
    await page.goto(`${front.url}/#/tasks${runId && `/${runId}`}`);
    await page.getByLabel("Secret key").fill(API_KEY);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Browser tasks", exact: true }).waitFor();
  };
  return { ...f, app, context, page, problems, requested, visit, url: front.url };
}

/** Coming back to the page asks for news at once. The tests that need the page's own rhythm wait for it. */
const comeBack = (page: Page) => page.evaluate(() => {
  const { document, Event } = globalThis as unknown as { document: EventTarget; Event: typeof globalThis.Event };
  document.dispatchEvent(new Event("visibilitychange"));
});

/** The payload of the engine's support request: the site's own labels, with exactly what goes in each field. */
const ticket = (id: string, fields: Record<string, string> = {}, more: EffectView["payload"] = {}) => effect(id, {
  destinatario: "Fornitore demo", campi: { "Categoria (obbligatoria)": "Fatturazione", Oggetto: "Fattura doppia", ...fields },
  allegati: [{ nome: "fattura.pdf", sha256: "ab".repeat(32) }], ...more,
});

test("the paginated task list stays private, bounds page sizes and refuses query strings", async () => {
  const { call } = serve(fixture());
  try {
    const body = { page: 1, size: 8 };
    expect((await call("POST", "/page", body, PROXY)).statusCode).toBe(401);
    expect((await call("POST", "/page?search=private", body)).statusCode).toBe(400);
    for (const change of [{ page: 0 }, { size: 51 }, { search: true }, { status: "any" }, { extra: 1 }]) {
      expect((await call("POST", "/page", { ...body, ...change })).statusCode).toBe(400);
    }
    const empty = await call("POST", "/page", { page: 100, size: 5 });
    expect(empty.json()).toEqual({ page: 1, total: 0, items: [] });
    expect(empty.headers["cache-control"]).toBe("no-store");
    expect(empty.headers["access-control-allow-origin"]).toBeUndefined();
  } finally {
    await cleanUp();
  }
});

describe.skipIf(missing.length > 0)("the owner's page", { timeout: 45_000 }, () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "toro-owner-"));
    tls = certificate(root);
    browser = await launch(root);
    const sheet = await browser.newPage({ viewport: { width: 540, height: 960 } });
    await sheet.setContent("<body style='margin:0;background:linear-gradient(#f00 0 50%, #00f 50% 100%)'>");
    picture = await sheet.screenshot({ type: "jpeg", quality: 90 });
    await sheet.close();
  }, 60_000);
  afterEach(cleanUp);
  afterAll(async () => {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("one secret signs in, stays out of URLs and storage, and signs out across reloads", async () => {
    const { page, add, visit, context, problems, requested, url } = await owner("desk");
    const id = add({ goal: "Biglietto per Amsterdam" });
    await page.goto(url + "/#/tasks/" + id);
    await page.getByLabel("Secret key").fill("wrong");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByText("That secret key was not accepted.").waitFor();
    expect(await page.content()).not.toContain("Amsterdam");

    await visit(id);
    const heading = page.getByRole("heading", { name: "Biglietto per Amsterdam" });
    await heading.waitFor();
    expect(await page.evaluate(() => {
      const g = globalThis as unknown as Record<string, { length: number } & { cookie: string }>;
      return [g.localStorage.length, g.sessionStorage.length, g.document.cookie];
    })).toEqual([0, 0, ""]);
    expect(await context.cookies()).toMatchObject([{ httpOnly: true, secure: true, sameSite: "Strict" }]);
    expect(await page.content()).not.toContain(API_KEY);
    expect(requested.some(address => address.includes(API_KEY))).toBe(false);
    await page.reload();
    await heading.waitFor();
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByLabel("Secret key").waitFor();
    expect(await page.content()).not.toContain("Amsterdam");
    await page.reload();
    await page.getByLabel("Secret key").waitFor();
    expect(await context.cookies()).toEqual([]);
    expect(problems).toEqual([]);
  });

  test("paginates, filters, preserves local travel times and submits the selected option", async () => {
    const { page, add, wait, visit, tasks, problems, database, requested } = await owner();
    for (let i = 0; i < 58; i++) add({ goal: "Invoice " + i, status: "succeeded", kind: "invoice" });
    const id = add({ goal: "Biglietto per Amsterdam", kind: "travel" });
    wait(id, { kind: "choice", question: "Quale viaggio?", options: [
      { id: "a", label: "Partenza 08:10", details: { partenza: "2027-02-19 08:10", totaleCents: 4990, valuta: "EUR" } },
      { id: "b", label: "Partenza 23:55", details: { partenza: "2027-02-18 23:55", totaleCents: 123456, totale: "123,45 CHF", valuta: "CHF" } },
    ], actions: ["choose"] });
    // The paginated route filters stored rows before inspecting the requested tasks.
    const insert = database.sqlite.prepare(`INSERT INTO automation_tasks
      (run_id,request_id,kind,goal,pending_json,created_at,updated_at)
      VALUES(?,?,?,?,?,datetime('now'),datetime('now'))`);
    const update = database.sqlite.prepare("UPDATE automation_runs SET status=? WHERE id=?");
    for (const task of tasks.views.values()) {
      insert.run(task.runId, task.runId, task.kind, task.goal, JSON.stringify(task.pending));
      update.run(task.status, task.runId);
    }
    tasks.inspect.mockClear();
    await visit();
    await page.getByText("1–8 of 59").waitFor();
    expect(tasks.inspect).toHaveBeenCalledTimes(8);
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByText("9–16 of 59").waitFor();
    await page.getByRole("button", { name: "Last page" }).click();
    await page.getByText("57–59 of 59").waitFor();
    await page.getByRole("link", { name: "Invoice 0", exact: true }).waitFor();
    await page.getByRole("button", { name: "First page" }).click();
    await page.getByText("1–8 of 59").waitFor();
    await page.getByLabel("Search tasks").fill("invoice 0");
    await page.getByRole("link", { name: "Invoice 0", exact: true }).waitFor();
    expect(requested.some(url => /invoice/i.test(url))).toBe(false);
    await page.getByLabel("Filter by status").selectOption("waiting");
    await page.getByText("No matching tasks").waitFor();
    await page.getByLabel("Search tasks").clear();
    await page.getByRole("link", { name: /Amsterdam/ }).click();
    await page.getByRole("heading", { name: "Quale viaggio?" }).waitFor();
    expect(new URL(page.url()).hash).toBe("#/tasks/" + id);
    const shown = await page.locator("main").innerText();
    for (const part of ["2027-02-19 08:10", "2027-02-18 23:55", "49.90 EUR", "1234.56 CHF", "123,45 CHF"]) expect(shown).toContain(part);
    await page.getByRole("button", { name: "Choose Partenza 23:55" }).tap();
    await expect.poll(() => tasks.respond.mock.lastCall).toEqual([id, 2, "choose", { option: "b" }]);
    expect(problems).toEqual([]);
  });

  test("preserves drafts on status refresh, sends boolean false and only changed corrections", async () => {
    const { page, add, wait, visit, tasks } = await owner();
    const id = add({ kind: "travel", facts: [{ name: "outboundDate", label: "Andata", value: "2027-02-19", source: "mail", evidence: "mail-1" }] });
    wait(id, { kind: "details", actions: ["answer"], fields: [
      { name: "origin", label: "Partenza", type: "text" }, { name: "returnTrip", label: "Ritorno", type: "boolean" },
    ] });
    await visit(id);
    const origin = page.getByLabel("Departure city");
    await origin.fill("Mila");
    await page.getByLabel("Include a return journey").selectOption("false");
    await origin.focus();
    tasks.change(id, { summary: "Ho trovato la prenotazione." });
    await comeBack(page);
    await page.getByText("Ho trovato la prenotazione.").waitFor();
    await page.keyboard.type("no");
    expect(await origin.inputValue()).toBe("Milano");
    await page.getByRole("button", { name: "Send answers" }).click();
    await expect.poll(() => tasks.respond.mock.lastCall).toEqual([id, 3, "answer", { values: { origin: "Milano", returnTrip: false } }]);
    await page.getByText("Correct request details").click();
    expect(await page.getByLabel("Departure date").inputValue()).toBe("2027-02-19");
    const submit = page.getByRole("button", { name: "Submit corrections" });
    expect(await submit.isDisabled()).toBe(true);
    await page.getByLabel("Departure date").fill("2027-02-20");
    await submit.click();
    await expect.poll(() => tasks.respond.mock.lastCall).toEqual([id, 4, "answer", { values: { outboundDate: "2027-02-20" } }]);
  });

  test("a verified ticket downloads privately and sent requests offer no corrections", async () => {
    const { page, add, visit, tasks, problems } = await owner();
    const id = add({
      kind: "travel", status: "succeeded", effects: [effect("done", { totaleCents: 4990 }, { kind: "booking", state: "verified", reference: "BUS-0042" })],
      outcome: { tratte: [{ leg: "outbound", status: "verificato", reference: "BUS-0042", date: "2027-02-19", documento: "doc_1" }] },
    });
    tasks.documents.set(id + "/doc_1", { name: "biglietto.pdf", bytes: Buffer.from("%PDF-1.7 synthetic") });
    await visit(id);
    await page.getByRole("heading", { name: "Outcome" }).waitFor();
    expect(await page.getByText("Correct request details").count()).toBe(0);
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download" }).click()]);
    expect(file.suggestedFilename()).toMatch(/\.pdf$/);
    expect(readFileSync((await file.path())!, "utf8")).toBe("%PDF-1.7 synthetic");
    expect(problems).toEqual([]);
  });

  test("renders untrusted form data literally, dismisses stale confirmations and approves one current effect", async () => {
    const { page, add, wait, visit, tasks, problems } = await owner();
    const id = add();
    const hostile = "<img src=x onerror=alert(1)>\u202Eoicuded\u202C";
    const first = ticket("first", { Messaggio: "Chiedo lo storno.\n" + hostile, data_evento: "2027-02-19", vuoto: "" }, { codiceNuovo: { interno: ["valore"] } });
    wait(id, { kind: "approval", effect: first, actions: ["approve", "reject"] });
    await visit(id);
    const approve = page.getByRole("main").getByRole("button", { name: "Approve and send" });
    await approve.waitFor();
    const text = await page.locator("main").innerText();
    for (const part of ["https://bus.fixture.test", "••••042", "Fornitore demo", "Categoria (obbligatoria)", "Fatturazione", "fattura.pdf", "ab".repeat(32),
      "data_evento", "2027-02-19", "(empty)", "Codice Nuovo", "Interno", "valore",
      "Chiedo lo storno.\n<img src=x onerror=alert(1)>⟦U+202E⟧oicuded⟦U+202C⟧"]) expect(text).toContain(part);
    expect(await page.locator("main img").count()).toBe(0);
    await approve.tap();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).tap();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    expect(tasks.respond).not.toHaveBeenCalled();
    await approve.tap();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const second = ticket("second", { Messaggio: "Un altro testo" });
    const { revision } = wait(id, { kind: "approval", effect: second, actions: ["approve", "reject"] });
    await comeBack(page);
    await dialog.waitFor({ state: "hidden" });
    await page.getByText(/proposal changed/i).waitFor();
    expect(tasks.respond).not.toHaveBeenCalled();
    await approve.tap();
    await dialog.getByRole("button", { name: "Approve and send" }).tap();
    await expect.poll(() => tasks.respond.mock.calls).toEqual([[id, revision, "approve", { effectId: "second", hash: second.hash }]]);
    expect(problems).toEqual([]);
  });

  test("manual reviews compare values and an expired proposal cannot be approved", async () => {
    const { page, add, wait, visit, tasks } = await owner();
    const id = add({ kind: "invoice", goal: "Prepara una fattura di 560 € per Rudy" });
    wait(id, {
      kind: "manual_review", checkpoint: "preview", question: "Controlla i dati.",
      options: [{ id: "confronto", label: "Dati da confrontare", details: {
        richiesti: { destinatario: "Rudy Srl", importo: "560,00 €" }, trovati: { destinatario: "Rudy Srl", importo: "565,00 €" },
      } }], actions: ["accept_review", "reject"],
    });
    await visit(id);
    await page.getByText("Different values for importo").waitFor();
    expect(await page.locator("main").innerText()).toMatch(/560,00 €[\s\S]*565,00 €/);
    expect(await page.getByRole("button", { name: "Choose" }).count()).toBe(0);
    await page.getByRole("button", { name: "Confirm review" }).tap();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm review" }).tap();
    await expect.poll(() => tasks.respond.mock.lastCall).toEqual([id, 2, "accept_review", { checkpoint: "preview" }]);
    wait(id, { kind: "approval", effect: effect("late", {}, { expiresAt: new Date(Date.now() - 1_000).toISOString() }), actions: ["approve"] });
    await comeBack(page);
    await page.getByText(/Proposal expired/).waitFor();
    expect(await page.getByRole("button", { name: "Approve and send" }).isDisabled()).toBe(true);
  });

  test("offers reusable support steps only for a successful, verified request", async () => {
    const { page, add, visit, tasks } = await owner();
    const id = add({ status: "running", workflow: { available: true, steps: 4 } });
    await visit(id);
    await page.getByText("Richiesta ricevuta.").waitFor();
    const save = page.getByRole("link", { name: "Review reusable steps" });
    expect(await save.count()).toBe(0);
    tasks.change(id, { status: "succeeded", outcome: { reference: "TCK-0042" }, workflow: { available: false, steps: 0 } });
    await comeBack(page);
    await page.getByText("TCK-0042").waitFor();
    expect(await save.count()).toBe(0);
    tasks.change(id, { workflow: { available: true, steps: 4 } });
    await comeBack(page);
    expect(await save.getAttribute("href")).toBe("#/procedures/" + id);
    expect(tasks.respond).not.toHaveBeenCalled();
  });

  async function painted(page: Page) {
    await expect.poll(() => page.getByLabel("Remote browser").evaluate(node =>
      [...(node as unknown as { getContext(kind: string): { getImageData(...at: number[]): { data: number[] } } }).getContext("2d").getImageData(10, 10, 1, 1).data]
        .slice(0, 3).map(n => Math.round(n / 255)))).toEqual([1, 0, 0]);
  }

  test("a lost handoff can ask Toro to check the site again without resending the request", async () => {
    const { page, add, hand, visit, tasks } = await owner();
    const id = add();
    hand(id, "payment");
    tasks.pages.delete(id);
    await visit(id);
    await page.getByRole("button", { name: "Check site again" }).tap();
    await expect.poll(() => tasks.respond.mock.calls).toEqual([[id, 2, "returned", {}]]);
    expect(await page.getByRole("link", { name: "Continue on site" }).count()).toBe(0);
  });

  test("a phone can tap, scroll and type on a reviewed screen, then return it to Toro", async () => {
    const { page, add, hand, visit, tasks, problems, requested } = await owner();
    const id = add();
    const site = hand(id, "payment");
    site.frame = picture;
    await visit(id);
    await page.getByRole("link", { name: "Continue on site" }).tap();
    expect(site.views).toBe(0);
    await page.getByRole("button", { name: "Open browser" }).tap();
    await painted(page);
    expect(requested.some(url => url.endsWith("/checklist"))).toBe(false);
    const canvas = page.getByLabel("Remote browser");
    await canvas.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await canvas.boundingBox())!;
    expect(width / height).toBeCloseTo(540 / 960, 2);
    await page.touchscreen.tap(x + width * 0.25, y + height * 0.75);
    await expect.poll(() => site.inputs.length).toBe(1);
    const tap = site.inputs[0] as { type: string; x: number; y: number };
    expect([tap.type, tap.x.toFixed(2), tap.y.toFixed(2)]).toEqual(["tap", "0.25", "0.75"]);
    await page.getByRole("button", { name: "Scroll down" }).tap();
    await expect.poll(() => site.inputs[1]).toEqual({ type: "scroll", dy: 400 });
    await page.getByRole("button", { name: "Show keyboard" }).tap();
    await page.keyboard.type("è 4€");
    await page.keyboard.press("Tab");
    await expect.poll(() => site.inputs.slice(2)).toEqual([
      ...[..."è 4€"].map(text => ({ type: "text", text })), { type: "key", key: "Tab" },
    ]);
    expect(await page.getByLabel("Remote keyboard").inputValue()).toBe("");
    expect(tasks.respond).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Return to Toro" }).tap();
    await expect.poll(() => tasks.log).toEqual(expect.arrayContaining(["view stopped", "returned"]));
    expect(tasks.log.indexOf("view stopped")).toBeLessThan(tasks.log.indexOf("returned"));
    await canvas.waitFor({ state: "hidden" });
    expect(problems).toEqual([]);
  });

  test("desktop pointer motion, scrolling and taps stay in bounds and a replacement view closes the original", async () => {
    const { page, add, hand, visit, context, tasks, url } = await owner("desk");
    const id = add();
    const site = hand(id, "login");
    site.frame = picture;
    await visit(id);
    await page.getByRole("link", { name: "Continue on site" }).click();
    await page.getByRole("button", { name: "Open browser" }).click();
    await painted(page);
    const canvas = page.getByLabel("Remote browser");
    await canvas.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await canvas.boundingBox())!;
    await page.mouse.move(x + width / 2, y + height / 2);
    await expect.poll(() => site.inputs.some(i => i.type === "move")).toBe(true);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => site.inputs).toContainEqual({ type: "scroll", dy: 300 });
    await page.mouse.click(x + width / 2, y + height / 2);
    await page.mouse.click(x + width + 10, y + height / 2);
    await expect.poll(() => site.inputs.filter(i => i.type === "tap")).toHaveLength(1);
    const other = await context.newPage();
    await other.goto(url + "/#/runs/" + id);
    await other.getByRole("button", { name: "Open browser" }).click();
    await painted(other);
    await page.getByText("The page was opened elsewhere.").waitFor();
    expect(site.views).toBe(2);
    await other.getByRole("button", { name: "Close browser view" }).click();
    await expect.poll(() => tasks.log.filter(line => line === "view stopped")).toHaveLength(2);
    await other.getByRole("button", { name: "Open browser" }).click();
    await painted(other);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => tasks.log.filter(line => line === "view stopped")).toHaveLength(3);
    await other.getByLabel("Remote browser").waitFor({ state: "hidden" });
    expect(tasks.respond).not.toHaveBeenCalled();
  });
});
