import { afterEach, describe, expect, it, vi } from "vitest";
import type { Automation, Execution, RunStore, Trigger } from "../src/automations/contracts.js";
import { AutomationStore } from "../src/automations/store.js";
import { AutomationMail } from "../src/automations/mail.js";
import { mailSql } from "../src/db/automation-mail.js";
import { MailRefused, type OriginalMail } from "../src/services/email.service.js";
import { emailFixture, ME } from "./email-fixture.js";

const SENDER = "Shop <orders@shop.example>";
const VERIFIED = "mx.example.test; spf=pass smtp.mailfrom=shop.example; dkim=pass header.d=shop.example; "
  + "dmarc=pass (p=REJECT sp=REJECT) header.from=shop.example";
const FORGED = "mx.example.test; dmarc=fail header.from=shop.example";
const FROM_SHOP: Trigger = { kind: "mail", account: "home", filter: { field: "from", op: "is", value: "orders@shop.example" } };

const automation = (over: Partial<Automation> = {}): Automation => ({
  id: "auto_1", revision: 3, enabled: true, retired: false, nextAt: null, name: "Shop orders", handler: "heartbeat", version: 1, mode: "live",
  parameters: {}, trigger: FROM_SHOP, ...over,
});

const open: Array<{ close(): void }> = [];
afterEach(() => open.splice(0).forEach((database) => database.close()));

/** Real email services and a run store that keeps its runs in the same database, as the real one does. */
function fixture(...automations: Automation[]) {
  const t = emailFixture();
  open.push(t.database);
  const { sqlite } = t.database;
  sqlite.exec(mailSql);
  sqlite.exec("CREATE TABLE fake_runs (automation_id TEXT, revision INTEGER, event_key TEXT, preview INTEGER, review TEXT, UNIQUE (automation_id, event_key))");
  const fail = { on: "" };
  const store = {
    list: () => automations,
    admit: (id: string, revision: number, eventKey: string, options: { preview?: boolean; review?: string } = {}) => {
      if (fail.on === id) throw new Error("store refused");
      const preview = options.preview || automations.find(config => config.id === id)?.mode === "preview";
      sqlite.prepare("INSERT INTO fake_runs VALUES (?, ?, ?, ?, ?)").run(id, revision, eventKey, preview ? 1 : 0, options.review ?? null);
    },
  } as unknown as RunStore;
  const mail = new AutomationMail(t.database, store, t.emails);
  mail.start();
  return {
    ...t, mail, fail, automations,
    order: (over: Parameters<typeof t.inbox>[0] = {}) => t.inbox({
      fromAddr: SENDER, subject: "Your order", textBody: "Your order is on its way.", headers: { authenticationResults: VERIFIED }, ...over,
    }),
    runs: () => sqlite.prepare("SELECT automation_id AS id, revision, event_key AS eventKey, preview, review FROM fake_runs ORDER BY rowid").all() as
      Array<{ id: string; revision: number; eventKey: string; preview: number; review: string | null }>,
    refs: () => sqlite.prepare("SELECT * FROM automation_mail ORDER BY rowid").all() as Array<Record<string, unknown>>,
    cursor: () => JSON.parse(sqlite.prepare("SELECT value FROM app_settings WHERE key LIKE 'email_listen:%'").pluck().get() as string).inbox,
  };
}

