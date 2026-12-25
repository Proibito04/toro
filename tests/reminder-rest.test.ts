import os from "node:os";
import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { goals } from "../src/db/schema.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ReminderListCatalog } from "../src/services/reminder-lists.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

/**
 * The exact reminder requests of the dashboard and the Android app, with full responses (V4).
 * Written before the migration to operations: an installed app keeps sending these.
 * The callers are listed in docs/reminders-migration.md.
 */

const KEY = "secret-key";
const ANNA = { id: "/book/anna.vcf", fullName: "Anna Bianchi", organization: "", phones: [{ value: "+39 347 1112233", types: [] }] };
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

let database: ToroDatabase;
let t: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: KEY });
  const logger = createLogger("silent");
  const senders = new SenderContactService(database, { allContacts: async () => [ANNA] as never }, logger);
  await senders.refresh();
  const conversationService = new ConversationService(database, senders);
  const memoryService = new MemoryService(database, senders);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const reminderLists = new ReminderListCatalog(memoryService.reminders);
  const services = { conversationService, memoryService, emailService, codexService, approvalService, reminderLists };
  const app = createApiServer(withOperations({
    ...services, config, logger, toolRegistry: new ToolRegistry(withOperations(services)), aiProvider: {} as never, brainService: {} as never,
  }));
  const project = codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
  const goal = memoryService.createGoal({ title: "Move house" });
  const send = async (method: InjectOptions["method"], url: string, payload?: object | string) => {
    const res = await app.inject({
      method, url, headers: { authorization: `Bearer ${KEY}`, ...(payload !== undefined && { "content-type": "application/json" }) },
      ...(payload !== undefined && { payload }),
    });
    return { status: res.statusCode, body: res.json() };
  };
  return { app, send, project, goal, reminders: memoryService.reminders, conversations: conversationService };
}

beforeEach(async () => {
  database = createDatabase(":memory:");
  t = await setup();
});
afterEach(async () => {
  await t.app.close();
  database.close();
});

/** Every field of a reminder. An extra or missing one fails toEqual. */
const row = (fields: object) => ({
  id: expect.stringMatching(/^rem_/), title: "Pay rent", notes: "", dueAt: null, status: "pending", recurrence: "none",
  categories: [], listSlug: null, projectId: null, goalId: null, source: "api", sourceLabel: null,
  sourceConversationId: null, sourceMessageId: null, contactId: null, notifiedAt: null, completedAt: null,
  taskHref: null, taskEtag: null, taskSyncedHash: null, createdAt: ISO, updatedAt: ISO, ...fields,
});

