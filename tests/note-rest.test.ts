import os from "node:os";
import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { NoteService } from "../src/services/note.service.js";
import { NotebookCatalog } from "../src/services/notebooks.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

/**
 * The exact note requests of the dashboard and the Android app, with full responses (V4).
 * Written before the migration to operations: an installed app keeps sending these.
 * The callers are listed in docs/notes-migration.md.
 */

const KEY = "secret-key";
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

let database: ToroDatabase;
let t: ReturnType<typeof setup>;

function setup() {
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: KEY });
  const logger = createLogger("silent");
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const noteService = new NoteService(database);
  const notebooks = new NotebookCatalog(noteService);
  const services = { conversationService, memoryService, emailService, codexService, approvalService, noteService, notebooks };
  const app = createApiServer(withOperations({
    ...services, config, logger, toolRegistry: new ToolRegistry(withOperations(services)), aiProvider: {} as never, brainService: {} as never,
  }));
  const project = codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
  const send = async (method: InjectOptions["method"], url: string, payload?: object | string) => {
    const res = await app.inject({
      method, url, headers: { authorization: `Bearer ${KEY}`, ...(payload !== undefined && { "content-type": "application/json" }) },
      ...(payload !== undefined && { payload }),
    });
    return { status: res.statusCode, body: res.json() };
  };
  return { app, send, project, codexService, notes: noteService };
}

beforeEach(() => {
  database = createDatabase(":memory:");
  t = setup();
});
afterEach(async () => {
  await t.app.close();
  database.close();
});

/** Every field of a note. An extra or missing one fails toEqual. */
const row = (fields: object) => ({
  id: expect.stringMatching(/^note_/), title: "Plan", body: "", tags: [], notebookSlug: null, projectId: null, date: null,
  status: "active", source: "api", sourceLabel: null, sourceConversationId: null, deletedAt: null,
  davHref: null, davEtag: null, davUid: null, davSyncedHash: null, createdAt: ISO, updatedAt: ISO,
  notebookName: "Senza categoria", ...fields,
});

