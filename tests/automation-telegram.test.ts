import { Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Automation, Controls, Definition, Run, RunStatus } from "../src/automations/contracts.js";
import { AutomationBoardController } from "../src/bot/automation-board.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { newId } from "../src/utils/ids.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

type Call = { method: string; payload: Record<string, any> };
type Button = { text: string; callback_data: string };
const OWNER = 42;
const NEXT = ["2027-03-27T08:00:00.000Z", "2027-03-28T07:00:00.000Z", "2027-03-29T07:00:00.000Z"];

const cron = (over: Partial<Definition> = {}): Definition => ({
  name: "Daily check", handler: "heartbeat", version: 1, mode: "preview", parameters: {},
  trigger: { kind: "cron", expression: "0 9 * * *", timezone: "Europe/Rome", misfire: "once" }, ...over,
});
const manual = (over: Partial<Definition> = {}): Definition => cron({
  name: "Manual check", mode: "live", trigger: { kind: "manual" },
  parameters: { recipient: "39333@s.whatsapp.net", reminderMinutes: 30, days: ["mon", "fri"] }, ...over,
});
const mail = (over: Partial<Definition> = {}): Definition => cron({
  name: "Mail check", trigger: { kind: "mail", account: "home", filter: { field: "subject", op: "contains", value: "<order>" } }, ...over,
});

/** The rules of the real Controls that matter here: revisions are compared, and edits disable. */
function fakeControls() {
  const configs = new Map<string, Automation>();
  const runs: Run[] = [];
  const at = (id: string, revision?: number) => {
    const config = configs.get(id);
    if (!config) throw new Error("Unknown automation");
    if (revision !== undefined && config.revision !== revision) throw new Error("Revision conflict");
    return config;
  };
  const put = (config: Automation) => { configs.set(config.id, config); return config; };
  const run = (id: string) => runs.find((entry) => entry.id === id)!;
  const addRun = (id: string, over: Partial<Run> = {}): Run => {
    const now = new Date(Date.parse("2026-12-23T10:00:00Z") + runs.length * 1000).toISOString();
    const row: Run = {
      id: newId("run"), automationId: id, revision: at(id).revision, eventKey: newId("e"), preview: false,
      status: "queued", attempts: 0, step: "", result: null, createdAt: now, updatedAt: now, ...over,
    };
    runs.unshift(row);
    return row;
  };
  const check = (input: unknown) => {
    const def = input as Definition;
    if (def.handler !== "heartbeat") throw new Error("Unknown automation handler version");
    return def;
  };
  const controls = {
    list: vi.fn(() => [...configs.values()]),
    inspect: vi.fn((id: string) => ({
      config: at(id), next: at(id).trigger.kind === "cron" ? NEXT : [],
      last: runs.find((entry) => entry.automationId === id) ?? null,
    })),
    create: vi.fn((input: unknown) => put({
      ...check(input), id: newId("aut"), revision: 1, enabled: false, retired: false, nextAt: null,
    })),
    update: vi.fn((id: string, revision: number, input: unknown) => put({
      ...at(id, revision), ...check(input), revision: revision + 1, enabled: false,
    })),
    change: vi.fn((id: string, revision: number, state: "pause" | "resume" | "retire") => put({
      ...at(id, revision), enabled: state === "resume", retired: state === "retire",
    })),
    submit: vi.fn((id: string, revision: number, preview: boolean) => addRun(at(id, revision).id, { preview })),
    history: vi.fn((id: string) => runs.filter((entry) => entry.automationId === id)),
    cancel: vi.fn((id: string) => Object.assign(run(id), { status: "cancelled" })),
    retry: vi.fn((id: string) => Object.assign(run(id), { status: "queued" })),
  } satisfies Controls;
  return { controls, addRun };
}

let database: ToroDatabase;
let service: TelegramBotService;
beforeEach(() => { database = createDatabase(":memory:"); });
afterEach(async () => {
  await service?.stop();
  database.close();
});