describe("dashboard", () => {
  it("creates and edits a reminder with the planner form", async () => {
    const form = {
      notes: "", recurrence: "none", categories: [], dueAt: null, title: "Pay rent", projectSlug: null,
    };
    expect(await t.send("POST", "/api/reminders", form)).toEqual({ status: 201, body: row({}) });

    const full = {
      notes: "bank", recurrence: "monthly", categories: ["Home", "home"], goalId: t.goal.id,
      dueAt: "2030-02-01T09:00:00.000Z", title: "Pay rent", projectSlug: "demo",
    };
    const saved = {
      notes: "bank", recurrence: "monthly", categories: ["Demo", "Home"], listSlug: "project-demo",
      dueAt: "2030-02-01T09:00:00.000Z", projectId: t.project.id, goalId: t.goal.id,
    };
    const created = await t.send("POST", "/api/reminders", full);
    expect(created).toEqual({ status: 201, body: row(saved) });
    const url = `/api/reminders/${created.body.id}`;
    expect(await t.send("GET", url)).toEqual({ status: 200, body: created.body });

    // The edit form has no goal, so the goal stays
    const edited = await t.send("PATCH", url, { ...form, title: "Pay the rent", categories: ["Home"] });
    expect(edited).toEqual({
      status: 200,
      body: row({ id: created.body.id, title: "Pay the rent", categories: ["Home"], listSlug: "home", goalId: t.goal.id }),
    });
  });

  it("lists with the planner filters and the overview", async () => {
    const plain = t.reminders.create({ title: "Milk" });
    const dated = t.reminders.create({ title: "Dentist", notes: "Via Roma", dueAt: "2030-01-10T10:00:00Z", categories: ["Health"], projectId: t.project.id });
    const done = t.reminders.complete(t.reminders.create({ title: "Old" }).id).completed;
    const deleted = t.reminders.delete(t.reminders.create({ title: "Gone" }).id);
    const ids = async (query: string) => {
      const { status, body } = await t.send("GET", `/api/reminders?${query}`);
      expect(status).toBe(200);
      return body.map((r: { id: string }) => r.id);
    };
    expect(await t.send("GET", "/api/reminders?status=open&limit=100")).toEqual({ status: 200, body: [dated, plain] });
    expect(await ids("status=open&limit=500")).toEqual([dated.id, plain.id]);
    expect(await ids("status=pending&limit=500")).toEqual([dated.id, plain.id]);
    expect(await ids("status=notified&limit=500")).toEqual([]);
    expect(await ids("status=done&limit=500")).toEqual([done.id]);
    expect(await ids("status=cancelled&limit=500")).toEqual([deleted.id]);
    expect(await ids("status=all&limit=500")).toHaveLength(4);
    expect(await ids("q=roma&status=open&projectSlug=demo&category=health&limit=500")).toEqual([dated.id]);
    expect(await ids("q=2030&status=open&limit=500")).toEqual([]);
    // Without any query: open ones
    expect((await t.send("GET", "/api/reminders")).body).toHaveLength(2);
  });

  it("returns 100 rows when no limit is sent, and as many as asked", async () => {
    for (let i = 0; i < 210; i++) t.reminders.create({ title: `r${i}` });
    expect((await t.send("GET", "/api/reminders")).body).toHaveLength(100);
    expect((await t.send("GET", "/api/reminders?status=open&limit=500")).body).toHaveLength(210);
  });

  it("completes, snoozes, deletes and restores", async () => {
    const { id } = t.reminders.create({ title: "Standup", dueAt: "2030-01-10T10:00:00Z", recurrence: "daily" });
    const until = "2030-01-12T08:30:00.000Z";
    expect(await t.send("POST", `/api/reminders/${id}/snooze`, { until }))
      .toEqual({ status: 200, body: row({ id, title: "Standup", dueAt: until, recurrence: "daily", source: "me" }) });
    const done = await t.send("POST", `/api/reminders/${id}/complete`, {});
    expect(done).toEqual({
      status: 200,
      body: {
        completed: row({ id, title: "Standup", dueAt: until, recurrence: "daily", source: "me", status: "done", completedAt: ISO }),
        nextReminder: row({ title: "Standup", dueAt: "2030-01-13T08:30:00.000Z", recurrence: "daily", source: "me" }),
      },
    });
    const next = done.body.nextReminder.id;
    expect(next).not.toBe(id);
    expect(await t.send("DELETE", `/api/reminders/${next}`)).toMatchObject({ status: 200, body: { id: next, status: "cancelled" } });
    expect(await t.send("POST", `/api/reminders/${next}/reopen`, {})).toMatchObject({ status: 200, body: { id: next, status: "pending" } });
    const once = t.reminders.create({ title: "Once" });
    expect((await t.send("POST", `/api/reminders/${once.id}/complete`, {})).body.nextReminder).toBeNull();
  });

  it("links a reminder to a chat message and lists the ones of a contact", async () => {
    const chat = t.conversations.getOrCreateConversation({ source: "whatsapp", externalId: "393471112233@s.whatsapp.net", title: "Anna" });
    const { message } = t.conversations.appendMessage({
      conversationId: chat.id, role: "member", senderId: "393471112233@s.whatsapp.net", senderName: "Anna", content: "Call me",
    });
    const created = await t.send("POST", "/api/reminders", { sourceMessageId: message.id, title: "Call Anna" });
    expect(created).toEqual({
      status: 201,
      body: row({
        title: "Call Anna", source: "whatsapp", sourceLabel: "WhatsApp · Anna Bianchi", contactId: ANNA.id,
        sourceConversationId: chat.id, sourceMessageId: message.id,
      }),
    });
    t.reminders.create({ title: "Other" });
    expect(await t.send("GET", `/api/reminders?contactId=${encodeURIComponent(ANNA.id)}&limit=100`))
      .toEqual({ status: 200, body: [created.body] });
  });
});

