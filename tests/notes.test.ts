import { makeCalendar } from "./dav-fixture.js";
import { withOperations } from "./operations-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { collectionSlug } from "../src/services/calendar.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { buildJournal, parseJournal } from "../src/services/dav/icalendar.js";
import { DavStorageWatcher } from "../src/services/dav/storage-watcher.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { NoteSyncService } from "../src/services/note-sync.service.js";
import {
  NoteInputError,
  NoteNotFoundError,
  NoteService,
  noteDisplayTitle,
  type NoteChange,
} from "../src/services/note.service.js";
import { NotebookCatalog } from "../src/services/notebooks.js";
import { createPersonalDataServices } from "../src/services/personal-data.js";
import { toTools } from "../src/tools/operations.adapter.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";

const logger = createLogger("silent");

describe("VJOURNAL helpers", () => {
  it("builds and parses a note, keeping unknown properties and an unchanged TZID date", () => {
    const created = buildJournal(null, "uid-1", {
      title: "Idee regali",
      body: "- libro per Marco\n- sciarpa",
      categories: ["natale", "famiglia"],
      toroNoteId: "note_1",
    });
    expect(parseJournal(created)).toMatchObject({
      uid: "uid-1",
      title: "Idee regali",
      body: "- libro per Marco\n- sciarpa",
      categories: ["natale", "famiglia"],
      date: null,
      toroNoteId: "note_1",
    });

    // A jtx Board journal: TZID start, color, attachment, a second DESCRIPTION
    const phone = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:+//IDN bitfire.at//jtx Board",
      "BEGIN:VJOURNAL",
      "UID:jtx-42",
      "SUMMARY:Diario",
      "DTSTART;TZID=Europe/Rome:20261217T210000",
      "DESCRIPTION:Prima parte",
      "DESCRIPTION:Seconda parte",
      "COLOR:#ff0000",
      "ATTACH:https://example.com/a.png",
      "STATUS:FINAL",
      "END:VJOURNAL",
      "END:VCALENDAR",
    ].join("\r\n");
    const journal = parseJournal(phone)!;
    expect(journal).toMatchObject({ uid: "jtx-42", body: "Prima parte\n\nSeconda parte", status: "final" });
    expect(journal.date).toBe("2026-12-17T20:00:00.000Z");

    const edited = buildJournal(phone, "jtx-42", { body: "Tutto insieme", date: journal.date });
    expect(edited).toContain("DTSTART;TZID=Europe/Rome:20261217T210000");
    expect(edited).toContain("COLOR:#ff0000");
    expect(edited).toContain("ATTACH:https://example.com/a.png");
    expect(edited.match(/^DESCRIPTION/gm)).toHaveLength(1);
    expect(parseJournal(edited)!.body).toBe("Tutto insieme");

    const dated = buildJournal(edited, "jtx-42", { date: "2026-12-18" });
    expect(dated).toMatch(/DTSTART;VALUE=DATE:20261218/);
    expect(parseJournal(dated)!.date).toBe("2026-12-18");
    const undated = buildJournal(dated, "jtx-42", { date: null, title: "" });
    expect(parseJournal(undated)).toMatchObject({ date: null, title: "" });
    expect(parseJournal("BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:x\r\nEND:VTODO\r\nEND:VCALENDAR")).toBeNull();
  });
});

