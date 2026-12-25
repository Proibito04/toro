import os from "node:os";
import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { execute, type AnyOperation, type OperationContext } from "../src/operations/define.js";
import { createNoteOperations } from "../src/operations/notes.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { NoteInputError, NoteService, type Note } from "../src/services/note.service.js";
import { NotebookCatalog } from "../src/services/notebooks.js";
import type { ToolExecutionContext } from "../src/tools/define.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";

let database: ToroDatabase;
let t: ReturnType<typeof setup>;
let before: Note;

function setup() {
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
  const lines: string[] = [];
  const logger = createLogger("info", { write: (line: string) => { lines.push(line); } });
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const notes = new NoteService(database);
  const notebooks = new NotebookCatalog(notes);
  const services = { conversationService, memoryService, emailService, codexService, approvalService, noteService: notes, notebooks };
  const toolRegistry = new ToolRegistry(services);
  const app = createApiServer({
    ...services, config, logger, toolRegistry, aiProvider: {} as never, brainService: {} as never,
  });
  const operations = createNoteOperations({ noteService: notes, notebooks, codexService });
  const project = codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
  const chat = conversationService.getOrCreateConversation({ source: "telegram", externalId: "1", title: "Toro" });

  const send = async (method: InjectOptions["method"], url: string, payload?: object) => {
    const res = await app.inject({ method, url, ...(payload && { payload }) });
    return { status: res.statusCode, body: res.json() };
  };
  const invoke = (name: string, args: Record<string, unknown>, ctx: Partial<ToolExecutionContext> = {}) =>
    toolRegistry.invoke(name, args, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [], ...ctx });
  /** The data of a tool call that must succeed. */
  const tool = async (name: string, args: Record<string, unknown>, ctx?: Partial<ToolExecutionContext>) => {
    const result = await invoke(name, args, ctx);
    expect(result).toMatchObject({ ok: true });
    return (result as { data: any }).data;
  };
  const scope = { id: project.id, slug: project.slug, rootPath: project.rootPath };
  return { app, send, invoke, tool, toolRegistry, operations, notes, codexService, project, scope, chat, logged: () => lines.join("") };
}

beforeEach(() => {
  database = createDatabase(":memory:");
  t = setup();
  before = t.notes.create({ title: "Roof", body: "Call Anna", tags: ["Home"], date: "2030-01-10", projectId: t.project.id });
});
afterEach(async () => {
  await t.app.close();
  database.close();
});

const direct = (operation: AnyOperation, input: object, ctx: Partial<OperationContext> = {}) =>
  execute(operation, input, { source: "telegram", createdPendingActions: [], ...ctx });
const saved = () => t.notes.list({ status: "all" });

/** Refused by every tool caller and by `execute`, without touching a note. */
async function refusesEverywhere(name: string, operation: AnyOperation, input: Record<string, unknown>) {
  for (const source of ["mcp", "brain", "api"] as const) {
    expect(await t.invoke(name, input, { source })).toMatchObject({ ok: false, error: expect.any(String) });
  }
  await expect(direct(operation, input)).rejects.toMatchObject({ statusCode: 400 });
  expect(saved()).toEqual([before]);
}

/** Never valid, whether a note is new or changed. */
const BAD_FIELDS: Record<string, unknown>[] = [
  { projectSlug: "typo" }, { projectSlug: "" }, { title: null }, { body: null }, { tags: "Home" }, { tags: null }, { tags: [1] },
  { notebook: "" }, { notebook: " " }, { date: "tomorrow" }, { date: "" }, { date: "10 January 2030" }, { date: "2030-02-31" },
  { date: "2030-01-10T21:00" }, { date: "2030-01-10T21:00:00+25:00" }, { status: "deleted" }, { source: "me" }, { categories: ["Home"] },
  // The names before the migration (V3)
  { project_slug: "demo" }, { note_id: "x" },
];

