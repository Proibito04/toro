import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { registerOperations } from "../src/api/operations.adapter.js";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { createToroMcpServer, type McpServerDeps } from "../src/mcp/server.js";
import { defineOperation, execute } from "../src/operations/define.js";
import { T3_THREAD_STATUSES } from "../src/services/t3/t3.service.js";
import { buildAutomationTools } from "../src/tools/automations.js";
import { buildEmailTools } from "../src/tools/email.tools.js";
import { toTools } from "../src/tools/operations.adapter.js";
import { ToolRegistry, type ToolServices } from "../src/tools/registry.js";
import { AppError } from "../src/utils/errors.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const fields = {
  limit: z.number().int().max(5).optional(),
  dated: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  dueAt: z.string().nullable().optional(),
};
const input = z.object({ id: z.string(), ...fields }).strict();
const operations = {
  read: defineOperation({
    name: "read_sample", kind: "read", description: "Read.", input,
    http: { method: "GET", path: "/samples/:id" },
    run: (value) => value,
  }),
  update: defineOperation({
    name: "update_sample", kind: "safe_write", description: "Update.", input,
    http: { method: "PATCH", path: "/samples/:id" },
    tool: { category: "notes", present: (value: z.infer<typeof input>) => ({ seen: value }) },
    run: (value) => value,
  }),
};

function api() {
  const app = Fastify();
  registerOperations(app, operations);
  return app;
}

it("converts query strings, ignores the API key and lets the path win", async () => {
  const res = await api().inject("/samples/1?limit=3&dated=false&tags=a&api_key=secret&id=9");
  expect(res.json()).toEqual({ id: "1", limit: 3, dated: false, tags: ["a"] });
  expect((await api().inject({ method: "HEAD", url: "/samples/1?limit=3" })).statusCode).toBe(200);
});

it.each(["limit=abc", "limit=", "limit=9", "dated=yes", "nope=1"])("rejects ?%s", async (query) => {
  expect((await api().inject("/samples/1?" + query)).statusCode).toBe(400);
});

it("reads a JSON object from the body and keeps null apart from absent", async () => {
  const patch = async (payload?: object) => (await api().inject({ method: "PATCH", url: "/samples/1", payload })).json();
  expect(await patch({ dueAt: null, id: "9" })).toEqual({ id: "1", dueAt: null });
  expect(await patch()).toEqual({ id: "1" });
  expect(await patch(["x"])).toMatchObject({ statusCode: 400 });
  const nullBody = await api().inject({
    method: "PATCH", url: "/samples/1", headers: { "content-type": "application/json" }, payload: "null",
  });
  expect(nullBody.statusCode).toBe(400);
});

it("includes Zod issues on REST validation errors (E3)", async () => {
  const app = createApiServer(withOperations({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" }),
    logger: createLogger("silent"),
    memoryService: {}, approvalService: {}, conversationService: {}, emailService: {},
    codexService: {}, toolRegistry: {}, aiProvider: {}, brainService: {},
  } as unknown as ApiServerDeps));
  registerOperations(app, operations);
  const res = await app.inject("/samples/1?limit=9");
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: expect.stringContaining("limit"), issues: [{ path: ["limit"] }] });
});