describe("Android app", () => {
  it("grows its list past 200 rows and filters by project and category", async () => {
    const tagged = t.reminders.create({ title: "Checkout", projectId: t.project.id });
    for (let i = 0; i < 210; i++) t.reminders.create({ title: `r${i}`, dueAt: "2030-01-01T10:00:00Z" });
    const count = async (query: string) => (await t.send("GET", `/api/reminders?${query}`)).body.length;
    expect(await count("status=open&limit=25")).toBe(25);
    expect(await count("status=open&limit=101")).toBe(101);
    expect(await count("status=open&limit=201")).toBe(201);
    expect(await count("status=open&limit=301")).toBe(211);
    expect(await count("status=done&limit=101")).toBe(0);
    // An empty category means uncategorized
    expect(await count("status=open&limit=301&category=")).toBe(210);
    expect(await t.send("GET", "/api/reminders?status=open&limit=101&projectSlug=demo&category=Demo")).toEqual({ status: 200, body: [tagged] });
  });

  it("sends only the changed fields, and undoes them", async () => {
    const before = t.reminders.create({
      title: "Dentist", notes: "Via Roma", dueAt: "2030-01-10T10:00:00Z", recurrence: "weekly", categories: ["Health"], goalId: t.goal.id,
    });
    const url = `/api/reminders/${before.id}`;
    const { updatedAt: _, ...kept } = before;
    for (const [change, undo] of [
      [{ title: "Dentist 2" }, { title: "Dentist" }],
      [{ notes: "" }, { notes: "Via Roma" }],
      [{ recurrence: "none" }, { recurrence: "weekly" }],
      // java.time.Instant leaves out empty milliseconds
      [{ dueAt: null }, { dueAt: "2030-01-10T10:00:00Z" }],
      [{ dueAt: "2030-01-11T10:00:00.250Z" }, { dueAt: "2030-01-10T10:00:00Z" }],
    ]) {
      expect(await t.send("PATCH", url, change)).toEqual({ status: 200, body: { ...kept, ...change, updatedAt: ISO } });
      expect(await t.send("PATCH", url, undo)).toEqual({ status: 200, body: { ...kept, updatedAt: ISO } });
    }
    expect((await t.send("PATCH", url, { categories: [] })).body).toEqual({ ...kept, categories: [], listSlug: null, updatedAt: ISO });
    expect((await t.send("PATCH", url, { categories: ["Health", "Città"] })).body)
      .toEqual({ ...kept, categories: ["Health", "Città"], updatedAt: ISO });
  });

  it("snoozes, deletes and restores, with an empty JSON object as body", async () => {
    const { id } = t.reminders.create({ title: "Call", dueAt: "2030-01-10T10:00:00Z" });
    const snooze = (payload: object) => t.send("POST", `/api/reminders/${id}/snooze`, payload);
    expect(await snooze({ minutes: 15 })).toMatchObject({ status: 200, body: { id, dueAt: "2030-01-10T10:15:00.000Z" } });
    expect(await snooze({ minutes: 60 })).toMatchObject({ status: 200, body: { id, dueAt: "2030-01-10T11:15:00.000Z" } });
    expect(await snooze({ until: "2030-01-11T20:00:00Z" })).toMatchObject({ status: 200, body: { id, dueAt: "2030-01-11T20:00:00.000Z" } });
    expect(await t.send("DELETE", `/api/reminders/${id}`)).toMatchObject({ status: 200, body: { id, status: "cancelled" } });
    expect(await t.send("POST", `/api/reminders/${id}/reopen`, "{}"))
      .toEqual({ status: 200, body: row({ id, title: "Call", dueAt: "2030-01-11T20:00:00.000Z", source: "me" }) });
  });

  it("reads the category names", async () => {
    t.reminders.create({ title: "Milk" });
    t.reminders.create({ title: "Bread", categories: ["Spesa", "Casa"] });
    expect(await t.send("GET", "/api/reminder-categories")).toEqual({
      status: 200, body: [{ name: null, open: 1 }, { name: "Casa", open: 1 }, { name: "Spesa", open: 1 }],
    });
    expect(await t.send("GET", "/api/reminder-lists")).toEqual({
      status: 200,
      body: [
        { slug: null, name: "Senza categoria", open: 1 }, { slug: "casa", name: "Casa", open: 1 }, { slug: "spesa", name: "Spesa", open: 1 },
      ],
    });
  });
});

