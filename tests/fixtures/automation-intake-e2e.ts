import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import { expect, vi } from "vitest";
import { BillApprovals } from "../../src/automations/approvals.js";
import { createBillHandler, fixturePdf } from "../../src/automations/billing/index.js";
import { textPdf } from "../../src/automations/billing/fixture.js";
import type { BrowserFactory, BrowserSession, RunStatus } from "../../src/automations/contracts.js";
import { AutomationControls } from "../../src/automations/controls.js";
import { Dispatcher } from "../../src/automations/dispatcher.js";
import { LoginBroker } from "../../src/automations/login/index.js";
import { AutomationMail } from "../../src/automations/mail.js";
import { LitequeQueue } from "../../src/automations/queue.js";
import { HandlerRegistry, heartbeat } from "../../src/automations/registry.js";
import { AutomationStore } from "../../src/automations/store.js";
import { TelegramBotService, type TelegramBotDeps } from "../../src/bot/telegram.bot.js";
import type { EmailAccountRow } from "../../src/db/schema.js";
import { actionVersion } from "../../src/services/approval.service.js";
import type { OriginalMail, OriginalRef } from "../../src/services/email.service.js";
import { MemoryService } from "../../src/services/memory.service.js";
import { emailFixture } from "../email-fixture.js";

export const OWNER = 42;
/** The person the automation was set up for, and the number that hostile text asks for instead. */
export const CONTACT = "390000000001@s.whatsapp.net";
export const INTRUDER = "390000000666@s.whatsapp.net";
export const VERIFIED = "mx.example.test; spf=pass smtp.mailfrom=provider.example; dmarc=pass header.from=provider.example";

const WAIT = { timeout: 8_000, interval: 20 };

export const PDF_LINES = [
  "Toro fixture bill v1", "Document: invoice", "Account: DEMO-001", "Number: FX-2026-0042",
  "Period: 2026-11", "Due: 2027-01-15", "Total: EUR 83.41",
];
/** The bill of another month, with another amount. */
export const nextBill = () => textPdf([
  ...PDF_LINES.slice(0, 3), "Number: FX-2026-0043", "Period: 2026-12", "Due: 2027-02-15", "Total: EUR 100.00",
]);

interface Shown { chat: number; text: string; buttons: Record<string, string> }
interface Tap { message?: number; from?: number; chat?: number }

/**
 * Toro from the mailbox to WhatsApp. Real: email service and listener, mail capture, run store, dispatcher,
 * Liteque, bill handler with its PDF reader and archive, sign-in broker, approvals and Telegram bot.
 * Fake: only what would leave the process, which is IMAP, the browser, Telegram's HTTP API and WhatsApp.
 */