it("keeps rejected values and unknown keys out of REST responses and logs (E5)", async () => {
  const secret = "a private message";
  const strict = z.object({
    mode: z.enum(["preview", "live"]).optional(),
    kind: z.literal("cron").optional(),
    range: z.union([z.enum(["day"]), z.object({ unit: z.enum(["week"]) }).strict()]).optional(),
  }).strict();
  const lines: string[] = [];
  const app = createApiServer(withOperations({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" }),
    logger: createLogger("info", { write: (line: string) => { lines.push(line); } }),
    memoryService: {}, approvalService: {}, conversationService: {}, emailService: {},
    codexService: {}, toolRegistry: {}, aiProvider: {}, brainService: {},
  } as unknown as ApiServerDeps));
  registerOperations(app, {
    create: defineOperation({
      name: "create_private_sample", kind: "safe_write", description: "Create.", input: strict,
      http: { method: "POST", path: "/private-samples" }, run: (value) => value,
    }),
  });
  const res = await app.inject({
    method: "POST", url: "/private-samples",
    payload: { mode: secret, kind: secret, range: { unit: secret, [secret]: 1 }, [secret]: 1, [`${secret} too`]: 1 },
  });
  expect(res.statusCode).toBe(400);
  expect(lines.join("")).toContain("HTTP API error");
  expect(res.body + lines.join("")).not.toContain(secret);
  // What was expected, and where, is still there
  expect(res.json().error).toContain("mode: Invalid enum value. Expected 'preview' | 'live'");
  expect(res.json().error).toContain("Allowed fields: mode, kind, range");
  expect(res.json().issues).toMatchObject([
    { code: "invalid_enum_value", path: ["mode"], options: ["preview", "live"], received: "[redacted]" },
    { code: "invalid_literal", path: ["kind"], expected: "cron", received: "[redacted]" },
    { code: "invalid_union", path: ["range"], unionErrors: [{}, { issues: [
      { path: ["range", "unit"], options: ["week"] },
      { code: "unrecognized_keys", path: ["range"], keys: ["[redacted]"] },
    ] }] },
    { code: "unrecognized_keys", path: [], keys: ["[redacted]", "[redacted]"], message: "Unrecognized key(s) in object" },
  ]);
});

it("logs an expected failure without its message, and an unexpected one as before (E4, E5)", async () => {
  const lines: string[] = [];
  const app = createApiServer(withOperations({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" }),
    logger: createLogger("info", { write: (line: string) => { lines.push(line); } }),
    memoryService: {}, approvalService: {}, conversationService: {}, emailService: {},
    codexService: { getProjectBySlug: () => null }, toolRegistry: {}, aiProvider: {}, brainService: {},
  } as unknown as ApiServerDeps));
  const failures: Record<string, [Error, status: number]> = {
    unavailable: [new AppError("hunter2", 503), 503],
    older: [Object.assign(new Error("hunter2"), { statusCode: 404 }), 404],
    upstream: [Object.assign(new Error("details"), { statusCode: 502 }), 502],
    bug: [new Error("details"), 400],
  };
  app.get<{ Params: { kind: string } }>("/failures/:kind", async (req) => { throw failures[req.params.kind][0]; });
  const entry = () => JSON.parse(lines.splice(0).join(""));
  for (const kind of ["unavailable", "older"]) {
    const [err, status] = failures[kind];
    const res = await app.inject(`/failures/${kind}?q=hunter2`);
    expect([res.statusCode, res.json()]).toEqual([status, { error: "hunter2" }]);
    expect(lines.join("")).not.toContain("hunter2");
    expect(entry()).toMatchObject({ level: 50, msg: "HTTP API error", statusCode: status, route: "/failures/:kind", err: { type: err.name } });
  }
  for (const kind of ["upstream", "bug"]) {
    const res = await app.inject(`/failures/${kind}`);
    expect([res.statusCode, res.json()]).toEqual([failures[kind][1], { error: "details" }]);
    expect(entry()).toMatchObject({ level: 50, msg: "HTTP API error", err: { type: "Error", message: "details", stack: expect.stringContaining("details") } });
  }
  // A route that is not migrated yet, and a body that is not JSON
  expect((await app.inject("/api/goals?projectSlug=hunter2")).json()).toEqual({ error: "Unknown project: hunter2" });
  const broken = await app.inject({ method: "POST", url: "/api/goals", headers: { "content-type": "application/json" }, payload: "hunter2" });
  expect(broken.statusCode).toBe(400);
  expect(lines).toHaveLength(2);
  expect(lines.join("")).not.toContain("hunter2");
  await app.close();
});

