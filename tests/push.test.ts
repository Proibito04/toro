import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerNotificationRoutes } from "../src/api/mobile-notifications.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { FirebaseClient, loadFirebaseSetup, type FirebaseMessage } from "../src/services/firebase.js";
import { MemoryService } from "../src/services/memory.service.js";
import { listPhoneItems } from "../src/services/phone-notifications.js";
import { PushDeviceStore, PushService } from "../src/services/push.service.js";
import { createLogger } from "../src/utils/logger.js";

const DAY = Date.parse("2026-12-23T12:00:00+01:00");
const NIGHT = Date.parse("2026-12-23T23:30:00+01:00");
const MORNING = Date.parse("2026-12-24T08:31:00+01:00");
const APP = { projectId: "toro-test", appId: "1:42:android:abc", apiKey: "test-api-key", senderId: "42" };

const cleanup: Array<() => void | Promise<void>> = [];
beforeEach(() => void vi.useFakeTimers({ now: DAY, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] }));
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
});

function fixture() {
  const database = createDatabase(":memory:");
  cleanup.push(() => database.close());
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TZ: "Europe/Rome", ATTENTION_QUIET_HOURS: "22:30-08:30" });
  const logger = createLogger("silent");
  const conversationService = new ConversationService(database);
  const approvalService = new ApprovalService(database);
  const memoryService = new MemoryService(database);
  const attentionService = new AttentionService(config, database, conversationService, {} as AiProvider, logger);
  const sources = { attentionService, approvalService, reminders: memoryService.reminders };
  const devices = new PushDeviceStore(database);
  const send = vi.fn(async (_token: string, _message: FirebaseMessage): Promise<"sent" | "gone"> => "sent");
  const push = new PushService(APP, { send }, devices, sources, logger);
  cleanup.push(() => push.stop());

  const alert = (name: string, priority: "urgent" | "normal" = "urgent") => {
    const conversation = conversationService.getOrCreateConversation({
      title: name, source: "whatsapp", externalId: `${name}@test`, chatType: "dm",
    });
    const { message } = conversationService.appendMessage({
      conversationId: conversation.id, content: "Ci sei?", role: "member", senderName: name,
    });
    return { conversation, message, id: attentionService.trackNotified({ conversation, message, summary: "Chiede se ci sei", priority })! };
  };
  const propose = (groupId?: string) => approvalService.createPendingAction({
    groupId, actionType: "save_memory", payload: { title: "Taglia", content: "M" }, previewText: "Taglia M",
  });
  const dueReminder = (title: string) => {
    const row = memoryService.reminders.create({ title, dueAt: new Date(Date.now() - 1000).toISOString() });
    return memoryService.reminders.markNotified(row.id)!;
  };
  const keys = () => listPhoneItems(sources).map((item) => item.key);
  const deps = { config, logger, database, conversationService, approvalService, memoryService, attentionService,
    codexService: { getProjectById: () => null }, pushService: push } as unknown as ApiServerDeps;
  return { ...sources, push, send, devices, alert, propose, dueReminder, keys, deps };
}