describe("bad input is refused by REST, tools and direct calls, and changes nothing (V1)", () => {
  it.each([...BAD_FIELDS, { text: "x" }, { title: "", body: " " }])("update %j", async (bad) => {
    const rest = await t.send("PATCH", `/api/notes/${before.id}`, { body: "changed", ...bad });
    expect(rest).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    await refusesEverywhere("update_note", t.operations.update, { id: before.id, body: "changed", ...bad });
  });

  it.each([...BAD_FIELDS, { id: "note_x" }, { title: " ", body: "\n" }])("create %j", async (bad) => {
    const rest = await t.send("POST", "/api/notes", { title: "New", ...bad });
    expect(rest).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    await refusesEverywhere("create_note", t.operations.create, { title: "New", ...bad });
  });

  it.each([
    { status: "open" }, { projectSlug: "typo" }, { projectSlug: "" }, { dated: "yes" }, { limit: 0 }, { limit: 1.5 }, { limit: 501 },
    { category: "Home" }, { query: "x" }, { project_slug: "demo" },
  ])("list %j", async (bad) => {
    const rest = await t.send("GET", `/api/notes?${new URLSearchParams(Object.entries(bad).map(([k, v]) => [k, String(v)]))}`);
    expect(rest).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    await refusesEverywhere("list_notes", t.operations.list, bad);
  });

  it.each([{}, { text: "" }, { text: " \n" }, { text: null }, { text: "x", body: "y" }])("append %j", async (bad) => {
    expect((await t.send("POST", `/api/notes/${before.id}/append`, bad)).status).toBe(400);
    await refusesEverywhere("append_to_note", t.operations.append, { id: before.id, ...bad });
  });

  it.each([
    ["get", "GET", ""], ["delete", "DELETE", ""], ["restore", "POST", "/restore"],
  ] as const)("%s with a valid id and an unknown field", async (key, method, path) => {
    const operation: AnyOperation = t.operations[key];
    for (const bad of [{ force: "true" }, { note_id: before.id }]) {
      const query = method === "POST" ? "" : `?${new URLSearchParams(bad)}`;
      expect(await t.send(method, `/api/notes/${before.id}${path}${query}`, method === "POST" ? bad : undefined))
        .toMatchObject({ status: 400, body: { error: expect.stringContaining("Allowed fields: id") } });
      await refusesEverywhere(operation.name, operation, { id: before.id, ...bad });
    }
  });

  it("an argument for the list of notebooks, which has none", async () => {
    expect(await t.send("GET", "/api/notebooks?status=active")).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    await refusesEverywhere("list_notebooks", t.operations.notebooks, { status: "active" });
  });

  it("an unknown or missing note id", async () => {
    const text = { append: { text: "x" } } as Record<string, object>;
    for (const key of ["get", "update", "append", "delete", "restore"] as const) {
      const operation: AnyOperation = t.operations[key];
      const rest = { ...text[key] };
      expect(await t.invoke(operation.name, { id: "note_missing", ...rest })).toEqual({ ok: false, error: "Note not found: note_missing" });
      await expect(direct(operation, { id: "note_missing", ...rest })).rejects.toMatchObject({ statusCode: 404 });
      await expect(direct(operation, rest)).rejects.toMatchObject({ statusCode: 400 });
      expect(await t.invoke(operation.name, { note_id: before.id, ...rest })).toMatchObject({ ok: false });
      // An empty ID is unknown too, as before the migration
      const { method, path } = operation.http!;
      expect(await t.send(method, path.replace(":id", ""), method === "GET" || method === "DELETE" ? undefined : rest))
        .toEqual({ status: 404, body: { error: "Note not found: " } });
      for (const source of ["mcp", "brain", "api"] as const) {
        expect(await t.invoke(operation.name, { id: "", ...rest }, { source })).toEqual({ ok: false, error: "Note not found: " });
      }
      await expect(direct(operation, { id: "", ...rest })).rejects.toMatchObject({ statusCode: 404 });
    }
    expect(saved()).toEqual([before]);
  });

  it("names the accepted fields, and repeats neither the unknown name nor its value", async () => {
    const { body } = await t.send("PATCH", `/api/notes/${before.id}`, { sk_secret: "hunter2" });
    expect(body.error).toContain("Allowed fields: title, body, tags, notebook, projectSlug, date, id");
    expect(JSON.stringify(body)).not.toMatch(/sk_secret|hunter2/);
    for (const source of ["mcp", "brain", "api"] as const) {
      expect(await t.invoke("update_note", { id: before.id, sk_secret: "hunter2" }, { source })).toEqual({
        ok: false,
        error: 'Invalid arguments for "update_note": input: Unrecognized key(s) in object. Allowed fields: title, body, tags, notebook, projectSlug, date, id',
      });
      expect(await t.invoke("list_notes", { status: "hunter2" }, { source })).toEqual({
        ok: false, error: `Invalid arguments for "list_notes": status: Invalid enum value. Expected 'active' | 'deleted' | 'all'`,
      });
    }
  });

  it("repeats an unknown project only when it looks like a slug (E5)", async () => {
    const secret = "Anna's private message";
    for (const [projectSlug, error] of [
      ["sh0p", "Unknown project: sh0p"], ["My_app-2", "Unknown project: My_app-2"], [secret, "Unknown project."], ["x".repeat(33), "Unknown project."],
    ]) {
      const refused = { status: 400, body: { error } };
      expect(await t.send("GET", `/api/notes?${new URLSearchParams({ projectSlug })}`)).toEqual(refused);
      expect(await t.send("POST", "/api/notes", { title: "New", projectSlug })).toEqual(refused);
      expect(await t.send("PATCH", `/api/notes/${before.id}`, { projectSlug })).toEqual(refused);
      for (const [operation, input] of [
        [t.operations.list, {}], [t.operations.create, { title: "New" }], [t.operations.update, { id: before.id }],
      ] as [AnyOperation, object][]) {
        expect(await t.invoke(operation.name, { ...input, projectSlug })).toEqual({ ok: false, error });
        await expect(direct(operation, { ...input, projectSlug })).rejects.toMatchObject({ message: error, statusCode: 400 });
      }
    }
    expect(saved()).toEqual([before]);
  });

  it("no log keeps what a refused request carried, and the answer still says what was wrong (E5)", async () => {
    const id = "Anna's private message";
    const unknown = `/api/notes/${encodeURIComponent(id)}`;
    const project = { status: 400, body: { error: "Unknown project: hunter2" } };
    const missing = { status: 404, body: { error: `Note not found: ${id}` } };
    const requests = [
      ["GET", "/api/notes?projectSlug=hunter2", undefined, "/api/notes", project],
      ["POST", "/api/notes", { title: "New", projectSlug: "hunter2" }, "/api/notes", project],
      ["PATCH", `/api/notes/${before.id}`, { projectSlug: "hunter2" }, "/api/notes/:id", project],
      ["GET", unknown, undefined, "/api/notes/:id", missing],
      ["PATCH", unknown, { title: "x" }, "/api/notes/:id", missing],
      ["DELETE", unknown, undefined, "/api/notes/:id", missing],
      ["POST", `${unknown}/append`, { text: "x" }, "/api/notes/:id/append", missing],
      ["POST", `${unknown}/restore`, undefined, "/api/notes/:id/restore", missing],
      ["PATCH", `/api/notes/${before.id}`, { hunter2: id }, "/api/notes/:id", { status: 400, body: {
        error: "input: Unrecognized key(s) in object. Allowed fields: title, body, tags, notebook, projectSlug, date, id",
        issues: [{ code: "unrecognized_keys", keys: ["[redacted]"], path: [], message: "Unrecognized key(s) in object" }],
      } }],
    ] as const;
    for (const [method, url, body, , answer] of requests) expect(await t.send(method, url, body)).toEqual(answer);
    expect(t.logged()).not.toMatch(/hunter2|Anna|private/);
    expect(t.logged().trim().split("\n").map((line) => JSON.parse(line))).toEqual(requests.map(([, , , route, { status }]) =>
      expect.objectContaining({ msg: "HTTP API error", statusCode: status, route, err: { type: expect.any(String), stack: expect.stringContaining(" at ") } })));
    expect(saved()).toEqual([before]);
  });
});