describe("any client", () => {
  it("answers 404 for an unknown reminder on every route that names one", async () => {
    const url = "/api/reminders/rem_missing";
    for (const [method, path, payload] of [
      ["GET", ""], ["PATCH", "", { title: "x" }], ["DELETE", ""],
      ["POST", "/complete", {}], ["POST", "/reopen", {}], ["POST", "/snooze", { minutes: 15 }],
    ] as const) {
      expect(await t.send(method, url + path, payload)).toEqual({ status: 404, body: { error: "Reminder not found: rem_missing" } });
    }
  });

  it("answers 400 with an error text for input that was already refused, and saves nothing", async () => {
    const { id } = t.reminders.create({ title: "Call" });
    for (const [method, url, payload] of [
      ["POST", "/api/reminders", {}], ["POST", "/api/reminders", { title: " " }],
      ["POST", "/api/reminders", { title: "x", dueAt: "tomorrow" }],
      ["POST", "/api/reminders", { title: "x", projectSlug: "typo" }],
      ["POST", "/api/reminders", { title: "x", goalId: "missing" }],
      ["POST", "/api/reminders", { title: "x", sourceMessageId: "missing" }],
      ["PATCH", `/api/reminders/${id}`, { title: "" }], ["PATCH", `/api/reminders/${id}`, { projectSlug: "typo" }],
      ["POST", `/api/reminders/${id}/snooze`, { until: "later" }],
      ["GET", "/api/reminders?projectSlug=typo"], ["GET", "/api/reminders?dueBefore=x"],
    ] as const) {
      const { status, body } = await t.send(method, url, payload);
      expect({ url, status, error: typeof body.error }).toEqual({ url, status: 400, error: "string" });
    }
    expect(t.reminders.list()).toMatchObject([{ id, title: "Call", dueAt: null }]);
  });

  it("needs the API key, in a header or in the query string", async () => {
    expect((await t.app.inject("/api/reminders")).statusCode).toBe(401);
    expect((await t.app.inject(`/api/reminders?status=open&api_key=${KEY}`)).statusCode).toBe(200);
    expect((await t.app.inject({ method: "HEAD", url: "/api/reminders", headers: { "x-api-key": KEY } })).statusCode).toBe(200);
  });

  it("accepts a POST without a body", async () => {
    const { id } = t.reminders.create({ title: "Call" });
    for (const action of ["snooze", "complete", "reopen"]) {
      expect((await t.send("POST", `/api/reminders/${id}/${action}`)).status).toBe(200);
    }
  });
});

it("keeps a deleted goal from blocking its reminders", async () => {
  const { id } = t.reminders.create({ title: "Boxes", goalId: t.goal.id });
  database.db.delete(goals).run();
  expect(await t.send("PATCH", `/api/reminders/${id}`, { title: "More boxes" })).toMatchObject({ status: 200, body: { goalId: null } });
});