async function setup(options: { owner?: string; automations?: boolean } = {}) {
  const { owner = String(OWNER), automations = true } = options;
  const calls: Call[] = [];
  let messageId = 1000;
  const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot" };
  const bot = new Bot("123456:TEST", { botInfo: info as never });
  vi.spyOn(bot, "start").mockResolvedValue(undefined);
  vi.spyOn(bot, "stop").mockResolvedValue(undefined);
  // No request leaves the process
  bot.api.config.use(async (_next, method, payload) => {
    calls.push({ method, payload: payload as Call["payload"] });
    const sends = method === "sendMessage" || method === "sendRichMessage";
    return { ok: true, result: method === "getMe" ? info : sends ? { message_id: ++messageId } : true } as never;
  });

  const approvals = new ApprovalService(database);
  const send = vi.fn(async (): Promise<unknown> => ({ ok: true }));
  approvals.registerHandler("send_whatsapp_message", send);

  const { controls, addRun } = fakeControls();
  const brain = vi.fn(async (_input: { text: string }) => ({
    conversationId: "c", reply: "ok", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
    spawnedCodexTasks: [], linkRequests: [],
  }));
  service = new TelegramBotService(withOperations({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: owner }),
    database,
    logger: createLogger("silent"),
    approvalService: approvals,
    conversationService: new ConversationService(database),
    memoryService: new MemoryService(database),
    brainService: { handleMessage: brain },
    codexService: { getProjectBySlug: () => null },
    emailService: {},
    telegramUserService: { setIgnoredBotUserId: () => undefined },
    automations: automations ? controls : undefined,
    createBot: () => bot,
  } as unknown as TelegramBotDeps));
  await service.start();

  let update = 0;
  const from = (id: number) => ({ id, is_bot: false, first_name: "Test" });
  const chat = (id: number) => ({ id, type: "private" as const, first_name: "Test" });
  const say = async (text: string, who = OWNER) => {
    calls.length = 0;
    const command = /^\/\w+/.exec(text)?.[0];
    await bot.handleUpdate({ update_id: ++update, message: {
      message_id: ++messageId, date: 1, chat: chat(who), from: from(who), text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
    } } as never);
  };
  const tap = async (data: string, message = 500, who = OWNER) => {
    calls.length = 0;
    await bot.handleUpdate({ update_id: ++update, callback_query: {
      id: "cb", from: from(who), chat_instance: "x", data, message: { message_id: message, date: 1, chat: chat(who), text: "x" },
    } } as never);
  };
  const shown = () => calls.filter((c) => /^(send(Rich)?Message|editMessageText)$/.test(c.method));
  const textOf = (c: Call): string => c.payload.rich_message?.html ?? c.payload.rich_message?.markdown
    ?? c.payload.text?.html ?? c.payload.text?.markdown ?? c.payload.text ?? "";
  const screen = () => shown().map(textOf).join("\n");
  const buttons = (): Button[] => shown().flatMap((c) => c.payload.reply_markup?.inline_keyboard?.flat() ?? []);
  const button = (label: string) => {
    const found = buttons().find((b) => b.text.includes(label));
    if (!found) throw new Error(`No "${label}" in ${buttons().map((b) => b.text).join(", ")}`);
    return found.callback_data;
  };
  const toast = () => String(calls.find((c) => c.method === "answerCallbackQuery")?.payload.text ?? "");
  /** What an automation leaves for the owner to confirm. */
  const propose = () => approvals.createPendingAction({
    actionType: "send_whatsapp_message", requestedBy: "automation",
    payload: { jid: "39333@s.whatsapp.net", text: "The meeting moved to 10:00." }, previewText: "The meeting moved to 10:00.",
  });
  return { approvals, send, controls, addRun, brain, calls, say, tap, screen, buttons, button, toast, propose, shown };
}

