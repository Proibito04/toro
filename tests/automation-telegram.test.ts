import { Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Automation, Controls, Definition, Run, RunStatus } from "../src/automations/contracts.js";
import { AutomationBoardController } from "../src/bot/automation-board.js";
import type { BillApprovals } from "../src/bot/bill-card.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { newId } from "../src/utils/ids.js";
import { createLogger } from "../src/utils/logger.js";

type Call = { method: string; payload: Record<string, any> };
type Button = { text: string; callback_data: string };
const OWNER = 42;
const NEXT = ["2027-03-27T08:00:00.000Z", "2027-03-28T07:00:00.000Z", "2027-03-29T07:00:00.000Z"];

const cron = (over: Partial<Definition> = {}): Definition => ({
  name: "Daily check", handler: "heartbeat", version: 1, mode: "preview", parameters: {},
  trigger: { kind: "cron", expression: "0 9 * * *", timezone: "Europe/Rome", misfire: "once" }, ...over,
});
const bill = (over: Partial<Definition> = {}): Definition => cron({
  name: "Power bill", handler: "bill", mode: "live", trigger: { kind: "manual" },
  parameters: { provider: "fixture", account: "home", recipient: "39333@s.whatsapp.net", shareBps: 5000 }, ...over,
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
    if (!["heartbeat", "bill"].includes(def.handler)) throw new Error("Unknown automation handler version");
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

async function setup(options: { owner?: string; automations?: boolean; bills?: boolean } = {}) {
  const { owner = String(OWNER), automations = true, bills = true } = options;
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
  const billIds = new Set<string>();
  // The real one claims a bill that approveAction refuses, so the id is an ordinary one while it is claimed
  const approveBill = vi.fn((id: string, version: string) => {
    billIds.delete(id);
    const result = approvals.approveAction(id, version);
    billIds.add(id);
    return result;
  });
  if (bills) Object.assign(approvals, { isBill: (id: string) => billIds.has(id), approveBill } satisfies BillApprovals);
  const send = vi.fn(async (): Promise<unknown> => ({ ok: true }));
  approvals.registerHandler("send_whatsapp_message", send);

  const { controls, addRun } = fakeControls();
  const brain = vi.fn(async (_input: { text: string }) => ({
    conversationId: "c", reply: "ok", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
    spawnedCodexTasks: [], linkRequests: [],
  }));
  service = new TelegramBotService({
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
  } as unknown as TelegramBotDeps);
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
  const propose = (over: { text?: string } = {}) => {
    const action = approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      payload: { jid: "39333@s.whatsapp.net", text: over.text ?? "La tua parte è EUR 41.70 <di 83.41>" },
      previewText: `Provider: fixture\nPeriod: 2026-11\nTotal: EUR 83.41\nShare: EUR 41.70\n"${over.text ?? "La tua parte è EUR 41.70 <di 83.41>"}"`,
    });
    billIds.add(action.id);
    return action;
  };
  return { approvals, approveBill, send, controls, addRun, brain, calls, say, tap, screen, buttons, button, toast, propose, shown };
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
    expect(t.screen()).toContain("heartbeat");
    expect(t.screen()).toContain("shareBps");
    await t.say("{ nope");
    expect(t.screen()).toContain("Correct the JSON");
    await t.say(JSON.stringify(bill()));
    expect(t.controls.create).toHaveBeenCalledExactlyOnceWith(bill());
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
    const { id } = t.controls.create(bill({ mode: "preview" }));
    t.controls.change(id, 1, "resume");
    await t.tap(`au:e:${id}:1`);
    expect(t.screen()).toContain("&quot;shareBps&quot;: 5000");
    await t.say(JSON.stringify(bill({ parameters: { ...bill().parameters, recipient: "other@s.whatsapp.net", shareBps: 6000 } })));
    expect(t.controls.update).toHaveBeenCalledOnce();
    expect(t.screen()).toContain("Mode: 🧪 Preview → 🔴 Live");
    expect(t.screen()).toContain("recipient: 39333@s.whatsapp.net → other@s.whatsapp.net");
    expect(t.screen()).toContain("shareBps: 50% (5000 bps) → 60% (6000 bps)");
    expect(t.screen()).toContain("⏸ Paused · revision 2");

    await t.tap(`au:e:${id}:1`);
    expect(t.toast()).toContain("The automation changed");
    await t.say(`/automations update ${id} 1 ${JSON.stringify(bill())}`);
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

  it("previews freely, but runs live only when active and after a single-use confirmation", async () => {
    const t = await setup();
    const { id } = t.controls.create(bill());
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
    const { id } = t.controls.create(bill());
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
    const { id } = t.controls.create(bill());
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

describe("bill shares in Telegram", () => {
  const tracked = (id: string) =>
    database.sqlite.prepare("SELECT message_id FROM action_cards WHERE action_id = ?").pluck().get(id) as number | undefined;

  it("shows the owner the exact stored bill with only Approve and Reject", async () => {
    const t = await setup();
    const action = t.propose();
    t.calls.length = 0;
    await service.sendBillApproval(action.id);
    expect(t.shown()).toHaveLength(1);
    expect(t.shown()[0]!.payload.chat_id).toBe(String(OWNER));
    for (const part of ["fixture", "2026-11", "EUR 83.41", "EUR 41.70", "39333@s.whatsapp.net", "&lt;di 83.41&gt;"]) {
      expect(t.screen()).toContain(part);
    }
    expect(t.screen().split("La tua parte")).toHaveLength(2); // the message once, not also in the summary
    expect(t.screen()).not.toMatch(/reply naturally/i);
    expect(t.buttons().map((b) => b.text)).toEqual(["✅ Approve and send", "❌ Reject"]);
    for (const { callback_data } of t.buttons()) expect(Buffer.byteLength(callback_data)).toBeLessThanOrEqual(64);
    expect(tracked(action.id)).toBeGreaterThan(0);

    t.calls.length = 0;
    const other = t.approvals.createPendingAction({ actionType: "save_memory", payload: {}, previewText: "x" });
    await service.sendBillApproval(other.id);
    await service.sendBillApproval("act_missing");
    t.approvals.rejectAction(action.id);
    await service.sendBillApproval(action.id);
    expect(t.shown()).toEqual([]);
  });

  it("needs the configured owner", async () => {
    const t = await setup({ owner: "" });
    const action = t.propose();
    await t.say("/pending");
    expect(t.screen()).toContain("set TELEGRAM_OWNER_CHAT_ID");
    expect(t.buttons()).toEqual([]);
    t.calls.length = 0;
    await expect(service.sendBillApproval(action.id)).rejects.toThrow("TELEGRAM_OWNER_CHAT_ID"); // so it is tried again
    expect(t.calls).toEqual([]);
    await t.tap(`bl:ok:${action.id}:${actionVersion(action).slice(0, 20)}`);
    expect(t.toast()).toBe("Not available");
    expect(t.approveBill).not.toHaveBeenCalled();
  });

  it("sends once for the version on the card, however often it is tapped", async () => {
    const t = await setup();
    const action = t.propose();
    await service.sendBillApproval(action.id);
    const card = tracked(action.id)!;
    const ok = t.button("Approve");
    const no = t.button("Reject");
    await t.tap(ok, card);
    expect(t.approveBill).toHaveBeenCalledExactlyOnceWith(action.id, actionVersion(action));
    expect(t.screen()).toContain("Approved and sent");
    expect(t.buttons()).toEqual([]);
    await t.tap(ok, card);
    await t.tap(no, card);
    expect(t.toast()).toBe("Already executed");
    expect(t.send).toHaveBeenCalledOnce();
    expect(t.approvals.getAction(action.id)?.status).toBe("executed");
    expect(tracked(action.id)).toBeUndefined();
  });

  it("refuses both decisions when the bill changed, and shows the new version", async () => {
    const t = await setup();
    const action = t.propose();
    await service.sendBillApproval(action.id);
    const card = tracked(action.id)!;
    const stale = [t.button("Approve"), t.button("Reject")];
    database.sqlite.prepare("UPDATE pending_actions SET payload_json = ?, preview_text = ? WHERE id = ?")
      .run(JSON.stringify({ jid: "39333@s.whatsapp.net", text: "EUR 50.00" }), "Share: EUR 50.00", action.id);
    for (const data of [...stale, `bl:ok:${action.id}`, `bl:ok:${action.id}:x`]) {
      await t.tap(data, card);
      expect(t.toast()).toContain("changed");
      expect(t.screen()).toContain("EUR 50.00");
    }
    expect(t.approveBill).not.toHaveBeenCalled();
    expect(t.approvals.getAction(action.id)?.status).toBe("pending");
    expect(tracked(action.id)).toBe(card);
    await t.tap(t.button("Reject"), card);
    expect(t.screen()).toContain("Rejected.");
    expect(t.approvals.getAction(action.id)?.status).toBe("rejected");
    expect(t.send).not.toHaveBeenCalled();
  });

  it("does not claim an outcome it does not know, and never offers a second send", async () => {
    const t = await setup();
    const action = t.propose();
    t.send.mockRejectedValueOnce(new Error("socket closed"));
    await service.sendBillApproval(action.id);
    const ok = t.button("Approve");
    await t.tap(ok);
    expect(t.screen()).toContain("socket closed");
    expect(t.screen()).toContain("not confirmed");
    expect(t.buttons()).toEqual([]);
    await t.tap(ok);
    expect(t.send).toHaveBeenCalledOnce();

    const refused = t.propose({ text: "EUR 10.00" });
    t.approveBill.mockResolvedValueOnce({ action: refused, executed: false, error: "The automation changed" });
    await service.sendBillApproval(refused.id);
    const card = tracked(refused.id)!;
    await t.tap(t.buttons().at(-2)!.callback_data, card);
    expect(tracked(refused.id)).toBe(card);
    expect(t.screen()).toContain("The automation changed");
    expect(t.approvals.getAction(refused.id)?.status).toBe("pending");
  });

  it("cannot be decided or rewritten with the buttons of ordinary proposals", async () => {
    const t = await setup();
    const action = t.propose();
    const note = t.approvals.createPendingAction({ actionType: "save_memory", payload: {}, previewText: "x" });
    const group = t.approvals.assignGroupToActions([action.id, note.id]);
    const version = actionVersion(t.approvals.getAction(action.id)!).slice(0, 20);
    const direct = ["act_ok", "act_no", "rp_send", "rp_edit", "rp_restyle", "rp_orig", "cx_go", "cx_edit", "gpt"]
      .map((prefix) => `${prefix}:${action.id}:${version}`);
    const grouped = ["grp_all", "grp_info", "grp_codex", "grp_no"].map((prefix) => `${prefix}:${group}`);
    for (const data of [...direct, ...grouped, `jobs:ok:${action.id}:${version}`, `jobs:no:${action.id}`, `rp:ok:${action.id}`]) {
      await t.tap(data);
      expect(t.toast(), data).toContain("own card");
      expect(t.buttons().map((b) => b.text), data).toEqual(["✅ Approve and send", "❌ Reject"]);
    }
    await t.say("EUR 1.00"); // no edit is waiting for a text
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledOnce());
    expect(t.approvals.getAction(action.id)).toMatchObject({ status: "pending", payloadJson: action.payloadJson });
    expect(t.approvals.getAction(note.id)?.status).toBe("pending");
    expect(t.send).not.toHaveBeenCalled();
  });

  it("opens its card from /pending and /jobs, and goes away once it is decided elsewhere", async () => {
    const t = await setup();
    const action = t.propose();
    await t.say("/jobs");
    expect(t.screen()).toContain("Toro activity");
    expect(JSON.stringify(t.buttons())).not.toContain("jobs:ok");
    await t.tap(t.button("Review bill share"));
    expect(t.button("Approve")).toContain(`bl:ok:${action.id}`);
    await t.say("/pending");
    expect(t.buttons().map((b) => b.text)).toEqual(["✅ Approve and send", "❌ Reject"]);
    const card = tracked(action.id)!;
    t.approvals.rejectAction(action.id);
    await vi.waitFor(
      () => expect(t.calls.some((c) => c.method === "deleteMessage" && c.payload.message_id === card)).toBe(true),
      { timeout: 3000 }
    );
  });

  it("leaves ordinary proposals as they are, also without bill support in the service", async () => {
    for (const bills of [true, false]) {
      const t = await setup({ bills });
      const reply = t.approvals.createPendingAction({
        actionType: "send_whatsapp_message", payload: { jid: "1@g.us", text: "Ciao" }, previewText: "Ciao",
      });
      await t.say("/pending");
      expect(t.buttons().map((b) => b.text)).toEqual(["✅ Approve", "❌ Reject", "✏️ Edit"]);
      await service.sendBillApproval(reply.id);
      await t.tap(t.button("Approve"));
      expect(t.send).toHaveBeenCalledOnce();
      await service.stop();
    }
  });
});