describe("mail capture", () => {
  it("starts one run for a new no-reply email, and the email is still sorted as before", async () => {
    const t = fixture(automation());
    await t.listen();
    t.order({ headers: { authenticationResults: VERIFIED, autoSubmitted: "auto-generated", listUnsubscribe: "<https://shop.example/u>" } });
    await t.check();
    await t.check();

    const [ref] = t.refs();
    expect(ref).toMatchObject({ uid_validity: "1", uid: 1, message_id: "<inbox-1@mail.test>" });
    expect(t.runs()).toEqual([{ id: "auto_1", revision: 3, eventKey: `mail:${ref.id}`, preview: 0, review: null }]);
    // Nothing about the email itself leaves the mail tables
    expect(JSON.stringify(t.refs())).not.toMatch(/shop\.example|order|me@example/i);
    expect(t.outcomes()).toEqual(["done:newsletter"]);
  });

  it("leaves an in-flight batch for the next process when shutting down", async () => {
    const t = fixture(automation());
    await t.listen();
    const before = t.cursor();
    t.order();
    const checking = t.emails.collectNewMail("home");
    t.emails.freezeIntake();
    t.mail.stop();
    expect((await checking).queued).toBe(0);
    expect(t.cursor()).toEqual(before);
    expect(t.runs()).toEqual([]);
  });

  it("does not change how conversations are sorted", async () => {
    const outcomes = async (watching: boolean) => {
      const t = fixture(automation());
      if (!watching) t.mail.stop();
      await t.listen();
      t.order();
      t.inbox();
      t.outbox();
      await t.check();
      return { sorted: t.outcomes(), calls: t.calls.length, drafts: t.drafts().length, alerts: t.alerts(), runs: t.runs().length };
    };
    const { runs, ...withAutomations } = await outcomes(true);
    const { runs: none, ...without } = await outcomes(false);
    expect(withAutomations).toEqual(without);
    expect([runs, none]).toEqual([1, 0]);
  });

  it("saves the email, the mailbox position and the runs together or not at all", async () => {
    const t = fixture(automation(), automation({ id: "auto_2" }));
    await t.listen();
    const before = t.cursor();
    t.order();
    t.fail.on = "auto_2"; // the first run is already written
    await expect(t.emails.collectNewMail("home")).rejects.toThrow("store refused");
    expect([t.runs(), t.refs(), t.outcomes(), t.emails.listEmails()]).toEqual([[], [], [], []]);
    expect(t.cursor()).toEqual(before);

    t.fail.on = "";
    await t.check();
    expect(t.runs().map((run) => run.id)).toEqual(["auto_1", "auto_2"]);
    expect(new Set(t.runs().map((run) => run.eventKey)).size).toBe(1);
    expect(t.cursor()).toEqual({ uidValidity: "1", lastUid: 1 });
  });

  it("captures an email that a manual sync already copied, once", async () => {
    const t = fixture(automation());
    await t.listen();
    t.order();
    await t.emails.syncAccount("home");
    expect(t.runs()).toEqual([]);
    await t.check();
    await t.emails.syncAccount("home");
    await t.check();
    expect(t.runs()).toHaveLength(1);
  });

  it("identifies the email that arrived, not an old copy under the same number", async () => {
    const t = fixture(automation());
    t.inbox({ messageId: "<old@mail.test>" });
    await t.emails.syncAccount("home");
    t.boxes.INBOX = { uidValidity: "2", mails: [] }; // rebuilt by the server: numbers start again
    await t.listen();
    t.order({ messageId: "<new@mail.test>" });
    await t.check();
    expect(t.refs()).toMatchObject([{ uid_validity: "2", uid: 1, message_id: "<new@mail.test>" }]);
  });

  it("captures a new email even if the previous UID generation already had an intake row", async () => {
    const t = fixture(automation());
    await t.listen();
    t.order({ messageId: "<prior@mail.test>" });
    await t.check();
    t.boxes.INBOX = { uidValidity: "2", mails: [] };
    await t.check();
    t.order({ messageId: "<fresh@mail.test>" });
    await t.check();
    await t.check();
    expect(t.refs()).toMatchObject([
      { uid_validity: "1", uid: 1, message_id: "<prior@mail.test>" },
      { uid_validity: "2", uid: 1, message_id: "<fresh@mail.test>" },
    ]);
    expect(t.runs()).toHaveLength(2);
  });

  it("ignores history, sent mail and other senders", async () => {
    const t = fixture(automation());
    t.order();
    await t.listen();
    t.outbox({ fromAddr: SENDER, headers: { authenticationResults: VERIFIED } });
    t.inbox();
    t.order({ fromAddr: '"orders@shop.example" <ada@friends.test>' });
    t.order({ fromAddr: "help@shop.example" });
    await t.check();
    await t.emails.collectSentMail("home");
    expect(t.outcomes()).toHaveLength(4);
    expect([t.runs(), t.refs()]).toEqual([[], []]);
  });

  it("starts only automations that are on and watch this mailbox and this kind of email", async () => {
    const t = fixture(
      automation({ id: "paused", enabled: false }),
      automation({ id: "retired", retired: true }),
      automation({ id: "manual", trigger: { kind: "manual" } }),
      automation({ id: "scheduled", trigger: { kind: "cron", expression: "* * * * *", timezone: "Europe/Rome", misfire: "once" } }),
      automation({ id: "other mailbox", trigger: { ...FROM_SHOP, account: "work" } }),
      automation({ id: "other sender", trigger: { ...FROM_SHOP, filter: { field: "from", op: "is", value: "@acme.example" } } }),
      // Rows from before the upgrade could still name it. It starts nothing.
      automation({ id: "old trigger", trigger: { kind: "email", account: "home", provider: "fixture" } as unknown as Trigger }),
    );
    await t.listen();
    t.order();
    await t.check();
    expect([t.runs(), t.refs()]).toEqual([[], []]);

    t.automations.push(
      automation({ id: "preview", mode: "preview" }), automation({ id: "live" }),
      automation({ id: "any handler, no filter", handler: "report", trigger: { kind: "mail", account: "home" } }),
    );
    t.order();
    await t.check();
    expect(t.runs().map(({ id, preview }) => ({ id, preview }))).toEqual([
      { id: "preview", preview: 1 }, { id: "live", preview: 0 }, { id: "any handler, no filter", preview: 0 },
    ]);
    expect(t.refs()).toHaveLength(1);
  });

  it("holds a triggered preview on pause while a manual preview remains available", async () => {
    const t = emailFixture();
    open.push(t.database);
    const store = new AutomationStore(t.database);
    const mail = new AutomationMail(t.database, store, t.emails);
    const draft = store.create(automation({ mode: "preview" }), null);
    await t.listen();
    mail.start();
    store.setState(draft.id, 1, "resume");
    t.inbox({ fromAddr: SENDER, headers: { authenticationResults: VERIFIED } });
    await t.check();
    const [triggered] = store.history(draft.id);
    expect(triggered).toMatchObject({ preview: true, status: "queued" });
    store.setState(draft.id, 1, "pause");
    const manual = store.admit(draft.id, 1, "manual", { preview: true });
    expect(store.due(5).map(item => item.runId)).toEqual([manual.id]);
    store.setState(draft.id, 1, "resume");
    expect(store.due(5).map(item => item.runId)).toContain(triggered.id);
    mail.stop();
  });

  it("stops and starts again without counting twice", async () => {
    const t = fixture(automation());
    await t.listen();
    t.mail.stop();
    t.order();
    await t.check();
    expect(t.runs()).toEqual([]);
    t.mail.start();
    t.mail.start();
    t.order();
    await t.check();
    expect(t.runs()).toHaveLength(1);
  });

  it.each<[string, Parameters<ReturnType<typeof fixture>["order"]>[0]]>([
    ["a failed DMARC check", { headers: { authenticationResults: FORGED } }],
    ["a failed DMARC check beside passing ones", { headers: { authenticationResults: VERIFIED.replace("dmarc=pass", "dmarc=fail") } }],
    ["a failed SPF check and no signature", { headers: { authenticationResults: "mx.example.test; spf=fail smtp.mailfrom=attacker.test" } }],
    ["a soft SPF failure and a bad signature", { headers: { authenticationResults: "mx.example.test; spf=softfail; dkim=fail" } }],
    ["two authors", { fromAddr: `${SENDER}, Eve <eve@attacker.test>` }],
  ])("sends an email with %s to review", async (_name, over) => {
    const t = fixture(automation());
    await t.listen();
    t.order(over);
    await t.check();
    expect(t.runs()).toMatchObject([{ id: "auto_1", review: "unverified_sender" }]);
  });

  it.each<[string, Parameters<ReturnType<typeof fixture>["order"]>[0]]>([
    ["no check at all", { headers: {} }],
    ["a failed SPF check but a good signature", { headers: { authenticationResults: "mx.example.test; spf=fail; dkim=pass header.d=shop.example" } }],
    ["a passed DMARC check and a failed SPF", { headers: { authenticationResults: "mx.example.test; spf=fail; dmarc=pass header.from=shop.example" } }],
  ])("starts work for an email with %s", async (_name, over) => {
    const t = fixture(automation());
    await t.listen();
    t.order(over);
    await t.check();
    expect(t.runs()).toMatchObject([{ id: "auto_1", review: null }]);
  });
});