describe("dashboard", () => {
  it("creates and edits a note with the planner form", async () => {
    const empty = { body: "", tags: [], date: null, title: "Plan", projectSlug: null };
    expect(await t.send("POST", "/api/notes", empty)).toEqual({ status: 201, body: row({}) });

    const created = await t.send("POST", "/api/notes", {
      body: "- one", tags: ["Home", "home"], date: "2030-02-01", title: "Plan", projectSlug: "demo",
    });
    const saved = row({
      body: "- one", tags: ["Demo", "Home"], notebookSlug: "notes-project-demo", notebookName: "Demo",
      projectId: t.project.id, date: "2030-02-01",
    });
    expect(created).toEqual({ status: 201, body: saved });
    const url = `/api/notes/${created.body.id}`;
    expect(await t.send("GET", url)).toEqual({ status: 200, body: created.body });

    // The form of a note that keeps its project sends the project's tag too
    const kept = { body: "- two", tags: ["Demo", "Home"], date: "2030-02-01", title: "Plan", projectSlug: "demo" };
    expect(await t.send("PATCH", url, kept)).toEqual({ status: 200, body: { ...created.body, body: "- two", updatedAt: ISO } });
    // "No project" leaves its tag out. A note needs no title
    expect(await t.send("PATCH", url, { body: "- two", tags: ["Home"], date: null, title: "", projectSlug: null })).toEqual({
      status: 200,
      body: row({ id: created.body.id, title: "", body: "- two", tags: ["Home"], notebookSlug: "home", notebookName: "Home" }),
    });
  });

  it("sends the stored date back when the day did not change", async () => {
    for (const date of ["2030-02-01T20:00:00.000Z", "2030-02-01"]) {
      const { id } = t.notes.create({ title: "Diary", date });
      expect(await t.send("PATCH", `/api/notes/${id}`, { body: "Rain", tags: [], date, title: "Diary", projectSlug: null }))
        .toEqual({ status: 200, body: row({ id, title: "Diary", body: "Rain", date, source: "me" }) });
    }
  });

  it("lists with the planner filters", async () => {
    const plain = t.notes.create({ title: "Milk" });
    const tagged = t.notes.create({ title: "Roof", body: "Call Anna", tags: ["Home"], date: "2030-01-10", projectId: t.project.id });
    const deleted = t.notes.delete(t.notes.create({ title: "Gone" }).id);
    const ids = async (query: string) => {
      const { status, body } = await t.send("GET", `/api/notes?${query}`);
      expect(status).toBe(200);
      return body.map((n: { id: string }) => n.id);
    };
    expect(await t.send("GET", "/api/notes?status=active&limit=500")).toEqual({
      status: 200, body: [{ ...tagged, notebookName: "Demo" }, { ...plain, notebookName: "Senza categoria" }],
    });
    expect(await ids("status=deleted&limit=500")).toEqual([deleted.id]);
    expect(await ids("status=all&limit=500")).toHaveLength(3);
    expect(await ids("q=anna&status=active&projectSlug=demo&tag=home&limit=500")).toEqual([tagged.id]);
    expect(await ids("tag=%23home&limit=500")).toEqual([tagged.id]);
    expect(await ids("tag=nothing&limit=500")).toEqual([]);
    // Without any query: active ones
    expect((await t.send("GET", "/api/notes")).body).toHaveLength(2);
  });

  it("returns 100 rows when no limit is sent, up to 500, and refuses more", async () => {
    for (let i = 0; i < 210; i++) t.notes.create({ title: `n${i}` });
    expect((await t.send("GET", "/api/notes")).body).toHaveLength(100);
    expect((await t.send("GET", "/api/notes?status=active&limit=500")).body).toHaveLength(210);
    expect((await t.send("GET", "/api/notes?limit=201")).body).toHaveLength(201);
    expect((await t.send("GET", "/api/notes?limit=501")).status).toBe(400);
  });

  it("appends, deletes and restores", async () => {
    const { id } = t.notes.create({ title: "Shopping", body: "milk" });
    const note = { id, title: "Shopping", source: "me" };
    expect(await t.send("POST", `/api/notes/${id}/append`, { text: "eggs" }))
      .toEqual({ status: 200, body: row({ ...note, body: "milk\neggs" }) });
    expect(await t.send("DELETE", `/api/notes/${id}`))
      .toEqual({ status: 200, body: row({ ...note, body: "milk\neggs", status: "deleted", deletedAt: ISO }) });
    expect(await t.send("POST", `/api/notes/${id}/restore`, {}))
      .toEqual({ status: 200, body: row({ ...note, body: "milk\neggs" }) });
  });
});