describe("an update changes only what was sent (V2)", () => {
  const updatedAt = expect.any(String);
  it.each([
    [{ title: "Gutter" }], [{ title: "" }], [{ body: "Call Bob" }], [{ body: "" }], [{ date: "2031-02-03" }], [{ date: "2031-02-03T04:05:06.000Z" }],
    [{ tags: ["Demo", "Urgent"] }],
  ])("%j", async (change) => {
    const same = { ...before, ...change, updatedAt };
    expect(await t.send("PATCH", `/api/notes/${before.id}`, change)).toEqual({ status: 200, body: { ...same, notebookName: "Demo" } });
    expect(t.notes.require(before.id)).toEqual(same);
  });

  it("null clears the date, the project and the notebook", async () => {
    const patch = async (change: object) => {
      const { notebookName: _, ...note } = (await t.send("PATCH", `/api/notes/${before.id}`, change)).body;
      return note;
    };
    expect(await patch({ date: null })).toEqual({ ...before, date: null, updatedAt });
    const cleared = { ...before, date: null, tags: ["Home"], notebookSlug: "home", projectId: null, updatedAt };
    expect(await patch({ projectSlug: null })).toEqual(cleared);
    expect(await patch({ notebook: "Ideas" })).toEqual({ ...cleared, tags: ["Ideas"], notebookSlug: "ideas" });
    expect(await patch({ notebook: null })).toEqual({ ...cleared, tags: [], notebookSlug: null });
    expect(await patch({ tags: ["Home"], projectSlug: "demo", date: before.date })).toEqual({ ...before, updatedAt });
    expect(await patch({ tags: [] })).toEqual({ ...before, tags: [], notebookSlug: null, projectId: null, updatedAt });
  });

  it("the same through a tool, and an empty change changes nothing", async () => {
    await t.tool("update_note", { id: before.id });
    expect(t.notes.require(before.id)).toEqual({ ...before, updatedAt });
    await t.tool("update_note", { id: before.id, date: null, projectSlug: null });
    expect(t.notes.require(before.id)).toMatchObject({ title: "Roof", body: "Call Anna", tags: ["Home"], date: null, projectId: null });
    await t.tool("update_note", { id: before.id, notebook: null });
    expect(t.notes.require(before.id)).toMatchObject({ title: "Roof", body: "Call Anna", tags: [], notebookSlug: null });
  });

  it("the id in the path wins over one in the body", async () => {
    const other = t.notes.create({ title: "Other" });
    await t.send("PATCH", `/api/notes/${before.id}`, { id: other.id, title: "Gutter" });
    await t.send("POST", `/api/notes/${before.id}/append`, { id: other.id, text: "today" });
    expect(t.notes.require(before.id)).toMatchObject({ title: "Gutter", body: "Call Anna\ntoday" });
    expect(t.notes.require(other.id)).toEqual(other);
  });
});

