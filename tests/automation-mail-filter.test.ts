import { afterEach, describe, expect, it } from "vitest";
import type { Automation } from "../src/automations/contracts.js";
import { AutomationMail } from "../src/automations/mail.js";
import { describeMailFilter, mailFilter, matchesMail, type MailFilter } from "../src/automations/mail-filter.js";
import { HandlerRegistry, heartbeat } from "../src/automations/registry.js";
import { AutomationStore } from "../src/automations/store.js";
import { renderDetails, renderNewHelp } from "../src/bot/automation-board.view.js";
import { automationSummary, definitionInput } from "../src/tools/automations.js";
import { emailFixture } from "./email-fixture.js";

const MAIL = {
  fromAddr: '"boss@work.test" <Ada@Friends.test>',
  toAddrs: "Me <me@example.test>, Bob <bob@example.test>",
  ccAddrs: "team@work.test",
  subject: "Invoice  March 2026",
  textBody: "Ciao,\nthe total is\n 40 euro.",
};
type Op = "is" | "is_not" | "contains" | "not_contains" | "starts_with" | "ends_with";
const on = (field: "from" | "to" | "cc" | "subject" | "body", op: Op, value: string) => ({ field, op, value });
const yes = on("subject", "contains", "invoice");
const no = on("subject", "contains", "holiday");

const registry = new HandlerRegistry([heartbeat]);
const definition = (filter?: unknown) => ({
  name: "Mail check", handler: "heartbeat", version: 1, mode: "preview", parameters: {},
  trigger: { kind: "mail", account: "home", ...(filter === undefined ? {} : { filter }) },
});

describe("mail filter", () => {
  it.each<[ReturnType<typeof on>, boolean]>([
    [on("from", "is", "ada@friends.test"), true],
    [on("from", "is", "@friends.test"), true],
    [on("from", "is", "@ends.test"), false],
    [on("from", "is", "boss@work.test"), false], // only the display name
    [on("from", "contains", "boss"), false],
    [on("from", "is_not", "ada@friends.test"), false],
    [on("from", "ends_with", "friends.test"), true],
    [on("to", "is", "bob@example.test"), true],
    [on("to", "is_not", "bob@example.test"), false], // one of the two is enough
    [on("to", "is", "team@work.test"), false],
    [on("cc", "is", "team@work.test"), true],
    [on("subject", "is", "invoice march 2026"), true],
    [on("subject", "is", "invoice"), false],
    [on("subject", "is_not", "invoice"), true],
    [on("subject", "contains", "MARCH"), true],
    [on("subject", "not_contains", "march"), false],
    [on("subject", "starts_with", "Invoice"), true],
    [on("subject", "ends_with", "2025"), false],
    [on("body", "contains", "total is 40 euro"), true],
  ])("%j is %s", (condition, expected) => {
    expect(matchesMail(MAIL, mailFilter.parse(condition))).toBe(expected);
  });

  it("treats a missing cc as nobody", () => {
    const mail = { ...MAIL, ccAddrs: undefined };
    expect(matchesMail(mail, on("cc", "contains", "team"))).toBe(false);
    expect(matchesMail(mail, on("cc", "not_contains", "team"))).toBe(true);
  });

  it.each<[MailFilter | undefined, boolean]>([
    [undefined, true],
    [{ and: [yes, yes] }, true],
    [{ and: [yes, no] }, false],
    [{ or: [no, yes] }, true],
    [{ or: [no, no] }, false],
    [{ and: [yes, { or: [no, yes] }] }, true],
    [{ and: [yes, { or: [no, no] }] }, false],
    [{ or: [no, { and: [yes, yes] }] }, true],
    [{ or: [no, { and: [yes, no] }] }, false],
  ])("combines %j", (filter, expected) => {
    expect(matchesMail(MAIL, filter)).toBe(expected);
  });

  it("is saved the same way by the registry and the API", () => {
    for (const filter of [undefined, yes, { or: [yes, { and: [no, yes] }] }]) {
      const input = definition(filter);
      expect(definitionInput.parse(input).trigger).toEqual(input.trigger);
      expect(registry.validate(input).trigger).toEqual(input.trigger);
    }
  });

  it.each<[string, unknown]>([
    ["an empty group", { and: [] }],
    ["and with or in one group", { and: [yes], or: [yes] }],
    ["a third level", { and: [{ or: [{ and: [yes] }] }] }],
    ["an unknown field", { ...yes, field: "title" }],
    ["an unknown comparison", { ...yes, op: "matches" }],
    ["an empty value", { ...yes, value: " " }],
    ["an extra setting", { ...yes, not: true }],
    ["a name where an address is needed", on("from", "is", "Ada")],
    ["too many conditions", { or: Array(21).fill(yes) }],
  ])("refuses %s", (_name, filter) => {
    expect(definitionInput.safeParse(definition(filter)).success).toBe(false);
    expect(() => registry.validate(definition(filter))).toThrow(/check trigger\.filter|nested too deep/);
  });

  it("reads as a sentence in Telegram and hides its values from AI clients", () => {
    const filter: MailFilter = { and: [on("from", "is", "ada@friends.test"), { or: [yes, on("subject", "is", "<b>")] }] };
    expect(describeMailFilter(filter))
      .toBe('from is "ada@friends.test" AND (subject contains "invoice" OR subject is "<b>")');
    const config = { ...registry.validate(definition(filter)), id: "auto_1", revision: 1, enabled: false, retired: false, nextAt: null };
    const { html } = renderDetails({ config, next: [], last: null }, "Europe/Rome");
    expect(html).toContain("New email in home where from is");
    expect(html).not.toContain("<b>&quot;");
    expect(html).toContain("&lt;b&gt;");
    expect(renderNewHelp()).toContain("not_contains");

    const summary = automationSummary(config);
    expect(summary.trigger).toEqual({ kind: "mail", account: "h***", filterFields: ["from", "subject"] });
    expect(JSON.stringify(summary)).not.toMatch(/ada@|invoice/);
  });
});