describe("What the phone shows", () => {
  it("lists every urgent alert, due reminder and proposal, and leaves out normal alerts", () => {
    const { alert, propose, dueReminder, keys, reminders } = fixture();
    const anna = alert("Anna");
    const luca = alert("Luca");
    alert("Gruppo", "normal");
    const reminder = dueReminder("Chiama il dentista");
    reminders.create({ title: "Senza scadenza" });
    const action = propose();
    expect(keys()).toEqual([
      `alert:${anna.id}`, `alert:${luca.id}`, `reminder:${reminder.id}:${reminder.notifiedAt}`, `decision:${action.id}`,
    ]);
  });

  it("counts proposals made together once and hides the draft of a listed alert", () => {
    const { alert, propose, keys, approvalService } = fixture();
    const { id, message } = alert("Anna");
    approvalService.linkAlertDraft(message.id, propose().id);
    propose("grp_1");
    propose("grp_1");
    expect(keys()).toEqual([`alert:${id}`, "decision:grp_1"]);
  });

  it("drops an item as soon as it is handled", () => {
    const { alert, dueReminder, keys, attentionService, reminders } = fixture();
    const { id } = alert("Anna");
    const reminder = dueReminder("Chiama il dentista");
    attentionService.dismiss(id);
    reminders.complete(reminder.id);
    expect(keys()).toEqual([]);
  });

  it("does not ring for alerts and proposals during quiet hours, but does for a reminder", () => {
    vi.setSystemTime(NIGHT);
    const f = fixture();
    f.alert("Anna");
    f.propose();
    f.dueReminder("Prendi la medicina");
    expect(listPhoneItems(f).map(({ kind, ring }) => [kind, ring])).toEqual([["alert", false], ["reminder", true], ["decision", false]]);
  });

  it("does not ring for a reminder that came due long ago", () => {
    const f = fixture();
    f.dueReminder("Vecchio");
    vi.setSystemTime(DAY + 13 * 60 * 60_000);
    expect(listPhoneItems(f)).toMatchObject([{ kind: "reminder", ring: false }]);
  });

  it("wakes once for login, omits private fields and removes resolved requests", async () => {
    const f = fixture();
    const app = Fastify();
    cleanup.push(() => app.close());
    let pending = [{ runId: "run_1", origin: "private", maskedAccount: "hidden" }];
    const logins = { list: () => pending, onChange: () => () => {} };
    registerNotificationRoutes(app, { ...f.deps, logins });
    const push = new PushService(APP, { send: f.send }, f.devices, { ...f, logins }, createLogger("silent"));
    f.devices.add("test");
    const list = async () => (await app.inject({ method: "GET", url: "/api/mobile/notifications" })).json().items;
    expect(await list()).toEqual([{
      key: "login:run_1", id: "run_1", kind: "login", ring: true,
      title: "Accesso richiesto", body: "Apri Toro per continuare.",
    }]);
    await push.check();
    await push.check();
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][1].data).toEqual({ type: "sync", news: "1" });
    pending = [];
    await push.check();
    expect(f.send.mock.calls[1][1].data).toEqual({ type: "sync" });
    expect(await list()).toEqual([]);
  });

  it("gives the app the text of each notification", async () => {
    const f = fixture();
    const app = Fastify();
    cleanup.push(() => app.close());
    registerNotificationRoutes(app, f.deps);
    const { id } = f.alert("Anna");
    f.dueReminder("Chiama il dentista");
    f.propose();
    const { items } = (await app.inject({ method: "GET", url: "/api/mobile/notifications" })).json();
    expect(items).toMatchObject([
      { key: `alert:${id}`, kind: "alert", id, title: "Anna · WhatsApp", body: "Chiede se ci sei" },
      { kind: "reminder", title: "Chiama il dentista" },
      { kind: "decision", actionType: "save_memory", body: "Taglia\nM" },
    ]);
  });
});

describe("Push to the Android app", () => {
  const news = expect.objectContaining({ urgent: true, data: { type: "sync", news: "1" } });
  const handled = expect.objectContaining({ urgent: false, data: { type: "sync" } });

  it("wakes the phone about a second after something new, once for changes that arrive together", async () => {
    const { push, send, devices, alert, propose } = fixture();
    devices.add("phone");
    push.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).not.toHaveBeenCalled();
    alert("Anna");
    alert("Luca");
    propose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send.mock.calls).toEqual([["phone", news]]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never sends the content of a message", async () => {
    const { push, send, devices, alert } = fixture();
    devices.add("phone");
    alert("Anna");
    await push.check();
    expect(JSON.stringify(send.mock.calls[0][1])).not.toMatch(/Anna|Chiede|Ci sei/);
  });

  it("asks quietly to remove a notification once the item is handled", async () => {
    const { push, send, devices, alert, attentionService } = fixture();
    devices.add("phone");
    const { id } = alert("Anna");
    await push.check();
    attentionService.dismiss(id);
    await push.check();
    expect(send.mock.calls.map(([, message]) => message)).toEqual([news, handled]);
  });

  it("rings again when a snoozed alert comes back", async () => {
    const { push, send, devices, alert, attentionService } = fixture();
    devices.add("phone");
    const { id } = alert("Anna");
    await push.check();
    attentionService.snooze(id, new Date(DAY + 60 * 60_000).toISOString());
    await push.check();
    attentionService.unsnooze(id);
    await push.check();
    expect(send.mock.calls.map(([, message]) => message.urgent)).toEqual([true, false, true]);
  });

  it("holds the night's alerts until quiet hours end", async () => {
    vi.setSystemTime(NIGHT);
    const { push, send, devices, alert } = fixture();
    devices.add("phone");
    alert("Anna");
    await push.check();
    expect(send).not.toHaveBeenCalled();
    vi.setSystemTime(MORNING);
    await push.check();
    expect(send.mock.calls).toEqual([["phone", news]]);
  });

  it("tries again after a failure and forgets a phone that is gone", async () => {
    const { push, send, devices, alert } = fixture();
    devices.add("old");
    devices.add("phone");
    alert("Anna");
    let offline = true;
    send.mockImplementation(async (token) => {
      if (token === "old") return "gone";
      if (offline) throw new Error("offline");
      return "sent";
    });
    await push.check();
    expect(devices.list()).toEqual(["phone"]);
    offline = false;
    await push.check();
    await push.check();
    expect(send.mock.calls.map(([token]) => token)).toEqual(["old", "phone", "phone"]);
  });

  it("gives the app its Firebase settings and registers the phone", async () => {
    const { deps, devices } = fixture();
    vi.useRealTimers();
    const app = Fastify();
    cleanup.push(() => app.close());
    registerNotificationRoutes(app, deps);
    expect((await app.inject({ method: "GET", url: "/api/mobile/push" })).json()).toEqual({ firebase: APP });
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: "POST", url: "/api/mobile/push/devices", payload: { token: "phone" } });
      expect(res.statusCode).toBe(200);
    }
    expect(devices.list()).toEqual(["phone"]);
  });

  it("tells the app when push is not set up", async () => {
    const { deps } = fixture();
    vi.useRealTimers();
    const app = Fastify();
    cleanup.push(() => app.close());
    registerNotificationRoutes(app, { ...deps, pushService: undefined });
    expect((await app.inject({ method: "GET", url: "/api/mobile/push" })).json()).toEqual({ firebase: null });
    expect((await app.inject({ method: "POST", url: "/api/mobile/push/devices", payload: { token: "x" } })).statusCode).toBe(503);
  });
});