describe("lists", () => {
  it("are cut for models only: the dashboard asks for 500 notes", async () => {
    for (let i = 0; i < 210; i++) t.notes.create({ title: `n${i}` });
    const rest = async (query: string) => (await t.send("GET", `/api/notes${query}`)).body.length;
    expect([await rest("?limit=500"), await rest("?limit=201"), await rest("")]).toEqual([211, 201, 100]);
    for (const source of ["mcp", "brain", "api"] as const) {
      expect(await t.tool("list_notes", { limit: 500 }, { source })).toHaveLength(200);
      expect(await t.tool("list_notes", {}, { source })).toHaveLength(30);
    }
    // A Custom GPT: the same source as REST, but a model reads it
    expect((await t.send("POST", "/api/tools/list_notes", {})).body.data).toHaveLength(30);
    expect((await t.send("POST", "/api/tools/list_notes", { limit: 500 })).body.data).toHaveLength(200);
    expect(await direct(t.operations.list, { limit: 500 })).toHaveLength(211);
  });

  it("filter by status, date, text, tag, notebook and project over REST and tools", async () => {
    const plain = t.notes.create({ title: "Milk", tags: ["Spesa"] });
    const bare = t.notes.create({ title: "Idea" });
    const gone = t.notes.delete(t.notes.create({ title: "Gone" }).id);
    for (const [filter, ids] of [
      [{}, [bare.id, plain.id, before.id]], [{ status: "active" }, [bare.id, plain.id, before.id]], [{ status: "deleted" }, [gone.id]],
      [{ dated: true }, [before.id]], [{ dated: false }, [bare.id, plain.id]], [{ q: "anna" }, [before.id]], [{ tag: "#spesa" }, [plain.id]],
      [{ notebook: "Spesa" }, [plain.id]], [{ notebook: "" }, [bare.id]], [{ projectSlug: "demo" }, [before.id]],
      // A notebook is a tag. An unused one is not an error
      [{ notebook: "typo" }, []], [{ tag: "typo" }, []],
    ] as [Record<string, string | boolean>, string[]][]) {
      const query = new URLSearchParams(Object.entries(filter).map(([k, v]) => [k, String(v)]));
      const idsOf = (rows: { id: string }[]) => ({ filter, ids: rows.map((n) => n.id) });
      expect(idsOf((await t.send("GET", `/api/notes?${query}`)).body)).toEqual({ filter, ids });
      expect(idsOf(await t.tool("list_notes", filter))).toEqual({ filter, ids });
    }
    expect(await t.tool("list_notes", { status: "all" })).toHaveLength(4);
  });
});