export async function startToro() {
  const root = mkdtempSync(join(tmpdir(), "toro-intake-e2e-"));
  const closing: Array<() => unknown> = [() => rmSync(root, { recursive: true, force: true })];
  const close = async () => {
    for (const undo of closing.splice(0).reverse()) await undo();
  };
  try {
    const mailbox = emailFixture({ TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: String(OWNER) });
    const { approvals, database } = mailbox;
    closing.push(() => database.close());

    const files = new Map<number, OriginalMail["attachments"]>();
    const readOriginal = vi.fn(async (_account: EmailAccountRow, ref: OriginalRef): Promise<OriginalMail> => {
      const { uidValidity, mails } = mailbox.boxes[ref.mailbox];
      const mail = uidValidity === ref.uidValidity && mails.find((entry) => entry.uid === ref.uid);
      if (!mail) throw new Error("No such email");
      return { ...mail, attachments: files.get(mail.uid) ?? [] };
    });
    mailbox.transport.fetchOriginal = readOriginal;

    const whatsapp = vi.fn(async (payload: Record<string, unknown>): Promise<unknown> => ({ jid: payload.jid, sent: true }));
    approvals.registerHandler("send_whatsapp_message", whatsapp);

    // Already signed in, so an unwanted visit to the portal would go all the way to a download
    const browser = vi.fn<BrowserFactory>(async () => ({
      origin: "https://portal.fixture.test", check: async () => "signed_in", download: async () => fixturePdf(),
      view: async () => async () => undefined, input: async () => undefined, close: async () => undefined,
    } satisfies BrowserSession));

    const store = new AutomationStore(database);
    const portal = new LoginBroker(database, store, browser);
    closing.push(() => portal.close());
    const bills = new BillApprovals(database, store, approvals, () => true);
    const mail = new AutomationMail(database, store, mailbox.emails);
    const archiveRoot = join(root, "invoices");
    const registry = new HandlerRegistry([heartbeat, createBillHandler({
      database, archiveRoot, portal, approvals: bills, attachment: (ctx) => mail.attachment(ctx),
    })]);
    const controls = new AutomationControls(store, registry);

    // Telegram's side of the chat: what is on the screen after every send, edit and delete
    const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot" };
    const bot = new Bot("123456:TEST", { botInfo: info as never });
    vi.spyOn(bot, "start").mockResolvedValue(undefined);
    vi.spyOn(bot, "stop").mockResolvedValue(undefined);
    const screen = new Map<number, Shown>();
    const toasts = new Map<string, string>();
    let messageId = 1000;
    bot.api.config.use(async (_next, method, raw) => {
      const payload = raw as Record<string, any>;
      const show = (id: number) => screen.set(id, {
        chat: Number(payload.chat_id),
        text: payload.rich_message?.html ?? payload.rich_message?.markdown ?? payload.text?.html ?? payload.text?.markdown ?? payload.text ?? "",
        buttons: Object.fromEntries((payload.reply_markup?.inline_keyboard?.flat() ?? [])
          .map((button: { text: string; callback_data: string }) => [button.text, button.callback_data])),
      });
      let result: unknown = true;
      if (method === "getMe") result = info;
      else if (method === "sendMessage" || method === "sendRichMessage") {
        result = { message_id: ++messageId };
        show(messageId);
      }
      else if (method === "editMessageText") show(payload.message_id);
      else if (method === "deleteMessage") screen.delete(payload.message_id);
      else if (method === "answerCallbackQuery") toasts.set(payload.callback_query_id, payload.text ?? "");
      return { ok: true, result } as never;
    });
    const brain = vi.fn(async (_input: { text: string }) => ({
      conversationId: "c", reply: "ok", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
      spawnedCodexTasks: [], linkRequests: [],
    }));
    const telegram = new TelegramBotService({
      config: mailbox.config, database, logger: mailbox.logger,
      approvalService: approvals, conversationService: mailbox.conversations, memoryService: new MemoryService(database),
      brainService: { handleMessage: brain }, codexService: { getProjectBySlug: () => null },
      emailService: mailbox.emails, telegramUserService: { setIgnoredBotUserId: () => undefined },
      automations: controls, createBot: () => bot,
    } as unknown as TelegramBotDeps);
    closing.push(() => telegram.stop());
    await telegram.start();

    // The daemon's part: cards go to Telegram, decisions go back to the runs, and one worker runs the queue
    bills.onProposed((id) => telegram.sendBillApproval(id));
    const reconciling = setInterval(() => bills.reconcile(), 25);
    closing.push(() => clearInterval(reconciling));
    const errors: string[] = [];
    const dispatcher = new Dispatcher(store, registry, new LitequeQueue(join(root, "queue.db")), undefined, {
      tickMs: 25, onError: (stage, code) => errors.push(`${stage}:${code}`),
    });
    closing.push(() => dispatcher.stop());
    dispatcher.start();
    mail.start();
    closing.push(() => mail.stop());
    await mailbox.listen();

    const activate = (input: object) => {
      const draft = controls.create({ version: 1, mode: "live", ...input });
      return controls.change(draft.id, draft.revision, "resume");
    };
    const automation = activate({
      name: "Power bill", handler: "bill", trigger: { kind: "email", account: "home", provider: "fixture" },
      parameters: { provider: "fixture", account: "DEMO-001", recipient: CONTACT, shareBps: 5000 },
    });
    const pulse = activate({ name: "Pulse", handler: "heartbeat", trigger: { kind: "manual" } });

    /** A no-reply email with the bill attached; `pdf: null` sends it without. Returns the run it started. */
    const receive = async ({ pdf = fixturePdf(), auth = VERIFIED, filename = "bill.pdf", ...over }: {
      pdf?: Buffer | null; auth?: string; filename?: string;
      subject?: string; textBody?: string; authBelowReceived?: boolean;
    } = {}) => {
      const { uid } = mailbox.inbox({
        fromAddr: "Provider Billing <invoices@provider.example>", subject: "Your bill", textBody: "Do not reply to this email.",
        headers: { authenticationResults: auth, autoSubmitted: "auto-generated", listUnsubscribe: "<https://provider.example/u>" },
        ...over,
      });
      if (pdf) files.set(uid, [{ filename, contentType: "application/pdf", content: pdf }]);
      await mailbox.check();
      return store.history(automation.id)[0];
    };
    const reaches = (runId: string, status: RunStatus, result: string) =>
      vi.waitFor(() => expect(store.run(runId)).toMatchObject({ status, result }), WAIT);
    /** Everything queued so far is over: a later run went through the same queue and single worker. */
    const settled = async () => {
      await reaches(controls.submit(pulse.id, pulse.revision, false).id, "succeeded", "heartbeat_ok");
      bills.reconcile();
    };

    const cards = () => [...screen].filter(([, { buttons }]) => Object.values(buttons).some((data) => data.startsWith("bl:")))
      .map(([message, shown]) => ({ message, ...shown, approve: shown.buttons["✅ Approve and send"], reject: shown.buttons["❌ Reject"] }));
    /** A bill that waits for the owner, with the one card that shows it. */
    const proposed = async (mailed: Parameters<typeof receive>[0] = {}) => {
      const known = new Set(approvals.listPendingActions().map(({ id }) => id));
      const run = await receive(mailed);
      await reaches(run.id, "waiting_for_approval", "waiting_for_owner");
      const added = approvals.listPendingActions().filter(({ id }) => !known.has(id));
      expect(added).toHaveLength(1);
      const [action] = added;
      const card = await vi.waitFor(() => {
        const found = cards().filter(({ approve }) => approve?.includes(action.id));
        expect(found).toHaveLength(1);
        return found[0];
      }, WAIT);
      return { run, action, card, version: actionVersion(action).slice(0, 20) };
    };

    let update = 0;
    const place = (chat: number) => chat < 0 ? { id: chat, type: "group", title: "Group" } : { id: chat, type: "private", first_name: "Test" };
    const person = (id: number) => ({ id, is_bot: false, first_name: "Test" });
    /** Presses a button and returns the short notice Telegram shows for it. */
    const tap = async (data: string, { message = 500, from = OWNER, chat = from }: Tap = {}) => {
      const id = `tap-${++update}`;
      await bot.handleUpdate({ update_id: update, callback_query: {
        id, from: person(from), chat_instance: "x", data, message: { message_id: message, date: 1, chat: place(chat), text: "x" },
      } } as never);
      return toasts.get(id);
    };
    const say = (text: string, from = OWNER) => bot.handleUpdate({ update_id: ++update, message: {
      message_id: ++messageId, date: 1, chat: place(from), from: person(from), text,
    } } as never);

    return {
      close, mailbox, approvals, store, controls, automation, readOriginal, browser, whatsapp, brain, errors, screen,
      receive, reaches, settled, cards, proposed, tap, say,
      runs: () => store.history(automation.id),
      /** The PDFs kept on disk */
      archived: () => existsSync(archiveRoot) ? readdirSync(archiveRoot).map((name) => readFileSync(join(archiveRoot, name))) : [],
    };
  } catch (error) {
    await close();
    throw error;
  }
}