describe("mail trigger", () => {
  const open: Array<{ close(): void }> = [];
  afterEach(() => open.splice(0).forEach((database) => database.close()));

  function fixture() {
    const t = emailFixture();
    open.push(t.database);
    const store = new AutomationStore(t.database);
    const mail = new AutomationMail(t.database, store, t.emails);
    mail.start();
    const add = (filter?: unknown, account = "home"): Automation => {
      const input = definition(filter);
      const saved = store.create(registry.validate({ ...input, trigger: { ...input.trigger, account } }), null);
      return store.setState(saved.id, 1, "resume");
    };
    const runs = ({ id }: Automation) => store.history(id).map(({ status, result }) => ({ status, result }));
    return { ...t, store, mail, add, runs };
  }
  const queued = { status: "queued", result: null };

  it("starts every matching automation once for each new email", async () => {
    const t = fixture();
    t.inbox({ subject: "Invoice from before" });
    await t.listen();
    const every = t.add();
    const invoices = t.add(yes);
    const holidays = t.add(no);
    const elsewhere = t.add(undefined, "work");
    t.inbox({ subject: "Your invoice" });
    t.inbox({ subject: "Hello" });
    t.outbox({ subject: "My invoice" });
    await t.check();
    await t.check();
    expect(t.runs(every)).toEqual([queued, queued]);
    expect(t.runs(invoices)).toEqual([queued]);
    expect(t.runs(holidays)).toEqual([]);
    expect(t.runs(elsewhere)).toEqual([]);
  });

  it("starts nothing while paused", async () => {
    const t = fixture();
    await t.listen();
    const paused = t.add(yes);
    t.store.setState(paused.id, 1, "pause");
    t.inbox({ subject: "Your invoice" });
    await t.check();
    expect(t.runs(paused)).toEqual([]);
  });

  it("leaves an email with a forged or unclear sender to the owner", async () => {
    const t = fixture();
    await t.listen();
    const every = t.add();
    t.inbox({ headers: { authenticationResults: "mx.test; dmarc=fail header.from=friends.test" } });
    t.inbox({ fromAddr: "Ada <ada@friends.test>, Eve <eve@attacker.test>" });
    await t.check();
    expect(t.runs(every)).toEqual(Array(2).fill({ status: "review", result: "unverified_sender" }));
  });

  it("warns until the mailbox is listened to", async () => {
    const t = fixture();
    const config = t.add(yes);
    expect(t.mail.warning(config)).toMatch(/^Enable listening/);
    expect(t.mail.warning(t.add(yes, "missing"))).toMatch(/^Enable listening/);
    await t.listen();
    expect(t.mail.warning(config)).toBeUndefined();
  });
});