describe("who creates it", () => {
  it("sets the source, and never reads hashtags in a title", async () => {
    const input = { title: "Fix #bug", tags: ["Work"] };
    const kept = { title: "Fix #bug", tags: ["Work"] };
    for (const [ctx, source] of [
      [{ source: "mcp" }, "mcp"], [{ source: "api" }, "api"], [{ source: "brain", conversationId: t.chat.id }, "me"],
    ] as const) {
      const { id } = await t.tool("create_note", input, ctx);
      expect(t.notes.require(id)).toMatchObject({ ...kept, source, sourceConversationId: "conversationId" in ctx ? t.chat.id : null });
    }
    expect((await t.send("POST", "/api/notes", input)).body).toMatchObject({ ...kept, source: "api" });
    expect(await direct(t.operations.create, input)).toMatchObject({ ...kept, source: "me" });
  });

  it("accepts any notebook name, also one of a project that is gone (O7)", async () => {
    expect(await t.tool("create_note", { title: "a", notebook: "notes-project-demo" })).toMatchObject({ project: "demo", tags: ["Demo"] });
    expect(await t.tool("create_note", { title: "b", notebook: "notes-project-gone" })).toEqual(
      { id: expect.any(String), title: "b", body: "", tags: ["Gone"], notebook: "Gone", source: "mcp", updatedAt: expect.any(String) });
    // Names for no notebook, before and after the migration
    for (const notebook of ["Senza categoria", "Toro Notes", "toro notes"]) {
      const created = await t.tool("create_note", { title: "c", notebook, date: null });
      expect(created).not.toHaveProperty("tags");
      expect(t.notes.require(created.id)).toMatchObject({ tags: [], notebookSlug: null, date: null });
      // As a filter they find every note without a category, and no other
      const uncategorized = saved().filter(({ tags }) => !tags.length).map(({ id }) => id);
      expect(uncategorized.length).toBeLessThan(saved().length);
      expect((await t.tool("list_notes", { notebook })).map((n: { id: string }) => n.id)).toEqual(uncategorized);
      expect((await t.send("GET", `/api/notes?${new URLSearchParams({ notebook })}`)).body.map((n: { id: string }) => n.id)).toEqual(uncategorized);
    }
  });

  it("a tag that names a project chooses it for a new note and in an update, and so does projectSlug", async () => {
    const input = { title: "Domain", tags: ["Demo"], projectSlug: null };
    expect((await t.send("POST", "/api/notes", input)).body).toMatchObject({ projectId: t.project.id, tags: ["Demo"] });
    expect(await t.tool("create_note", input)).toMatchObject({ project: "demo" });
    const { id } = t.notes.create({ title: "Checkout", tags: ["Shop"] });
    const shop = t.codexService.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    await t.tool("update_note", { id, title: "Checkout page" });
    expect(t.notes.require(id)).toMatchObject({ projectId: null, notebookSlug: "shop" });
    await t.tool("update_note", { id, projectSlug: "shop" });
    expect(t.notes.require(id)).toMatchObject({ projectId: shop.id, notebookSlug: "notes-project-shop", tags: ["Shop"] });
    await t.send("PATCH", `/api/notes/${id}`, { tags: ["Home", "Demo"] });
    expect(t.notes.require(id)).toMatchObject({ projectId: t.project.id, tags: ["Home", "Demo"] });
  });

  it("uses the active project only when none is given", async () => {
    const ctx = { source: "brain" as const, projectScope: t.scope };
    t.codexService.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    expect(await t.tool("create_note", { title: "In" }, ctx)).toMatchObject({ project: "demo" });
    expect(await t.tool("create_note", { title: "Named", projectSlug: "shop" }, ctx)).toMatchObject({ project: "shop" });
    // Without a project mode, null and an absent project mean the same
    expect(await t.tool("create_note", { title: "Out", projectSlug: null })).not.toHaveProperty("project");
    const titles = async (args: object) => (await t.tool("list_notes", { ...args }, ctx)).map((n: { title: string }) => n.title);
    expect(await titles({})).toEqual(["In", "Roof"]);
    expect(await titles({ projectSlug: "shop" })).toEqual(["Named"]);
    // The tools that take an id work on every note, and never move it into the active project
    const [out] = t.notes.list({ query: "Out" });
    for (const [name, args] of [
      ["get_note", {}], ["update_note", { body: "x" }], ["append_to_note", { text: "y" }], ["delete_note", {}], ["restore_note", {}],
    ] as const) {
      expect([name, await t.tool(name, { id: out.id, ...args }, ctx)]).toEqual([name, expect.objectContaining({ id: out.id })]);
    }
    expect(t.notes.require(out.id)).toMatchObject({ body: "x\ny", projectId: null });
  });

  it("cannot leave the active project with an explicit null (P4)", async () => {
    const ctx = { source: "brain" as const, projectScope: t.scope };
    const message = "This chat works on the project demo. Leave projectSlug out, or name another project.";
    expect(await t.invoke("create_note", { title: "Out", projectSlug: null }, ctx)).toEqual({ ok: false, error: message });
    await expect(direct(t.operations.create, { title: "Out", projectSlug: null }, ctx)).rejects.toMatchObject({ statusCode: 400, message });
    expect(saved()).toEqual([before]);
    // Taking an existing note out of its project was always possible
    await t.tool("update_note", { id: before.id, projectSlug: null }, ctx);
    expect(t.notes.require(before.id).projectId).toBeNull();
  });

  it("is told when the active project was removed during the turn (O7)", async () => {
    t.codexService.removeProject("demo");
    const unlinked = saved();
    for (const [name, args] of [["list_notes", {}], ["create_note", { title: "x", tags: ["Demo"] }]] as const) {
      expect(await t.invoke(name, args, { source: "brain", projectScope: t.scope }))
        .toEqual({ ok: false, error: "Unknown project. It may have been removed." });
    }
    // A direct caller gets the error class of the service (E2)
    for (const [operation, input] of [[t.operations.list, {}], [t.operations.create, { title: "x" }]] as [AnyOperation, object][]) {
      const failure = await direct(operation, input, { projectScope: t.scope }).catch((err) => err);
      expect(failure).toBeInstanceOf(NoteInputError);
      expect(failure).toMatchObject({ name: "NoteInputError", statusCode: 400 });
    }
    expect(saved()).toEqual(unlinked);
  });
});