describe("Android app", () => {
  it("lists and searches", async () => {
    const roof = t.notes.create({ title: "Roof", body: "Call Anna" });
    const milk = t.notes.create({ title: "Milk" });
    const named = (n: object) => ({ ...n, notebookName: "Senza categoria" });
    expect(await t.send("GET", "/api/notes?limit=100")).toEqual({ status: 200, body: [named(milk), named(roof)] });
    expect(await t.send("GET", "/api/notes?q=anna%20roof&limit=100")).toEqual({ status: 200, body: [named(roof)] });
  });

  it("creates a note with a title or a body, and null for no notebook", async () => {
    expect(await t.send("POST", "/api/notes", { title: "Plan", body: "", tags: [], notebook: null }))
      .toEqual({ status: 201, body: row({}) });
    expect(await t.send("POST", "/api/notes", { title: "", body: "Just text", tags: ["a", "b"], notebook: "Ricette" })).toEqual({
      status: 201, body: row({ title: "", body: "Just text", tags: ["Ricette", "a", "b"], notebookSlug: "ricette", notebookName: "Ricette" }),
    });
  });

  it("sends title, body, tags and the stored notebook with every edit, and keeps the project and the date", async () => {
    const before = t.notes.create({ title: "Roof", tags: ["Home"], date: "2030-01-10", projectId: t.project.id });
    expect(before).toMatchObject({ tags: ["Demo", "Home"], notebookSlug: "notes-project-demo" });
    const url = `/api/notes/${before.id}`;
    const edit = { title: "Roof", body: "Call Anna", tags: ["Demo", "Home"], notebook: "notes-project-demo" };
    expect(await t.send("PATCH", url, edit))
      .toEqual({ status: 200, body: { ...before, body: "Call Anna", notebookName: "Demo", updatedAt: ISO } });
    // Another notebook replaces the project, and an empty one removes it
    expect((await t.send("PATCH", url, { ...edit, tags: ["Home"], notebook: "casa" })).body)
      .toMatchObject({ tags: ["Casa", "Home"], notebookSlug: "casa", notebookName: "Casa", projectId: null, date: "2030-01-10" });
    expect((await t.send("PATCH", url, { ...edit, tags: [], notebook: null })).body)
      .toMatchObject({ tags: [], notebookSlug: null, notebookName: "Senza categoria", projectId: null, date: "2030-01-10" });
  });

  it("can still edit a note whose project was removed, because its notebook keeps the old name", async () => {
    const { id } = t.notes.create({ title: "Roof", projectId: t.project.id });
    t.codexService.removeProject("demo");
    expect(t.notes.require(id)).toMatchObject({ tags: ["Demo"], notebookSlug: "notes-project-demo", projectId: null });
    expect(await t.send("PATCH", `/api/notes/${id}`, { title: "Roof", body: "x", tags: ["Demo"], notebook: "notes-project-demo" }))
      .toMatchObject({ status: 200, body: { body: "x", tags: ["Demo"], projectId: null } });
  });

  it("deletes without a body", async () => {
    const { id } = t.notes.create({ title: "Milk" });
    expect(await t.send("DELETE", `/api/notes/${id}`)).toMatchObject({ status: 200, body: { id, status: "deleted" } });
    expect((await t.send("GET", "/api/notes?limit=100")).body).toEqual([]);
  });
});