it("logs input that an older route refuses without repeating it, and answers as before (E5)", async () => {
  const lines: string[] = [];
  const database = createDatabase(":memory:");
  const app = createApiServer(withOperations({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" }), database,
    logger: createLogger("info", { write: (line: string) => { lines.push(line); } }),
    memoryService: {}, approvalService: {}, conversationService: {}, emailService: {}, t3Service: {},
    codexService: {}, toolRegistry: {}, aiProvider: {}, brainService: {},
  } as unknown as ApiServerDeps));
  const issue = (value: object) => JSON.stringify([value], null, 2);
  // The body of the answer is pinned with its text: the clients show it
  for (const [method, url, payload, route, error] of [
    ["POST", "/api/mobile/chatgpt-requests", { kind: "hunter2", id: "1" }, "/api/mobile/chatgpt-requests", issue({
      received: "hunter2", code: "invalid_enum_value", options: ["alert", "decision", "email"], path: ["kind"],
      message: "Invalid enum value. Expected 'alert' | 'decision' | 'email', received 'hunter2'",
    })],
    ["POST", "/api/email/accounts/hunter2/listening", { enabled: true, hunter2: 1 }, "/api/email/accounts/:slug/listening", issue({
      code: "unrecognized_keys", keys: ["hunter2"], path: [], message: "Unrecognized key(s) in object: 'hunter2'",
    })],
    ["GET", "/api/t3/threads?status=hunter2", undefined, "/api/t3/threads", issue({
      received: "hunter2", code: "invalid_enum_value", options: [...T3_THREAD_STATUSES], path: ["status", 0],
      message: `Invalid enum value. Expected ${T3_THREAD_STATUSES.map((s) => `'${s}'`).join(" | ")}, received 'hunter2'`,
    })],
  ] as [method: "GET" | "POST", url: string, payload: object | undefined, route: string, error: string][]) {
    const res = await app.inject({ method, url, payload });
    expect([res.statusCode, res.body]).toEqual([400, JSON.stringify({ error })]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("hunter2");
    expect(JSON.parse(lines.splice(0)[0])).toMatchObject({
      level: 50, msg: "HTTP API error", statusCode: 400, route, err: { type: "ZodError", stack: expect.stringContaining(" at ") },
    });
  }
  await app.close();
  database.close();
});

it("keeps rejected values and unknown keys out of tool errors and logs, and still says what fits (E5)", async () => {
  const secret = "a private message";
  const strict = z.object({
    mode: z.enum(["preview", "live"]).optional(),
    kind: z.literal("cron").optional(),
    worktree: z.object({ branch: z.string().optional(), base_ref: z.string().optional() }).strict().nullable().optional(),
    params: z.record(z.number()).optional(),
  }).strict();
  const run = vi.fn();
  const build = vi.spyOn(ToolRegistry.prototype as unknown as { buildAllTools(): unknown }, "buildAllTools");
  build.mockReturnValueOnce(toTools({
    create: defineOperation({
      name: "create_private_sample", kind: "safe_write", description: "Create.", input: strict, tool: { category: "notes" }, run,
    }),
    empty: defineOperation({
      name: "list_private_samples", kind: "read", description: "List.", input: z.object({}).strict(), tool: { category: "notes" }, run,
    }),
  }));
  const toolRegistry = new ToolRegistry(withOperations({ memoryService: {} } as unknown as ToolServices));
  build.mockRestore();
  const lines: string[] = [];
  const app = createApiServer(withOperations({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" }),
    logger: createLogger("trace", { write: (line: string) => { lines.push(line); } }),
    memoryService: {}, approvalService: {}, conversationService: {}, emailService: {},
    codexService: {}, toolRegistry, aiProvider: {}, brainService: {},
  } as unknown as ApiServerDeps));

  const args = { mode: secret, kind: secret, worktree: { [secret]: 1 }, params: { [secret]: "x" }, [secret]: 1, [`${secret} too`]: 1 };
  const error = 'Invalid arguments for "create_private_sample": ' + [
    "mode: Invalid enum value. Expected 'preview' | 'live'", 'kind: Invalid literal value, expected "cron"',
    "worktree: Unrecognized key(s) in object. Allowed fields: branch, base_ref", "params.[redacted]: Expected number, received string",
    "input: Unrecognized key(s) in object. Allowed fields: mode, kind, worktree, params",
  ].join("; ");
  for (const source of ["mcp", "api", "brain"] as const) {
    const ctx = { source, createdPendingActions: [], spawnedCodexTasks: [] };
    expect(await toolRegistry.invoke("create_private_sample", args, ctx)).toEqual({ ok: false, error });
    expect(await toolRegistry.invoke("list_private_samples", { [secret]: 1 }, ctx)).toEqual({
      ok: false, error: 'Invalid arguments for "list_private_samples": input: Unrecognized key(s) in object. Allowed fields: none',
    });
  }
  const res = await app.inject({ method: "POST", url: "/api/tools/create_private_sample", payload: args });
  expect([res.statusCode, res.json()]).toEqual([400, { error }]);
  // Here the MCP SDK refuses the input before invoke(), in its own words. Only the client that sent it may see them
  const mcp = await app.inject({
    method: "POST", url: "/mcp", headers: { accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_private_sample", arguments: args } },
  });
  expect(mcp.body).toContain('"isError":true');
  expect(run).not.toHaveBeenCalled();
  expect(lines.join("")).not.toContain(secret);
  await app.close();
});

it("names the accepted fields inside lists and alternatives, for attachments and automation triggers (T5)", async () => {
  const build = vi.spyOn(ToolRegistry.prototype as unknown as { buildAllTools(): unknown }, "buildAllTools");
  build.mockReturnValueOnce([
    ...buildEmailTools({} as Parameters<typeof buildEmailTools>[0]), ...buildAutomationTools({} as Parameters<typeof buildAutomationTools>[0]),
  ]);
  const registry = new ToolRegistry(withOperations({ memoryService: {} } as unknown as ToolServices));
  build.mockRestore();
  const errorOf = async (name: string, args: object) => {
    const result = await registry.invoke(name, args, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] });
    const error = (result as { error: string }).error;
    expect(error).not.toMatch(/hunter2|filname|expresion|acount|filtr\b|vale\b/);
    return error.replace(`Invalid arguments for "${name}": `, "");
  };
  const file = "path, filename, content_type | filename, content_base64, content_type";
  const mail = { account_slug: "me", to: "a@b.it", subject: "s", text: "t" };
  const unknown = "Unrecognized key(s) in object";
  for (const [attachment, problem] of [
    [{ path: "/a", filname: "hunter2" }, unknown], [{ filname: "hunter2", content_base64: "" }, "Invalid input"], [5, "Invalid input"],
  ]) {
    expect(await errorOf("propose_send_email", { ...mail, attachments: ["/ok", attachment] }))
      .toBe(`attachments.1: ${problem}. Allowed fields: ${file}`);
  }
  const triggers = "kind | kind, expression, timezone, misfire | kind, account, filter";
  const filter = "field, op, value | and | or";
  const is = { field: "subject", op: "is", value: "x" };
  for (const [trigger, error] of [
    [{ kind: "manual", hunter2: 1 }, `trigger: ${unknown}. Allowed fields: ${triggers}`],
    [{ kind: "cron", expresion: "0 9 * * 1", timezone: "Europe/Rome" }, `trigger: Invalid input. Allowed fields: ${triggers}`],
    [{ kind: "mail", account: "me", filtr: is }, `trigger: ${unknown}. Allowed fields: ${triggers}`],
    [{ kind: "mail", account: "me", filter: { ...is, vale: "hunter2" } }, `trigger.filter: ${unknown}. Allowed fields: ${filter}`],
    [{ kind: "mail", account: "me", filter: { and: [{ or: [{ ...is, vale: 1 }] }] } }, `trigger.filter.and.0.or.0: ${unknown}. Allowed fields: field, op, value`],
  ] as [object, string][]) {
    expect(await errorOf("propose_automation", { name: "Backup", handler: "h", version: 1, parameters: {}, trigger })).toBe(error);
  }
});