describe("permissions and exposure stay as they were (V5)", () => {
  it("kinds, tools and routes", async () => {
    const tools = t.toolRegistry.listTools().filter((x) => x.category === "notes");
    // The order is also the one in prompts and in OpenAPI
    expect(tools.map((x) => [x.name, x.kind])).toEqual([
      ["list_notes", "read"], ["get_note", "read"], ["list_notebooks", "read"], ["create_note", "safe_write"], ["update_note", "safe_write"],
      ["append_to_note", "safe_write"], ["delete_note", "safe_write"], ["restore_note", "safe_write"],
    ]);
    expect(tools.map((x) => [x.hideFromBrain, x.brainOnly, x.compactOutput])).toEqual(tools.map(() => [undefined, undefined, undefined]));
    expect(Object.values(t.operations).map(({ http }) => `${http!.method} ${http!.path}`)).toEqual([
      "GET /api/notes", "GET /api/notes/:id", "GET /api/notebooks", "POST /api/notes", "PATCH /api/notes/:id",
      "POST /api/notes/:id/append", "DELETE /api/notes/:id", "POST /api/notes/:id/restore",
    ]);
  });

  it("every caller may use all eight tools, also in project mode", async () => {
    const names = t.toolRegistry.listTools().filter(({ category }) => category === "notes").map(({ name }) => name);
    expect(names).toHaveLength(8);
    for (const source of ["mcp", "brain", "api"] as const) {
      for (const projectScope of source === "brain" ? [undefined, t.scope] : [undefined]) {
        const ctx = { source, projectScope };
        const { id } = await t.tool("create_note", { title: "x" }, ctx);
        expect((await t.tool("list_notes", {}, ctx)).map((n: { id: string }) => n.id)).toContain(id);
        expect(await t.tool("list_notebooks", {}, ctx)).toContainEqual(expect.objectContaining({ name: "Demo" }));
        const byId = {
          get_note: {}, update_note: { body: "one" }, append_to_note: { text: "two" }, delete_note: {}, restore_note: {},
        };
        for (const [name, args] of Object.entries(byId)) {
          expect([name, await t.tool(name, { id, ...args }, ctx)]).toEqual([name, expect.objectContaining({ id, title: "x" })]);
        }
        expect(t.notes.require(id)).toMatchObject({ body: "one\ntwo", status: "active", projectId: projectScope?.id ?? null });
        expect(["create_note", "list_notes", "list_notebooks", ...Object.keys(byId)].sort()).toEqual([...names].sort());
      }
    }
  });

  it("a model still gets the short result with the old field names", async () => {
    const { id } = t.notes.create({ body: `Long\n${"x".repeat(500)}`, tags: ["Work"], source: "app", sourceLabel: "Phone · Main" });
    const rest = { tags: ["Work"], notebook: "Work", source: "Phone · Main", updatedAt: expect.any(String) };
    expect(await t.tool("get_note", { id })).toEqual({ id, title: "Long", body: `Long\n${"x".repeat(500)}`, ...rest });
    expect(await t.tool("list_notes", { q: "long" }))
      .toEqual([{ id, title: "Long", body: `Long\n${"x".repeat(395)}…`, truncated: true, ...rest }]);
    expect(await t.tool("delete_note", { id: before.id })).toEqual({
      id: before.id, title: "Roof", body: "Call Anna", tags: ["Demo", "Home"], notebook: "Demo", date: "2030-01-10", project: "demo",
      status: "deleted", updatedAt: expect.any(String),
    });
  });
});