describe("DavStorageWatcher", () => {
  it("tells every sync once Radicale wrote an item, ignoring its cache and lock files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-watch-"));
    fs.mkdirSync(path.join(dir, "edoardo", "notes"), { recursive: true });
    const watcher = new DavStorageWatcher(dir, logger, 50);
    let tasks = 0;
    let notes = 0;
    const stopTasks = watcher.onChange(() => tasks++);
    const stopNotes = watcher.onChange(() => notes++);
    const settle = () => new Promise((r) => setTimeout(r, 250));
    try {
      fs.writeFileSync(path.join(dir, "edoardo", "notes", ".Radicale.cache"), "x");
      await settle();
      expect([tasks, notes]).toEqual([0, 0]);
      fs.writeFileSync(path.join(dir, "edoardo", "notes", "a.ics"), "BEGIN:VCALENDAR");
      fs.writeFileSync(path.join(dir, "edoardo", "notes", "b.ics"), "BEGIN:VCALENDAR");
      await settle();
      expect([tasks, notes]).toEqual([1, 1]);
    } finally {
      stopTasks();
      stopNotes();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("NoteService", () => {
  let database: ToroDatabase | undefined;
  afterEach(() => {
    database?.close();
    vi.useRealTimers();
  });

  function setup() {
    database = createDatabase(":memory:");
    const conv = new ConversationService(database);
    const codex = new CodexService(database, conv, loadConfig({ TORO_DB_PATH: ":memory:" }), logger);
    return { notes: new NoteService(database), codex };
  }

  it("applies filters before limiting full-text matches, even beyond the first 500", () => {
    const { notes } = setup();
    database!.sqlite.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<501)
      INSERT INTO notes (id, title, created_at, updated_at)
        SELECT 'n'||i, 'meeting', '2020', '2020' FROM n;
    `);
    const match = notes.create({ title: "meeting with the owner", tags: ["work"] });
    expect(notes.list({ query: "meeting", tag: "work", limit: 1 }).map(note => note.id)).toEqual([match.id]);
    expect(notes.list({ query: "meeting", limit: 502 })).toHaveLength(502);
  });

  it("needs a title or a body, normalizes tags, and lists newest first", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { notes } = setup();
    vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
    const spesa = notes.create({ title: "Spesa", body: "latte\n", tags: ["#casa", "Casa", " cucina "] });
    vi.setSystemTime(new Date("2026-12-17T10:01:00Z"));
    const bodyOnly = notes.create({ body: "Chiamare l'idraulico per la caldaia, il numero è sul frigo" });
    expect(spesa.tags).toEqual(["casa", "cucina"]);
    expect(spesa.body).toBe("latte");
    expect(noteDisplayTitle(bodyOnly)).toBe("Chiamare l'idraulico per la caldaia, il numero è sul frigo");
    expect(notes.list().map((n) => n.id)).toEqual([bodyOnly.id, spesa.id]);

    vi.setSystemTime(new Date("2026-12-17T10:02:00Z"));
    notes.append(spesa.id, "pane");
    expect(notes.require(spesa.id).body).toBe("latte\npane");
    expect(notes.list().map((n) => n.id)).toEqual([spesa.id, bodyOnly.id]);

    expect(() => notes.create({ title: " ", body: "\n" })).toThrow(NoteInputError);
    expect(() => notes.update(spesa.id, { title: "", body: "" })).toThrow(NoteInputError);
    expect(() => notes.create({ title: "x", date: "not a date" })).toThrow(NoteInputError);
    expect(() => notes.require("note_nope")).toThrow(NoteNotFoundError);
  });

  it("refuses a project that does not exist, instead of losing it or finding nothing (D2)", () => {
    const { notes, codex } = setup();
    const { id: projectId } = codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const { id } = notes.create({ title: "Checkout", projectId });
    codex.removeProject("shop");
    const before = notes.list();
    expect(before).toMatchObject([{ id, projectId: null }]);
    const error = new NoteInputError("Unknown project. It may have been removed.");
    expect(() => notes.create({ title: "x", projectId })).toThrow(error);
    expect(() => notes.update(id, { title: "x", projectId })).toThrow(error);
    expect(() => notes.list({ projectId })).toThrow(error);
    expect(notes.list()).toEqual(before);
  });

  it("reports bad input as a 400 and a missing note as a 404 (E2)", () => {
    const { notes } = setup();
    const failure = (run: () => unknown) => { try { run(); } catch (err) { return err; } };
    expect(failure(() => notes.create({}))).toMatchObject({ name: "NoteInputError", statusCode: 400 });
    expect(failure(() => notes.require("note_nope"))).toMatchObject({ name: "NoteNotFoundError", statusCode: 404 });
  });

  it("searches title, body and tags, filters by tag, notebook and date", () => {
    const { notes } = setup();
    notes.create({ title: "Ricetta carbonara", body: "guanciale, pecorino, uova", tags: ["cucina"], notebookSlug: "ricette" });
    notes.create({ title: "Idee viaggio", body: "Lisbona a marzo, cercare voli economici" });
    const diary = notes.create({ title: "Diario", body: "Giornata lunga", date: "2026-12-17" });
    expect(notes.list({ query: "pecorino" }).map((n) => n.title)).toEqual(["Ricetta carbonara"]);
    expect(notes.list({ query: "volo lisbona" }).map((n) => n.title)).toEqual(["Idee viaggio"]);
    expect(notes.list({ query: "nothing-like-this" })).toEqual([]);
    expect(notes.list({ tag: "#Cucina" }).map((n) => n.title)).toEqual(["Ricetta carbonara"]);
    expect(notes.list({ notebookSlug: "ricette" }).map((n) => n.title)).toEqual(["Ricetta carbonara"]);
    expect(notes.list({ notebookSlug: null }).map((n) => n.title).sort()).toEqual(["Diario", "Idee viaggio"]);
    expect(notes.list({ dated: true }).map((n) => n.id)).toEqual([diary.id]);
    expect(diary.date).toBe("2026-12-17");
    expect(notes.notebooksInUse()).toEqual(
      expect.arrayContaining([
        { notebookSlug: null, count: 2 },
        { notebookSlug: "ricette", count: 1 },
      ])
    );
  });

  it("puts a project's notes in its notebook, deletes softly and announces every change", () => {
    const { notes, codex } = setup();
    const project = codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const changes: NoteChange[] = [];
    notes.onChange((c) => changes.push(c));

    const n = notes.create({ title: "Architettura checkout", projectId: project.id });
    expect(n.notebookSlug).toBe("notes-project-shop");
    expect(notes.create({ title: "Per notebook", notebookSlug: "notes-project-shop" }).projectId).toBe(project.id);
    expect(notes.update(n.id, { notebookSlug: "idee" })).toMatchObject({ notebookSlug: "idee", projectId: null });
    expect(notes.update(n.id, { projectId: project.id }).notebookSlug).toBe("notes-project-shop");

    notes.delete(n.id);
    expect(notes.require(n.id)).toMatchObject({ status: "deleted" });
    expect(notes.list({ query: "checkout" })).toEqual([]);
    expect(notes.list({ status: "deleted" }).map((x) => x.id)).toEqual([n.id]);
    notes.restore(n.id);
    expect(notes.require(n.id)).toMatchObject({ status: "active", deletedAt: null });
    expect(changes.map((c) => c.kind)).toEqual(["created", "created", "updated", "updated", "deleted", "restored"]);
    expect(changes.every((c) => c.origin === "local")).toBe(true);
  });
});

describe("note tools (MCP and brain), REST API and MCP server", () => {
  let database: ToroDatabase | undefined;
  afterEach(() => database?.close());

  function setup() {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const noteService = new NoteService(database);
    const notebooks = new NotebookCatalog(noteService);
    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      noteService,
      notebooks,
    }));
    return { config, conversationService, memoryService, approvalService, emailService, codexService, noteService, notebooks, toolRegistry };
  }

  it("create, list, search, read, append, update, delete and restore notes on the same service", async () => {
    const services = setup();
    const { codexService, noteService } = services;
    codexService.registerProject({ slug: "toro", rootPath: os.tmpdir() });
    const tools = new Map(toTools(withOperations(services).noteOperations!).map((t) => [t.name, t]));
    const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(tools.get(name)!.schema.parse(args), ctx);

    const spesa = (await call("create_note", { title: "Lista spesa", body: "latte", notebook: "Casa" })) as {
      id: string;
      notebook: string;
      source: string;
    };
    expect(spesa).toMatchObject({ notebook: "Casa", source: "mcp" });
    await call("create_note", { title: "Decisioni", body: "x".repeat(1000), projectSlug: "toro", tags: ["arch"] });

    const all = (await call("list_notes", {})) as Array<{ id: string; title: string; truncated?: boolean; project?: string }>;
    expect(all.map((n) => n.title)).toEqual(["Decisioni", "Lista spesa"]);
    expect(all[0]).toMatchObject({ truncated: true, project: "toro" });
    expect(((await call("get_note", { id: all[0]!.id })) as { body: string }).body).toHaveLength(1000);
    expect(((await call("list_notes", { q: "latte" })) as Array<{ id: string }>).map((n) => n.id)).toEqual([spesa.id]);
    expect(((await call("list_notes", { notebook: "casa" })) as unknown[])).toHaveLength(1);
    expect(await call("list_notebooks", {})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: "casa", count: 1 }),
        expect.objectContaining({ slug: "toro", name: "Toro", count: 1 }),
      ])
    );

    await call("append_to_note", { id: spesa.id, text: "uova" });
    expect(noteService.require(spesa.id).body).toBe("latte\nuova");
    await call("update_note", { id: spesa.id, tags: ["casa"], date: "2026-12-20" });
    expect(noteService.require(spesa.id)).toMatchObject({ tags: ["casa"], date: "2026-12-20" });
    await call("update_note", { id: spesa.id, date: null, notebook: "Toro Notes" });
    expect(noteService.require(spesa.id)).toMatchObject({ date: null, notebookSlug: null });

    await call("delete_note", { id: spesa.id });
    expect(((await call("list_notes", { status: "deleted" })) as Array<{ id: string; status: string }>)).toEqual([
      expect.objectContaining({ id: spesa.id, status: "deleted" }),
    ]);
    await call("restore_note", { id: spesa.id });
    expect(noteService.require(spesa.id).status).toBe("active");

    // In project mode, list_notes and create_note default to the active project
    const project = codexService.getProjectBySlug("toro")!;
    const scoped = { ...ctx, projectScope: { id: project.id, slug: "toro", rootPath: project.rootPath } };
    const scopedCall = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(tools.get(name)!.schema.parse(args), scoped);
    expect(((await scopedCall("list_notes", {})) as Array<{ title: string }>).map((n) => n.title)).toEqual(["Decisioni"]);
    expect(await scopedCall("create_note", { body: "Usare SQLite FTS" })).toMatchObject({ project: "toro", tags: ["Toro"] });
  });

  it("serves /api/notes and /api/notebooks", async () => {
    const s = setup();
    const aiProvider: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "mock" }),
      completeStructured: async () => ({}) as never,
    };
    const brainService = new BrainService(
      s.config,
      aiProvider,
      s.toolRegistry,
      s.conversationService,
      s.memoryService,
      s.emailService,
      s.codexService,
      s.approvalService,
      logger
    );
    const app = createApiServer(withOperations({
      config: s.config,
      logger,
      aiProvider,
      conversationService: s.conversationService,
      memoryService: s.memoryService,
      approvalService: s.approvalService,
      emailService: s.emailService,
      codexService: s.codexService,
      brainService,
      toolRegistry: s.toolRegistry,
      noteService: s.noteService,
      notebooks: s.notebooks,
    }));

    const created = await app.inject({
      method: "POST",
      url: "/api/notes",
      payload: { title: "Wifi ospiti", body: "Rete: Casa-Guest", tags: ["casa"] },
    });
    expect(created.statusCode).toBe(201);
    const note = created.json() as { id: string; source: string; notebookName: string; tags: string[] };
    expect(note).toMatchObject({ source: "api", notebookName: "Casa", tags: ["casa"] });

    expect((await app.inject({ method: "POST", url: "/api/notes", payload: { title: "" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/notes", payload: { title: "x", tags: "casa" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/notes", payload: { title: "x", projectSlug: "nope" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/notes/note_missing" })).statusCode).toBe(404);

    const append = await app.inject({ method: "POST", url: `/api/notes/${note.id}/append`, payload: { text: "Password: sul router" } });
    expect(append.json()).toMatchObject({ body: "Rete: Casa-Guest\nPassword: sul router" });
    const patched = await app.inject({ method: "PATCH", url: `/api/notes/${note.id}`, payload: { title: "Wifi", notebook: "Casa" } });
    expect(patched.json()).toMatchObject({ title: "Wifi", notebookSlug: "casa", notebookName: "Casa" });

    const search = await app.inject({ method: "GET", url: "/api/notes?q=router&notebook=casa" });
    expect((search.json() as Array<{ id: string }>).map((n) => n.id)).toEqual([note.id]);
    expect(((await app.inject({ method: "GET", url: "/api/notes?dated=true" })).json() as unknown[])).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/notes?limit=zero" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/notebooks" })).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: "casa", count: 1 })])
    );

    expect((await app.inject({ method: "DELETE", url: `/api/notes/${note.id}` })).json()).toMatchObject({ status: "deleted" });
    expect((await app.inject({ method: "GET", url: "/api/notes" })).json()).toEqual([]);
    expect((await app.inject({ method: "POST", url: `/api/notes/${note.id}/restore` })).json()).toMatchObject({ status: "active" });
    await app.close();
  });

  it("exposes the note tools and the recent-notes resource over MCP", async () => {
    const s = setup();
    expect(new ToolRegistry(withOperations({ ...s, noteService: undefined })).getTool("create_note")).toBeUndefined();
    const mcpServer = createToroMcpServer({
      toolRegistry: s.toolRegistry,
      conversationService: s.conversationService,
      memoryService: s.memoryService,
      emailService: s.emailService,
      codexService: s.codexService,
      noteService: s.noteService,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: "notes-test", version: "1.0.0" });
    await client.connect(clientTransport);

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["list_notes", "get_note", "list_notebooks", "create_note", "update_note", "append_to_note", "delete_note", "restore_note"])
    );
    const res = await client.callTool({ name: "create_note", arguments: { title: "Da MCP", body: "ciao" } });
    expect(res.isError).toBeFalsy();
    expect(s.noteService.list()[0]).toMatchObject({ title: "Da MCP", source: "mcp" });
    const bad = await client.callTool({ name: "create_note", arguments: {} });
    expect(bad.isError).toBe(true);

    const recent = await client.readResource({ uri: "toro://notes/recent" });
    expect(JSON.parse(String(recent.contents[0]!.text))).toEqual([expect.objectContaining({ title: "Da MCP", excerpt: "ciao" })]);
    await client.close();
    await mcpServer.close();
  });
});

/**
 * Against a real Radicale. Start a throwaway one (no auth) and point the test at it:
 *   docker run -d --rm --name radicale-test -p 127.0.0.1:5299:5232 ghcr.io/kozea/radicale:stable
 *   (with "[auth] type = none" in its config)  TORO_TEST_CALDAV_URL=http://127.0.0.1:5299 npm test
 */
const liveUrl = process.env.TORO_TEST_CALDAV_URL;

describe.skipIf(!liveUrl)("note sync with Radicale (live)", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  function setup() {
    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      CALDAV_URL: liveUrl,
      CALDAV_CALENDAR: "",
      CALDAV_EVENT_CALENDAR: "",
      CALDAV_USERNAME: `notes${Date.now()}${Math.floor(Math.random() * 1000)}`,
      CALDAV_PASSWORD: "x",
    });
    const { calendarService } = createPersonalDataServices(config);
    const noteService = new NoteService(database);
    const notebooks = new NotebookCatalog(noteService);
    const sync = new NoteSyncService(database, noteService, calendarService!, logger, {
      intervalMs: 60_000,
    });
    const conv = new ConversationService(database);
    const codex = new CodexService(database, conv, config, logger);
    return { calendarService: calendarService!, noteService, notebooks, sync, codex };
  }

  it("syncs journal categories in the same calendar as events and tasks", async () => {
    const { calendarService, noteService, notebooks, sync, codex } = setup();
    const client = calendarService.client;
    const homes = await client.discoverHomes();
    const phoneNotes = async (slug: string) => {
      const nb = (await calendarService.listCollections(true)).find((c) => collectionSlug(c) === slug);
      if (!nb) return [];
      return (await calendarService.listJournalObjects(nb)).map((o) => ({ href: o.href, etag: o.etag, data: o.data, ...parseJournal(o.data)! }));
    };
    const phoneEdit = async (href: string, changes: Parameters<typeof buildJournal>[2]) => {
      const obj = (await client.getObject(href))!;
      await client.putObject(href, buildJournal(obj.data, parseJournal(obj.data)!.uid, changes), "text/calendar", { ifMatch: obj.etag ?? "*" });
    };

    await expect(sync.syncNow()).rejects.toThrow("CALDAV_CALENDAR");
    expect(await calendarService.listCalendars()).toEqual([]);
    await makeCalendar(client, `${homes.calendar}main/`, "Main", ["VEVENT", "VTODO", "VJOURNAL"]);
    expect((await sync.syncNow({ force: true })).created).toBe(0);
    const project = codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const regali = noteService.create({ title: "Idee regali", body: "- libro", tags: ["natale"] });
    const diario = noteService.create({ title: "Diario", body: "Oggi bene", date: "2026-12-17" });
    const arch = noteService.create({ title: "Architettura", body: "monolite", projectId: project.id });
    expect((await sync.syncNow()).created).toBe(3);
    const onPhone = await phoneNotes("main");
    expect(onPhone.map((j) => j.title).sort()).toEqual(["Architettura", "Diario", "Idee regali"]);
    expect(onPhone.find((j) => j.title === "Idee regali")).toMatchObject({ body: "- libro", categories: ["natale"], toroNoteId: regali.id });
    expect(onPhone.find((j) => j.title === "Diario")!.date).toBe("2026-12-17");
    expect(onPhone.find((j) => j.title === "Architettura")!.categories).toEqual(["Shop"]);
    expect((await sync.syncNow()).pushed).toBe(0);
    expect((await sync.syncNow()).skipped).toBe(true);

    // Phone edits -> Toro follows; Toro appends -> phone follows
    const regaliHref = onPhone.find((j) => j.title === "Idee regali")!.href;
    await phoneEdit(regaliHref, { body: "- libro\n- sciarpa", categories: ["natale", "famiglia"] });
    expect((await sync.syncNow()).pulled).toBe(1);
    expect(noteService.require(regali.id)).toMatchObject({ body: "- libro\n- sciarpa", tags: ["natale", "famiglia"] });
    noteService.append(regali.id, "- guanti");
    expect((await sync.syncNow()).pushed).toBe(1);
    expect((await phoneNotes("main")).find((j) => j.uid === regali.id)!.body).toBe("- libro\n- sciarpa\n- guanti");

    // Both changed: the newer edit (Toro's) wins
    await phoneEdit(regaliHref, { title: "Regali (telefono)" });
    await new Promise((r) => setTimeout(r, 1100));
    noteService.update(regali.id, { title: "Regali di Natale" });
    const conflict = await sync.syncNow();
    expect(conflict.pushed).toBe(1);
    expect((await phoneNotes("main")).find((j) => j.uid === regali.id)!.title).toBe("Regali di Natale");

    // Category edits stay on the same calendar and preserve the original href.
    await client.putObject(`${homes.calendar}main/phone-2.ics`, buildJournal(null, "phone-2", {
      title: "Carbonara", body: "guanciale", categories: ["Ricette", "Casa"],
    }), "text/calendar");
    expect((await sync.syncNow()).imported).toBe(1);
    const carbonara = noteService.list({ query: "carbonara" })[0]!;
    expect(carbonara).toMatchObject({ tags: ["Ricette", "Casa"], source: "app", sourceLabel: "Phone · Main" });
    const original = noteService.require(diario.id).davHref;
    noteService.update(diario.id, { notebookSlug: (await notebooks.resolve("Diario personale")).slug });
    expect((await sync.syncNow()).pushed).toBe(1);
    expect(noteService.require(diario.id).davHref).toBe(original);
    expect((await phoneNotes("main")).find((j) => j.uid === diario.id)!.categories).toEqual(["Diario personale"]);
    expect(await calendarService.listCollections(true)).toHaveLength(1);

    // Phone deletes -> deleted in Toro (restorable); Toro deletes -> gone from the phone
    await client.deleteObject(carbonara.davHref!);
    expect((await sync.syncNow()).deletedLocal).toBe(1);
    expect(noteService.require(carbonara.id).status).toBe("deleted");
    noteService.delete(arch.id);
    expect((await sync.syncNow()).deletedRemote).toBe(1);
    expect((await phoneNotes("main")).some((j) => j.uid === arch.id)).toBe(false);
    noteService.restore(arch.id);
    expect((await sync.syncNow()).created).toBe(1);
    expect((await phoneNotes("main")).find((j) => j.uid === arch.id)?.categories).toEqual(["Shop"]);
  });
});