describe("reading the email that started a run", () => {
  const file = { filename: "order.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1.7 order") };

  /** One captured email, and a mailbox that returns it again, changed as the test chooses. */
  async function captured(over: Partial<OriginalMail> = {}, sent: Parameters<ReturnType<typeof fixture>["order"]>[0] = {}) {
    const t = fixture(automation());
    await t.listen();
    const mail = t.order(sent);
    await t.check();
    const original: OriginalMail = { ...mail, attachments: [file], ...over };
    const fetchOriginal = vi.fn(async (..._args: unknown[]): Promise<OriginalMail> => original);
    t.transport.fetchOriginal = fetchOriginal;
    const guard = vi.fn();
    const abort = new AbortController();
    const ctx = (run: Partial<Execution["run"]> = {}, config: Partial<Automation> = {}) => ({
      config: automation(config), token: "token", signal: abort.signal, guard, checkpoint: () => undefined,
      run: { id: "run_1", eventKey: t.runs()[0].eventKey, preview: false, ...run },
    }) as Execution;
    return { ...t, ctx, guard, abort, fetchOriginal, original };
  }
  const refused = (code: string) => expect.objectContaining({ name: "MailRefused", code });

  it("returns exactly the captured email, with its attachments", async () => {
    const t = await captured();
    expect(await t.mail.fetchTriggeredMail(t.ctx())).toEqual(t.original);
    expect(t.fetchOriginal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slug: "home" }),
      { mailbox: "INBOX", uidValidity: "1", uid: 1, messageId: "<inbox-1@mail.test>" },
      expect.any(AbortSignal)
    );
    expect(t.guard).toHaveBeenCalledTimes(2);
  });

  it("finds it after a restart and after retention deleted the cached copy", async () => {
    const t = await captured();
    t.database.sqlite.exec("DELETE FROM email_cache");
    expect(await new AutomationMail(t.database, {} as RunStore, t.emails).fetchTriggeredMail(t.ctx())).toEqual(t.original);
  });

  it("asks for the UID generation in which the email arrived", async () => {
    const t = await captured();
    t.boxes.INBOX = { uidValidity: "2", mails: [] }; // rebuilt: UID 1 is another email now
    await t.check();
    t.order({ messageId: "<fresh@mail.test>" });
    await t.check();
    const [before, after] = t.runs();
    await t.mail.fetchTriggeredMail(t.ctx({ eventKey: before.eventKey }));
    expect(t.fetchOriginal.mock.lastCall![1]).toMatchObject({ uidValidity: "1", uid: 1, messageId: "<inbox-1@mail.test>" });
    // The server answers with the old email: not what this run is about
    await expect(t.mail.fetchTriggeredMail(t.ctx({ eventKey: after.eventKey }))).rejects.toEqual(refused("mail_changed"));
    expect(t.fetchOriginal.mock.lastCall![1]).toMatchObject({ uidValidity: "2", uid: 1, messageId: "<fresh@mail.test>" });
  });

  it("returns null without a mail event", async () => {
    const t = await captured();
    for (const eventKey of ["manual:1", "cron:2026-12-24T08:00:00.000Z"]) {
      expect(await t.mail.fetchTriggeredMail(t.ctx({ eventKey }))).toBeNull();
      expect(await t.mail.fetchTriggeredMail(t.ctx({ eventKey, preview: true }))).toBeNull();
    }
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it("runs, but cannot read again, an email without a Message-ID", async () => {
    const t = await captured({}, { messageId: undefined });
    expect(t.runs()).toMatchObject([{ review: null }]);
    expect(t.refs()).toMatchObject([{ message_id: null }]);
    await expect(t.mail.fetchTriggeredMail(t.ctx())).rejects.toEqual(refused("unidentified_mail"));
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it.each<[string, string, Partial<OriginalMail>]>([
    ["another Message-ID", "mail_changed", { messageId: "<other@mail.test>" }],
    ["another number", "mail_changed", { uid: 9 }],
    ["a failed sender check", "unverified_sender", { headers: { authenticationResults: FORGED } }],
    ["two authors", "unverified_sender", { fromAddr: `${SENDER}, Eve <eve@attacker.test>` }],
    ["no author", "unverified_sender", { fromAddr: "" }],
  ])("refuses %s", async (_name, code, over) => {
    const t = await captured(over);
    await expect(t.mail.fetchTriggeredMail(t.ctx())).rejects.toEqual(refused(code));
  });

  it("does not open a mailbox for a preview, an unknown email or another automation", async () => {
    const t = await captured();
    await expect(t.mail.fetchTriggeredMail(t.ctx({ preview: true }))).rejects.toEqual(refused("preview_reads_no_mail"));
    for (const ctx of [
      t.ctx({ eventKey: "mail:mailref_unknown" }),
      t.ctx({}, { trigger: { kind: "manual" } }),
      t.ctx({}, { trigger: { kind: "mail", account: "work" } }),
    ]) await expect(t.mail.fetchTriggeredMail(ctx)).rejects.toEqual(refused("mailbox_changed"));
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it("does not look for the email in a mailbox that took the place of the first", async () => {
    const account = { slug: "home", emailAddress: ME, imapHost: "imap.example.test", smtpHost: "smtp.example.test", username: ME, password: "x" };
    const t = await captured();
    t.emails.addAccount({ ...account, password: "a new password is still the same mailbox" });
    expect(await t.mail.fetchTriggeredMail(t.ctx())).toEqual(t.original);
    t.fetchOriginal.mockClear();

    for (const change of [
      () => t.emails.addAccount({ ...account, imapHost: "imap.other.test" }),
      () => t.emails.addAccount({ ...account, username: "someone@example.test" }),
      () => { t.emails.addAccount(account); t.database.sqlite.exec("UPDATE email_accounts SET enabled = 0"); },
      () => { t.emails.removeAccount("home"); t.emails.addAccount(account); },
    ]) {
      change();
      await expect(t.mail.fetchTriggeredMail(t.ctx())).rejects.toEqual(refused("mailbox_changed"));
    }
    expect(t.refs()).toEqual([]); // removed with its account
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it("gives nothing to a worker that lost the run while reading", async () => {
    const t = await captured();
    t.guard.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw new Error("lease lost"); });
    await expect(t.mail.fetchTriggeredMail(t.ctx())).rejects.toThrow("lease lost");
  });

  it("stops reading when the run is cancelled, and keeps network trouble apart from a refusal", async () => {
    const t = await captured();
    t.fetchOriginal.mockImplementationOnce((...args) => new Promise((_, reject) => {
      const signal = args[2] as AbortSignal;
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    const reading = t.mail.fetchTriggeredMail(t.ctx());
    t.abort.abort(new Error("cancelled"));
    await expect(reading).rejects.toThrow("cancelled");

    const offline = await captured();
    offline.fetchOriginal.mockRejectedValueOnce(new Error("IMAP fetch failed"));
    const err = await offline.mail.fetchTriggeredMail(offline.ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MailRefused);
  });
});