it("shows models the constraints of every field", () => {
  const spec = t.toolRegistry.buildOpenApiSpec("http://127.0.0.1") as any;
  const schema = (name: string) => spec.paths[`/api/tools/${name}`].post.requestBody.content["application/json"].schema;
  expect(schema("update_note")).toMatchObject({
    additionalProperties: false, required: ["id"],
    properties: {
      date: {
        anyOf: [{ anyOf: [{ type: "string", format: "date-time" }, { type: "string", format: "date" }] }, { type: "null" }],
        description: expect.stringContaining("Europe/Rome"),
      },
    },
  });
  expect(schema("create_note")).toMatchObject({ additionalProperties: false });
  // What null really does (C8): "chooses it for a new note" and "cannot leave the active project" above
  for (const name of ["create_note", "update_note"]) {
    expect(schema(name).properties.projectSlug.description).toMatch(/^null = no project, but a tag .* still selects it\. Only for a new note in project mode: .* null is refused\.$/);
  }
  expect(schema("create_note")).not.toHaveProperty("required");
  const catalog = t.toolRegistry.renderToolCatalogForPrompt().replace(/ \/\*.*?\*\//gs, "");
  expect(catalog).toContain(
    "- create_note(title?: string, body?: string, tags?: string[], notebook?: string | null, projectSlug?: string | null, date?: string | null) [safe_write]"
  );
});