it("rejects duplicate tool names on startup (T3) and preserves constraints in OpenAPI (T4)", () => {
  const tools = toTools(operations);
  const spy = vi.spyOn(ToolRegistry.prototype as unknown as { buildAllTools(): unknown }, "buildAllTools");
  try {
    spy.mockReturnValueOnce([tools[0], tools[0]]);
    expect(() => new ToolRegistry(withOperations({ memoryService: {} } as unknown as ToolServices))).toThrow(/Duplicate tool/);

    spy.mockReturnValueOnce(tools);
    const registry = new ToolRegistry(withOperations({ memoryService: {} } as unknown as ToolServices));
    const spec = registry.buildOpenApiSpec("http://127.0.0.1:3456") as {
      paths: Record<string, { post: { requestBody: { content: { "application/json": { schema: Record<string, unknown> } } } } }>;
    };
    const schema = spec.paths["/api/tools/update_sample"].post.requestBody.content["application/json"].schema;
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", maximum: 5 },
        dueAt: { type: ["string", "null"] },
      },
    });
  } finally {
    spy.mockRestore();
  }
});

it("rejects unknown parameters in the registry itself, before the operation runs (T2)", async () => {
  const build = vi.spyOn(ToolRegistry.prototype as unknown as { buildAllTools(): unknown }, "buildAllTools");
  const run = vi.spyOn(operations.update, "run");
  try {
    build.mockReturnValueOnce(toTools(operations));
    const registry = new ToolRegistry(withOperations({ memoryService: {} } as unknown as ToolServices));
    for (const source of ["mcp", "api", "brain"] as const) {
      const invoke = (args: object) =>
        registry.invoke("update_sample", args, { source, createdPendingActions: [], spawnedCodexTasks: [] });
      run.mockClear();
      expect(await invoke({ id: "1", due_at: null })).toEqual({
        ok: false,
        error: 'Invalid arguments for "update_sample": input: Unrecognized key(s) in object. Allowed fields: id, limit, dated, tags, dueAt',
      });
      expect(run).not.toHaveBeenCalled();
      expect(await invoke({ id: "1", dueAt: null })).toEqual({ ok: true, data: { seen: { id: "1", dueAt: null } } });
    }
  } finally {
    build.mockRestore();
    run.mockRestore();
  }
});

it("validates every direct call", async () => {
  const ctx = { source: "telegram" as const, createdPendingActions: [] };
  await expect(execute(operations.update, { id: "1", limit: 9 }, ctx)).rejects.toMatchObject({
    statusCode: 400, issues: [{ path: ["limit"] }],
  });
});

it("exposes only operations with a tool, and MCP rejects unknown parameters", async () => {
  const tools = toTools(operations);
  expect(tools.map((t) => t.name)).toEqual(["update_sample"]);
  const toolRegistry = {
    listTools: () => tools,
    listExternalTools: () => [],
    invoke: async (_name: string, args: Record<string, unknown>, ctx: never) => ({ ok: true, data: await tools[0].execute(args, ctx) }),
  };
  const server = createToroMcpServer({ toolRegistry } as unknown as McpServerDeps);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (args: Record<string, unknown>) => client.callTool({ name: "update_sample", arguments: args });
  expect((await call({ id: "1", dueAt: null })).content).toEqual([{ type: "text", text: JSON.stringify({ seen: { id: "1", dueAt: null } }, null, 2) }]);
  expect((await call({ id: "1", due_at: null })).isError).toBe(true);
});