describe("/automations", () => {
  it("is only for the owner named in the configuration", async () => {
    const t = await setup({ owner: "" });
    const saved = t.controls.create(cron());
    vi.clearAllMocks();
    await t.say("/automations"); // the first /start-like contact becomes the owner chat, but is not trusted here
    expect(t.screen()).toContain("TELEGRAM_OWNER_CHAT_ID");
    await t.say(`/automations create ${JSON.stringify(cron())}`);
    for (const act of ["p", "r", "t", "g", "x", "e"]) await t.tap(`au:${act}:${saved.id}:1`);
    expect(t.toast()).toBe("Not available");
    expect(t.controls.list).not.toHaveBeenCalled();
    for (const write of ["create", "update", "change", "submit"] as const) expect(t.controls[write]).not.toHaveBeenCalled();
    await service.stop();

    const other = await setup();
    await other.say("/automations", 7);
    await other.tap("au:l", 500, 7);
    expect(other.calls).toEqual([]);
  });

  it("says so when the setup has no automations", async () => {
    const t = await setup({ automations: false });
    await t.say("/automations");
    expect(t.screen()).toContain("not available");
    await t.tap("au:l");
    expect(t.toast()).toBe("Not available");
  });

  it("saves strict JSON as a paused preview and explains what it refuses", async () => {
    const t = await setup();
    const { mode: _mode, ...noMode } = cron({ name: "<b>Morning</b>" });
    await t.say(`/automations create ${JSON.stringify(noMode, null, 2)}`);
    expect(t.controls.create).toHaveBeenCalledExactlyOnceWith({ ...noMode, mode: "preview" });
    expect(t.screen()).toContain("⏸ Paused");
    expect(t.screen()).toContain("&lt;b&gt;Morning&lt;/b&gt;");
    expect(t.screen()).toContain("28 Mar 2027, 09:00 CEST");

    for (const bad of ["{“name”: 1}", "{\"a\":1,}", "{} []"]) {
      await t.say(`/automations create ${bad}`);
      expect(t.screen()).toContain("not valid JSON");
    }
    expect(t.controls.create).toHaveBeenCalledOnce();
    await t.say(`/automations create ${JSON.stringify(cron({ handler: "shell" }))}`);
    expect(t.screen()).toContain("Nothing was changed: Unknown automation handler version");
    expect(t.controls.list()).toHaveLength(1);
  });

  it("takes the JSON after New, keeps the question open after a typo and never sends it to the assistant", async () => {
    const t = await setup();
    const reply = t.approvals.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid: "1@g.us", text: "Ciao" }, previewText: "Ciao",
    });
    await t.tap(`rp_edit:${reply.id}`); // waits for the text of a reply
    await t.say("/automations");
    await t.tap(t.button("New"));
    for (const example of ["Daily check", "Mail check", "Manual check"]) expect(t.screen()).toContain(example);
    expect(t.screen()).not.toMatch(/bill|shareBps|&quot;email&quot;/i);
    await t.say("{ nope");
    expect(t.screen()).toContain("Correct the JSON");
    await t.say(JSON.stringify(manual()));
    expect(t.controls.create).toHaveBeenCalledExactlyOnceWith(manual());
    expect(t.send).not.toHaveBeenCalled();
    expect(t.approvals.getAction(reply.id)?.status).toBe("pending");
    expect(t.brain).not.toHaveBeenCalled();

    await t.tap("au:n");
    await t.say("che ore sono?");
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledOnce());
    await t.say(JSON.stringify(cron()));
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledTimes(2));
    expect(t.controls.create).toHaveBeenCalledOnce();
  });

  it("shows what an edit changes, pauses it, and refuses an edit of an older revision", async () => {
    const t = await setup();
    const { id } = t.controls.create(manual({ mode: "preview" }));
    t.controls.change(id, 1, "resume");
    await t.tap(`au:e:${id}:1`);
    expect(t.screen()).toContain("&quot;reminderMinutes&quot;: 30");
    await t.say(JSON.stringify(manual({ parameters: { recipient: "other@s.whatsapp.net", days: ["mon"], note: "new" } })));
    expect(t.controls.update).toHaveBeenCalledOnce();
    expect(t.screen()).toContain("Mode: 🧪 Preview → 🔴 Live");
    expect(t.screen()).toContain("recipient: 39333@s.whatsapp.net → other@s.whatsapp.net");
    expect(t.screen()).toContain("reminderMinutes: 30 → none");
    expect(t.screen()).toContain("days: [&quot;mon&quot;,&quot;fri&quot;] → [&quot;mon&quot;]");
    expect(t.screen()).toContain("note: none → new");
    expect(t.screen()).toContain("⏸ Paused · revision 2");

    await t.tap(`au:e:${id}:1`);
    expect(t.toast()).toContain("The automation changed");
    await t.say(`/automations update ${id} 1 ${JSON.stringify(manual())}`);
    expect(t.screen()).toContain("Nothing was changed");
    expect(t.controls.update).toHaveBeenCalledOnce();
  });

  it("activates only the reviewed revision, once, from the card that showed it", async () => {
    const t = await setup();
    const { id } = t.controls.create(cron({ mode: "live" }));
    await t.tap(`au:r:${id}:1`, 500);
    expect(t.controls.change).not.toHaveBeenCalled();
    expect(t.screen()).toContain("Live");
    for (const when of ["27 Mar 2027, 09:00 CET", "28 Mar 2027, 09:00 CEST", "29 Mar 2027, 09:00 CEST"]) {
      expect(t.screen()).toContain(when);
    }
    const first = t.button("Activate revision 1");
    await t.tap(first, 501); // another message
    expect(t.toast()).toContain("used or has expired");

    await t.tap(`au:r:${id}:1`, 500);
    const second = t.button("Activate revision 1");
    t.controls.update(id, 1, cron({ mode: "live", trigger: { kind: "manual" } }));
    await t.tap(second, 500);
    expect(t.toast()).toContain("The automation changed");
    expect(t.controls.change).not.toHaveBeenCalled();
    expect(t.screen()).toContain("revision 2");

    await t.tap(`au:r:${id}:2`, 500);
    const third = t.button("Activate revision 2");
    await t.tap(third, 500);
    expect(t.controls.change).toHaveBeenCalledExactlyOnceWith(id, 2, "resume");
    expect(t.screen()).toContain("🟢 Active");
    await t.tap(`au:p:${id}:2`, 500);
    await t.tap(third, 500);
    expect(t.controls.change).toHaveBeenCalledTimes(2);
    expect(t.screen()).toContain("⏸ Paused");
  });

  it("does not offer to activate a schedule that never runs", async () => {
    const t = await setup();
    const { id } = t.controls.create(cron());
    t.controls.inspect.mockImplementation(() => ({ config: t.controls.list()[0]!, next: [], last: null }));
    await t.tap(`au:r:${id}:1`);
    expect(t.screen()).toContain("no upcoming run");
    expect(t.buttons().map((b) => b.text)).toEqual(["Cancel"]);
  });

  it("shows an automation started by email with its filter, and changes to it", async () => {
    const t = await setup();
    await t.say(`/automations create ${JSON.stringify(mail())}`);
    expect(t.screen()).toContain("When: <b>New email in home where subject contains &quot;&lt;order&gt;&quot;</b>");
    expect(t.screen()).not.toContain("Next runs");
    const [{ id }] = t.controls.list();
    await t.tap(`au:r:${id}:1`);
    expect(t.buttons().map((b) => b.text)).toEqual(["✅ Activate revision 1", "Cancel"]); // no schedule to wait for
    await t.say(`/automations update ${id} 1 ${JSON.stringify(mail({ trigger: { kind: "mail", account: "work" } }))}`);
    expect(t.screen()).toContain("When: New email in home where subject contains &quot;&lt;order&gt;&quot; → Every new email in work");
  });

  it("does not offer to activate what cannot start, and says why", async () => {
    const t = await setup();
    const { id } = t.controls.create(mail());
    t.controls.inspect.mockImplementation(() => ({
      config: t.controls.list()[0]!, next: [], last: null, warning: "Enable listening on the configured mailbox before activation.",
    }));
    await t.tap(`au:r:${id}:1`);
    expect(t.screen()).toContain("⚠️ Enable listening on the configured mailbox");
    expect(t.buttons().map((b) => b.text)).toEqual(["Cancel"]);
  });

  it("previews freely, but runs live only when active and after a single-use confirmation", async () => {
    const t = await setup();
    const { id } = t.controls.create(manual());
    await t.tap(`au:t:${id}:1`);
    expect(t.controls.submit).toHaveBeenLastCalledWith(id, 1, true);
    await t.tap(`au:g:${id}:1`);
    expect(t.toast()).toContain("Only an active live automation");
    t.controls.change(id, 1, "resume");
    await t.tap(`au:o:${id}`);
    await t.tap(t.button("Run now"));
    expect(t.controls.submit).toHaveBeenCalledOnce();
    const confirm = t.button("Run live revision 1");
    await t.tap(confirm);
    await t.tap(confirm);
    expect(t.controls.submit).toHaveBeenCalledTimes(2);
    expect(t.controls.submit).toHaveBeenLastCalledWith(id, 1, false);
  });

  it("retires after a confirmation and keeps the history", async () => {
    const t = await setup();
    const { id } = t.controls.create(cron());
    t.addRun(id, { status: "succeeded", result: "heartbeat_ok" });
    await t.tap(`au:x:${id}:1`);
    await t.tap(t.button("Retire revision 1"));
    expect(t.screen()).toContain("🗄 Retired");
    expect(t.buttons().map((b) => b.text)).not.toEqual(expect.arrayContaining(["🧪 Preview"]));
    await t.tap(`au:t:${id}:1`);
    expect(t.toast()).toContain("retired");
    expect(t.controls.submit).not.toHaveBeenCalled();
    await t.tap(`au:h:${id}`);
    expect(t.screen()).toContain("heartbeat_ok");
    await t.tap("au:l");
    await t.tap(t.button("Retired (1)"));
    expect(t.screen()).toContain("Daily check");
  });

  it("offers the safe next step for each run, and retries only the failure it showed", async () => {
    const t = await setup();
    const { id } = t.controls.create(manual());
    const offers = async (status: RunStatus, over: Partial<Run> = {}) => {
      const run = t.addRun(id, { status, attempts: 2, step: "download", result: "code", ...over });
      await t.tap(`au:o:${id}`);
      return { run, labels: t.buttons().map((b) => b.text).filter((text) => /run/i.test(text)), text: t.screen() };
    };
    for (const status of ["queued", "running", "waiting_for_login", "waiting_for_approval"] as const) {
      expect((await offers(status)).labels).toEqual(["⏹ Cancel run"]);
    }
    for (const status of ["succeeded", "rejected", "expired", "cancelled"] as const) expect((await offers(status)).labels).toEqual([]);
    expect((await offers("failed", { preview: true })).labels).toEqual([]);

    const uncertain = await offers("uncertain");
    expect(uncertain.labels).toEqual([]);
    expect(uncertain.text).toContain("cannot be retried");
    expect(uncertain.text).toContain("settle this run from the dashboard or owner API");
    await t.tap(`au:y:${uncertain.run.id}:2`);
    expect(t.controls.retry).not.toHaveBeenCalled();

    const paused = await offers("failed");
    expect(paused.labels).toEqual([]);
    await t.tap(`au:y:${paused.run.id}:2`);
    expect(t.controls.retry).not.toHaveBeenCalled();
    t.controls.change(id, 1, "resume");
    const outdated = await offers("failed", { revision: 0 });
    expect(outdated.labels).not.toContain("🔁 Retry run");
    await t.tap(`au:y:${outdated.run.id}:2`);
    expect(t.controls.retry).not.toHaveBeenCalled();

    const failed = await offers("failed");
    expect(failed.text).toMatch(/attempts: 2 · step: download · result: code/);
    const retry = t.button("Retry run");
    await t.tap(retry);
    await t.tap(retry); // queued again
    failed.run.status = "failed";
    failed.run.attempts = 3;
    await t.tap(retry); // a later failure
    expect(t.toast()).toContain("can't be retried now");
    expect(t.controls.retry).toHaveBeenCalledExactlyOnceWith(failed.run.id);

    await t.tap(`au:h:${id}`);
    expect(t.button("Retry run 1")).toBe(`au:y:${failed.run.id}:3`);
    const cancel = t.button("Cancel run");
    await t.tap(cancel);
    await t.tap(cancel);
    expect(t.controls.cancel).toHaveBeenCalledOnce();
    await t.tap("au:c:run_gone");
    expect(t.toast()).toContain("no longer in the history");
  });

  it("keeps every button within Telegram's 64 bytes", async () => {
    const t = await setup();
    const { id } = t.controls.create(manual());
    t.controls.change(id, 1, "resume");
    t.addRun(id, { status: "failed", attempts: 12 });
    const seen: string[] = [];
    for (const data of ["au:l", `au:o:${id}`, `au:h:${id}`, `au:g:${id}:1`, `au:x:${id}:1`]) {
      await t.tap(data);
      seen.push(...t.buttons().map((b) => b.callback_data));
    }
    expect(seen.length).toBeGreaterThan(10);
    for (const data of seen) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
  });

  it("lets confirmations and questions expire", async () => {
    const { controls } = fakeControls();
    const { id } = controls.create(cron());
    let now = 0;
    const sent: string[] = [];
    let confirm = "";
    const board = new AutomationBoardController({
      controls, timeZone: "Europe/Rome", now: () => now,
      port: {
        sendHtml: async (_chat, html) => { sent.push(html); return 1; },
        editHtml: async (_chat, _message, _html, keyboard) => {
          confirm = keyboard!.inline_keyboard.flat().map((b) => (b as Button).callback_data).find((d) => d.startsWith("au:ok:")) ?? "";
          return true;
        },
        askText: async () => undefined,
      },
    });
    const tap = (data: string) => board.handleCallback({
      chat: { id: OWNER }, callbackQuery: { data, message: { message_id: 7 } }, answerCallbackQuery: async () => true,
    } as never);
    await tap(`au:r:${id}:1`);
    now += 11 * 60_000;
    await tap(confirm);
    expect(controls.change).not.toHaveBeenCalled();
    await tap("au:n");
    now += 16 * 60_000;
    expect(await board.consumeInput(OWNER, undefined, JSON.stringify(cron()))).toBe(false);
    expect(controls.create).toHaveBeenCalledOnce();
  });
});