describe("Firebase", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = {
    type: "service_account", project_id: APP.projectId, client_email: "toro@toro-test.test",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
  const googleServices = (packageName = "it.toro.app") => ({
    project_info: { project_number: APP.senderId, project_id: APP.projectId },
    client: [{
      client_info: { mobilesdk_app_id: APP.appId, android_client_info: { package_name: packageName } },
      api_key: [{ current_key: APP.apiKey }],
    }],
  });
  const folder = (files: Record<string, unknown>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-firebase-"));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
    return dir;
  };
  const setup = { app: APP, clientEmail: account.client_email, privateKey: String(account.private_key) };
  const message: FirebaseMessage = { data: { type: "sync", news: "1" }, urgent: true, collapseKey: "news" };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("recognises the two files by content and says what is missing", () => {
    expect(loadFirebaseSetup(folder({ "a.json": account, "google-services.json": googleServices() }))).toEqual({ setup });
    expect(loadFirebaseSetup("/nonexistent")).toMatchObject({ problem: expect.stringContaining("no Firebase files") });
    expect(loadFirebaseSetup(folder({ "g.json": googleServices() }))).toMatchObject({ problem: expect.stringContaining("service account key") });
    expect(loadFirebaseSetup(folder({ "a.json": account, "g.json": googleServices("com.example") })))
      .toMatchObject({ problem: expect.stringContaining("google-services.json") });
    expect(loadFirebaseSetup(folder({ "a.json": { ...account, project_id: "other" }, "g.json": googleServices() })))
      .toMatchObject({ problem: expect.stringContaining("two Firebase projects") });
  });

  it("signs in with the service account once and sends a high-priority data message", async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      String(url).includes("oauth2") ? json({ access_token: "access", expires_in: 3600 }) : json({ name: "ok" }));
    const client = new FirebaseClient(setup, fetchFn as typeof fetch);
    expect(await client.send("phone", message)).toBe("sent");
    expect(await client.send("phone", message)).toBe("sent");
    expect(fetchFn).toHaveBeenCalledTimes(3);

    const assertion = new URLSearchParams(String(fetchFn.mock.calls[0][1]!.body)).get("assertion")!;
    const [header, claims, signature] = assertion.split(".");
    expect(crypto.verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    const [url, init] = fetchFn.mock.calls[1];
    expect(url).toBe("https://fcm.googleapis.com/v1/projects/toro-test/messages:send");
    expect(init!.headers).toMatchObject({ authorization: "Bearer access" });
    expect(JSON.parse(String(init!.body))).toEqual({
      message: { token: "phone", data: message.data, android: { priority: "HIGH", ttl: "86400s", collapse_key: "news" } },
    });
  });

  it("tells a phone that is gone from a temporary error", async () => {
    let reply = json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, 404);
    const client = new FirebaseClient(setup, (async (url: string) =>
      url.includes("oauth2") ? json({ access_token: "access", expires_in: 3600 }) : reply) as unknown as typeof fetch);
    expect(await client.send("phone", message)).toBe("gone");
    reply = json({ error: { status: "UNAVAILABLE" } }, 503);
    await expect(client.send("phone", message)).rejects.toThrow("503");
  });
});
