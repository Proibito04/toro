import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { registerOperations } from "../src/api/operations.adapter.js";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createToroMcpServer, type McpServerDeps } from "../src/mcp/server.js";
import { defineOperation, execute } from "../src/operations/define.js";
import { toTools } from "../src/tools/operations.adapter.js";
import { ToolRegistry, type ToolServices } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";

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
  const app = createApiServer({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" }),
    logger: createLogger("silent"),
    memoryService: {}, approvalService: {}, conversationService: {}, emailService: {},
    codexService: {}, toolRegistry: {}, aiProvider: {}, brainService: {},
  } as unknown as ApiServerDeps);
  registerOperations(app, operations);
  const res = await app.inject("/samples/1?limit=9");
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: expect.stringContaining("limit"), issues: [{ path: ["limit"] }] });
});

it("rejects duplicate tool names on startup (T3) and preserves constraints in OpenAPI (T4)", () => {
  const tools = toTools(operations);
  const spy = vi.spyOn(ToolRegistry.prototype as unknown as { buildAllTools(): unknown }, "buildAllTools");
  try {
    spy.mockReturnValueOnce([tools[0], tools[0]]);
    expect(() => new ToolRegistry({ memoryService: {} } as unknown as ToolServices)).toThrow(/Duplicate tool/);

    spy.mockReturnValueOnce(tools);
    const registry = new ToolRegistry({ memoryService: {} } as unknown as ToolServices);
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