describe("proposals in Telegram", () => {
  it("lets the owner decide an ordinary one", async () => {
    const t = await setup();
    t.approvals.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid: "1@g.us", text: "Ciao" }, previewText: "Ciao",
    });
    await t.say("/pending");
    expect(t.buttons().map((b) => b.text)).toEqual(["✅ Approve", "❌ Reject", "✏️ Edit"]);
    await t.tap(t.button("Approve"));
    expect(t.send).toHaveBeenCalledOnce();
  });

  it("sends or rewrites nothing an automation proposed, whichever button points at it", async () => {
    const t = await setup();
    const action = t.propose();
    // Even if it had come into a group with something else
    database.sqlite.prepare("UPDATE pending_actions SET group_id = 'grp_x'").run();
    const version = actionVersion(t.approvals.getAction(action.id)!).slice(0, 20);
    const saved = { payloadJson: action.payloadJson, previewText: action.previewText };
    const direct = ["act_ok", "rp_send", "rp_edit", "rp_restyle", "rp_orig", "cx_go", "cx_edit", "jobs:ok", "rp:ok"]
      .map((prefix) => `${prefix}:${action.id}:${version}`);
    for (const data of [...direct, "grp_all:grp_x"]) {
      await t.tap(data);
      await t.say("Another text"); // an edit that a button opened would take it
      expect(t.approvals.getAction(action.id), data).toMatchObject({ status: "pending", ...saved });
    }
    // These take some kinds from a group and dismiss the rest
    for (const data of ["grp_info:grp_x", "grp_codex:grp_x"]) await t.tap(data);
    expect(t.approvals.getAction(action.id)).toMatchObject({ status: "rejected", ...saved });
    expect(t.send).not.toHaveBeenCalled();
  });

  it("has no card for bills any more: an old button does nothing", async () => {
    const t = await setup();
    const action = t.propose();
    for (const verb of ["ok", "no", "show"]) await t.tap(`bl:${verb}:${action.id}:${actionVersion(action).slice(0, 20)}`);
    expect(t.shown()).toEqual([]);
    expect(t.approvals.getAction(action.id)?.status).toBe("pending");
    expect(t.send).not.toHaveBeenCalled();
    expect(service).not.toHaveProperty("sendBillApproval");
  });
});