describe("any client", () => {
  it("saves the note of the README", async () => {
    const note = { title: "Release checklist", body: "Test the upgrade on a copy of the database.", tags: ["release"] };
    const created = await t.send("POST", "/api/notes", note);
    expect(created).toEqual({ status: 201, body: row({ ...note, notebookSlug: "release", notebookName: "Release" }) });
    expect(await t.send("GET", "/api/notes?q=upgrade")).toEqual({ status: 200, body: [created.body] });
  });

  it("dates a note with a day or a date-time, and changes only what is sent", async () => {
    const { body } = await t.send("POST", "/api/notes", { title: "Diary", date: "2030-01-10T21:00:00+01:00" });
    expect(body.date).toBe("2030-01-10T20:00:00.000Z");
    const patch = async (change: object) => (await t.send("PATCH", `/api/notes/${body.id}`, change)).body;
    expect(await patch({ date: "2030-01-11" })).toEqual({ ...body, date: "2030-01-11", updatedAt: ISO });
    expect(await patch({ title: "Journal" })).toEqual({ ...body, title: "Journal", date: "2030-01-11", updatedAt: ISO });
    expect(await patch({ date: null })).toEqual({ ...body, title: "Journal", date: null, updatedAt: ISO });
    expect(await patch({})).toEqual({ ...body, title: "Journal", date: null, updatedAt: ISO });
  });

  it("filters by notebook and date, and counts the notebooks", async () => {
    const plain = t.notes.create({ title: "Milk" });
    const casa = t.notes.create({ title: "Roof", tags: ["Casa", "Tetto"], date: "2030-01-10" });
    const project = t.notes.create({ title: "Release", projectId: t.project.id });
    for (const [query, ids] of [
      ["notebook=casa", [casa.id]], ["notebook=Tetto", [casa.id]], ["notebook=notes-project-demo", [project.id]],
      ["notebook=nothing", []], ["notebook=", [plain.id]], ["dated=true", [casa.id]], ["dated=false", [project.id, plain.id]],
    ] as [string, string[]][]) {
      const { status, body } = await t.send("GET", `/api/notes?${query}`);
      expect({ query, status, ids: body.map((n: { id: string }) => n.id) }).toEqual({ query, status: 200, ids });
    }
    expect(await t.send("GET", "/api/notebooks")).toEqual({
      status: 200,
      body: [
        { slug: null, name: "Senza categoria", projectSlug: null, count: 1 }, { slug: "casa", name: "Casa", projectSlug: null, count: 1 },
        { slug: "demo", name: "Demo", projectSlug: null, count: 1 }, { slug: "tetto", name: "Tetto", projectSlug: null, count: 1 },
      ],
    });
  });

  it("answers 404 for an unknown note on every route that names one", async () => {
    const url = "/api/notes/note_missing";
    for (const [method, path, payload] of [
      ["GET", ""], ["PATCH", "", { title: "x" }], ["DELETE", ""], ["POST", "/append", { text: "x" }], ["POST", "/restore", {}],
    ] as const) {
      expect(await t.send(method, url + path, payload)).toEqual({ status: 404, body: { error: "Note not found: note_missing" } });
    }
  });

  it("answers 400 with an error text for input that was already refused, and saves nothing", async () => {
    const before = t.notes.create({ title: "Roof" });
    const url = `/api/notes/${before.id}`;
    for (const [method, path, payload] of [
      ["POST", "/api/notes"], ["POST", "/api/notes", {}], ["POST", "/api/notes", { title: " ", body: "\n" }],
      ["POST", "/api/notes", { title: null }], ["POST", "/api/notes", { title: "x", tags: "home" }], ["POST", "/api/notes", { title: "x", tags: null }],
      ["POST", "/api/notes", { title: "x", date: "tomorrow" }], ["POST", "/api/notes", { title: "x", projectSlug: "typo" }], ["POST", "/api/notes", []],
      ["PATCH", url, { title: "" }], ["PATCH", url, { body: null }], ["PATCH", url, { projectSlug: "typo" }], ["PATCH", url, { date: "later" }],
      ["PATCH", url, { date: "2030-01-10T21:00:00+25:00" }],
      ["POST", `${url}/append`, {}], ["POST", `${url}/append`, { text: "" }], ["POST", `${url}/append`, { text: " \n" }],
      ["GET", "/api/notes?projectSlug=typo"], ["GET", "/api/notes?status=open"], ["GET", "/api/notes?dated=yes"],
      ["GET", "/api/notes?limit=0"], ["GET", "/api/notes?limit=zero"], ["GET", "/api/notes?limit=1.5"], ["GET", "/api/notes?limit="],
    ] as const) {
      const { status, body } = await t.send(method, path, payload);
      expect({ method, path, payload, status, error: typeof body.error }).toEqual({ method, path, payload, status: 400, error: "string" });
    }
    expect(t.notes.list({ status: "all" })).toEqual([before]);
  });

  it("needs the API key, in a header or in the query string", async () => {
    expect((await t.app.inject("/api/notes")).statusCode).toBe(401);
    expect((await t.app.inject(`/api/notes?status=active&api_key=${KEY}`)).statusCode).toBe(200);
    expect((await t.app.inject({ method: "HEAD", url: "/api/notes", headers: { "x-api-key": KEY } })).statusCode).toBe(200);
  });

  it("restores without a body", async () => {
    const { id } = t.notes.delete(t.notes.create({ title: "Milk" }).id);
    expect(await t.send("POST", `/api/notes/${id}/restore`)).toMatchObject({ status: 200, body: { id, status: "active", deletedAt: null } });
  });
});
