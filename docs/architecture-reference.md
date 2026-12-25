# Reference code for phases 0 and 1

This file supports the [architecture rules](architecture.md), which come first if the two ever differ. Copy each file as it is, then make the edits listed for its phase. The code was type-checked and tested on `dev` at `b24a772`, with `docs/workflows` restored. If the files to edit have changed since then, adapt the edits and keep their effect.

Delete this file, and the links to it, when phase 1 is merged.

| File | Phase |
| --- | --- |
| `src/utils/errors.ts` | 0 |
| `src/operations/define.ts` | 0 |
| `src/api/operations.adapter.ts` | 0 |
| `src/tools/operations.adapter.ts` | 0 |
| `tests/operations.adapter.test.ts` | 0 |
| `tests/architecture.test.ts` | 0 |
| `src/contracts/reminder.ts` | 1 |
| `src/operations/reminders.ts` | 1 |
| `tests/reminder-operations.test.ts` | 1 |

## `src/utils/errors.ts`

```ts
import type { ZodIssue } from "zod";

/** An expected failure with a message that is safe to show to the caller. */
export class AppError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409 | 410 | 503) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidInputError extends AppError {
  constructor(message: string, readonly issues: ZodIssue[] = []) {
    super(message, 400);
  }

  static fromIssues(issues: ZodIssue[]) {
    return new InvalidInputError(issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "), issues);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) { super(message, 404); }
}

export class ConflictError extends AppError {
  constructor(message: string) { super(message, 409); }
}
```

## `src/operations/define.ts`

```ts
import type { AnyZodObject, z } from "zod";
import type { PendingActionRow } from "../db/schema.js";
import { InvalidInputError } from "../utils/errors.js";

export type OperationKind = "read" | "safe_write" | "permission_required";
export type ToolCategory =
  | "conversations" | "second_brain" | "notes" | "email" | "codex" | "t3" | "calendar" | "contacts" | "garmin";

export interface OperationContext {
  source: "api" | "mcp" | "brain" | "telegram";
  conversationId?: string;
  /** Telegram project mode: the active project. */
  projectScope?: { id: string; slug: string };
  /** An operation that proposes an action adds it here. */
  createdPendingActions: PendingActionRow[];
}

export interface Operation<S extends AnyZodObject, R> {
  /** Stable snake_case id. Also the tool name. */
  name: string;
  kind: OperationKind;
  /** Written for a model that must decide when to call it. */
  description: string;
  input: S;
  /** Absent = no REST route. */
  http?: { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; status?: 200 | 201; bodyLimit?: number };
  /** Absent = not a tool for MCP, the brain or /api/tools. */
  tool?: {
    category: ToolCategory;
    /** Smaller result for models. REST and Telegram always get the full one. */
    present?: (result: R) => unknown;
    hideFromBrain?: boolean;
    brainOnly?: boolean;
    compactOutput?: boolean;
  };
  run(input: z.output<S>, ctx: OperationContext): R | Promise<R>;
}

export type AnyOperation = Operation<any, any>;
/** What a resource factory returns. */
export type Operations = Record<string, AnyOperation>;

export function defineOperation<S extends AnyZodObject, R>(operation: Operation<S, R>): Operation<S, R> {
  return operation;
}

/** The one way to run an operation outside the tool registry. Always validates. */
export async function execute<S extends AnyZodObject, R>(
  operation: Operation<S, R>,
  input: z.input<S>,
  ctx: OperationContext
): Promise<R> {
  const parsed = operation.input.safeParse(input);
  if (!parsed.success) throw InvalidInputError.fromIssues(parsed.error.issues);
  return operation.run(parsed.data, ctx);
}
```

## `src/api/operations.adapter.ts`

```ts
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z, type AnyZodObject, type ZodTypeAny } from "zod";
import { execute, type Operations } from "../operations/define.js";
import { InvalidInputError } from "../utils/errors.js";

export function registerOperations(app: FastifyInstance, operations: Operations): void {
  for (const operation of Object.values(operations)) {
    const { http } = operation;
    if (!http) continue;
    app.route({
      method: http.method,
      url: http.path,
      ...(http.bodyLimit ? { bodyLimit: http.bodyLimit } : {}),
      handler: async (req, reply) => {
        const result = await execute(operation, requestInput(operation.input, http.method, req), {
          source: "api",
          createdPendingActions: [],
        });
        reply.code(http.status ?? 200);
        return result;
      },
    });
  }
}

/** GET and DELETE read the query string, POST and PATCH the JSON body. Path parameters always win. */
function requestInput(schema: AnyZodObject, method: string, req: FastifyRequest): Record<string, unknown> {
  const params = req.params as Record<string, string>;
  // The declared method: Fastify also answers HEAD on every GET route
  if (method === "GET" || method === "DELETE") {
    // The API key can arrive in the query string. It is authentication, never input
    const { api_key: _key, ...query } = req.query as Record<string, unknown>;
    return { ...coerceQuery(schema, query), ...params };
  }
  const body = req.body === undefined ? {} : req.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new InvalidInputError("Send a JSON object.");
  }
  return { ...body, ...params };
}

/** Query strings carry text only. Contracts stay strict, so the conversion lives here. */
function coerceQuery(schema: AnyZodObject, query: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(query).map(([key, value]) => {
      let type = schema.shape[key] as ZodTypeAny | undefined;
      while (type instanceof z.ZodOptional || type instanceof z.ZodNullable) type = type.unwrap() as ZodTypeAny;
      if (type instanceof z.ZodArray) {
        const items = Array.isArray(value) ? value : [value];
        return [key, items.map((item) => coerceScalar(type.element as ZodTypeAny, item))];
      }
      return [key, coerceScalar(type, value)];
    })
  );
}

function coerceScalar(type: ZodTypeAny | undefined, value: unknown): unknown {
  while (type instanceof z.ZodOptional || type instanceof z.ZodNullable) type = type.unwrap() as ZodTypeAny;
  if (type instanceof z.ZodNumber && typeof value === "string" && value.trim()) return Number(value);
  if (type instanceof z.ZodBoolean && (value === "true" || value === "false")) return value === "true";
  return value;
}
```

## `src/tools/operations.adapter.ts`

```ts
import type { AnyOperation, Operations } from "../operations/define.js";
import type { ToolDefinition } from "./define.js";

export function toTools(operations: Operations): ToolDefinition[] {
  return Object.values(operations).filter((operation) => operation.tool).map(toTool);
}

/** ToolRegistry.invoke() has already validated the arguments with `schema`. */
function toTool(operation: AnyOperation): ToolDefinition {
  const { present, ...options } = operation.tool!;
  return {
    ...options,
    name: operation.name,
    kind: operation.kind,
    description: operation.description,
    shape: operation.input.shape,
    // The operation's own schema: rebuilding it from the shape would lose .strict()
    schema: operation.input,
    execute: async (args, ctx) => {
      const result = await operation.run(args, ctx);
      return present ? present(result) : result;
    },
  };
}
```

## Phase 0 edits to existing files

First add `zod-to-json-schema` as a direct dependency with Bun. It is already in the lockfile through the MCP SDK.

```ts
// src/tools/define.ts: share the types instead of repeating them
import type { OperationKind, ToolCategory } from "../operations/define.js";
category: ToolCategory;
kind: OperationKind | "async_task";

// src/mcp/server.ts, replacing server.tool(...) for native tools
server.registerTool(
  tool.name,
  { description: tool.description, inputSchema: tool.schema, annotations },
  async (args) => { /* unchanged */ }
);

// src/tools/registry.ts: import { zodToJsonSchema } from "zod-to-json-schema" and drop zodShapeToJsonSchema.
// In the constructor (T3):
if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);

// src/tools/registry.ts, used by buildOpenApiSpec in place of zodShapeToJsonSchema (T4)
function inputJsonSchema(tool: ToolDefinition): Record<string, unknown> {
  const { $schema: _dialect, ...schema } = zodToJsonSchema(tool.schema, { $refStrategy: "none" }) as Record<string, unknown>;
  return schema;
}

// src/mcp/json-schema-to-zod.ts: delete zodShapeToJsonSchema and unwrapZodToJsonProp (T4).
// tests/mcp-hub.test.ts: migrate the zodShapeToJsonSchema test to ToolRegistry.buildOpenApiSpec instead of deleting it.

// src/api/server.ts: import { InvalidInputError } from "../utils/errors.js". In setErrorHandler (E3):
const issues = err instanceof InvalidInputError && err.issues.length ? err.issues : undefined;
void reply.code(statusCode).send({ error: message, ...(issues && { issues }) });
```

## `tests/operations.adapter.test.ts`

```ts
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
```

## `tests/architecture.test.ts`

```ts
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const files = (dir: string, exts = [".ts"]): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(path.join(dir, e.name), exts) : exts.some((ext) => e.name.endsWith(ext)) ? [path.join(dir, e.name)] : [])
    : [];
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "");
const norm = (p: string) => p.replace(/\\/g, "/");
const importsOf = (file: string) =>
  [...stripComments(fs.readFileSync(file, "utf8")).matchAll(/(?:from\s+|import\s*\(?\s*)["']([^"']+)["']/g)].map(([, spec]) =>
    spec.startsWith(".") ? norm(path.relative("src", path.resolve(path.dirname(file), spec))) : spec);

/** Existing violations. Remove entries, never add one. */
const LEGACY = new Set([
  "services/brain.service.ts -> bot/tool-status.js",
  "services/brain.service.ts -> tools/registry.js",
  "services/job-tracker.service.ts -> bot/rich.js",
]);

const RULES: Array<[layer: string, forbidden: RegExp]> = [
  ["contracts", /^(?!zod$|contracts\/)/],
  ["operations", /^(api|bot|tools|mcp|automations)\/|^(db\/client(\.js)?$|fastify|grammy|@modelcontextprotocol|drizzle-orm|better-sqlite3)/],
  ["services", /^(api|bot|tools|operations)\/|^(fastify|grammy)/],
];

it.each(RULES)("src/%s imports only the layers below it", (layer, forbidden) => {
  const found = files(path.join("src", layer)).flatMap((file) =>
    importsOf(file).filter((spec) => forbidden.test(spec)).map((spec) => `${norm(path.relative("src", file))} -> ${spec}`));
  expect(found.filter((line) => !LEGACY.has(line))).toEqual([]);
});

it("web/src imports only types from src/contracts (W1)", () => {
  const found = files(path.join("web", "src"), [".ts", ".svelte"]).flatMap((file) => {
    const src = stripComments(fs.readFileSync(file, "utf8"));
    return [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].flatMap((match) => {
      if (!match[1].startsWith(".")) return [];
      const target = norm(path.relative("src", path.resolve(path.dirname(file), match[1])));
      if (target.startsWith("..")) return [];
      // The statement starts at the last import or export keyword up to the path
      const before = src.slice(0, match.index + match[0].length);
      const start = [...before.matchAll(/\b(?:import|export)\b/g)].at(-1)?.index ?? 0;
      const typeOnly = /^import\s+type\b/.test(before.slice(start));
      return typeOnly && target.startsWith("contracts/") ? [] : [`${norm(path.relative("web", file))} -> ${target}`];
    });
  });
  expect(found).toEqual([]);
});
```

## `src/contracts/reminder.ts`

```ts
import { z } from "zod";

export const reminderRecurrence = z.enum(["none", "daily", "weekly", "monthly"]);
const dateTime = z.string().datetime({ offset: true });

/** Every field a caller may write. No defaults here: see "Patch semantics". */
export const reminderFields = z.object({
  title: z.string().trim().min(1),
  dueAt: dateTime.nullable().describe("ISO-8601 date-time with offset, e.g. 2026-12-18T15:00:00+01:00. null = no date."),
  notes: z.string(),
  recurrence: reminderRecurrence,
  categories: z.array(z.string()).describe("Complete list, replaces the current one. [] clears it."),
  list: z.string().trim().min(1).nullable().describe("Legacy category alias. null = clear."),
  projectSlug: z.string().min(1).nullable().describe("null = no project."),
  goalId: z.string().min(1).nullable().describe("null = no goal."),
});

export const reminderIdInput = z.object({ id: z.string().min(1) }).strict();

export const createReminderInput = reminderFields
  .partial()
  .required({ title: true })
  .extend({
    sourceMessageId: z.string().min(1).optional()
      .describe("Toro id (msg_...) of the incoming chat message it comes from. Keeps the sender and source."),
  })
  .strict();

export const proposeReminderInput = createReminderInput.omit({ goalId: true });

export const updateReminderInput = reminderFields.partial().merge(reminderIdInput).strict();

/** Both fields are optional: the operation decides which one wins. */
export const snoozeReminderInput = reminderIdInput.extend({
  minutes: z.number().int().min(1).max(525_600).optional(),
  until: dateTime.optional().describe("Moves it to this time. Wins over minutes."),
});

export const listRemindersInput = z
  .object({
    status: z.enum(["open", "pending", "notified", "done", "cancelled", "deleted", "all"])
      .describe('Default "open". "deleted" and "cancelled" mean the same.'),
    category: z.string().describe("Exact category, case insensitive. Empty for uncategorized."),
    list: z.string().describe("Legacy category alias."),
    projectSlug: z.string().min(1),
    contactId: z.string().min(1).describe("Only tasks from this CardDAV contact, across platforms."),
    dueBefore: dateTime.describe("Only reminders due before this time."),
    dated: z.boolean().describe("true = only with a date, false = only without."),
    q: z.string().describe("Text in the title, notes, categories or source, including sender names."),
    limit: z.number().int().min(1),
  })
  .partial()
  .strict();

export type CreateReminderInput = z.infer<typeof createReminderInput>;
export type UpdateReminderInput = z.infer<typeof updateReminderInput>;
export type ListRemindersInput = z.infer<typeof listRemindersInput>;
```

## `src/operations/reminders.ts`

```ts
import { z } from "zod";
import {
  createReminderInput, listRemindersInput, proposeReminderInput, reminderIdInput, snoozeReminderInput, updateReminderInput,
} from "../contracts/reminder.js";
import type { ReminderRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import { taggedTitle } from "../services/categories.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import { isOpenReminder, reminderSourceOfMessage, type ReminderService } from "../services/reminder.service.js";
import { InvalidInputError } from "../utils/errors.js";
import { defineOperation, type OperationContext } from "./define.js";

export interface ReminderOperationDeps {
  reminderService: ReminderService;
  approvalService: ApprovalService;
  codexService: Pick<CodexService, "getProjectBySlug" | "getProjectById">;
  reminderLists?: ReminderListCatalog;
  conversationService?: ConversationService;
}

const PROPOSAL_TTL_MINUTES = 7 * 24 * 60;
const noInput = z.object({}).strict();

export function createReminderOperations(deps: ReminderOperationDeps) {
  const { reminderService, approvalService, codexService, reminderLists } = deps;
  const category = "second_brain" as const;

  // ---- References: absent stays absent, null clears, unknown is an error (O7) ----
  const projectId = (slug: string | null | undefined) => {
    if (slug == null) return slug;
    const project = codexService.getProjectBySlug(slug);
    if (!project) throw new InvalidInputError(`Unknown project: ${slug}`);
    return project.id;
  };
  /** In project mode, new and listed reminders belong to the active project unless another is given. */
  const scopedProjectId = (slug: string | null | undefined, ctx: OperationContext) =>
    slug === undefined ? ctx.projectScope?.id : projectId(slug);
  const listSlug = async (list: string | null | undefined) => {
    if (list === undefined) return undefined;
    if (!list?.trim()) return null;
    return reminderLists ? (await reminderLists.resolve(list)).slug : list.trim();
  };

  /** Hashtags become categories only in text typed to the brain. */
  const titleFields = (fields: { title: string; categories?: string[] }, ctx: OperationContext) =>
    ctx.source === "brain" ? taggedTitle(fields.title, fields.categories) : fields;

  // ---- What a model sees ----
  const present = (r: ReminderRow) => ({
    id: r.id,
    title: r.title,
    due: r.dueAt,
    status: isOpenReminder(r) ? "open" : r.status === "cancelled" ? "deleted" : "done",
    categories: r.categories,
    list: reminderLists?.nameOf(r.listSlug) ?? r.listSlug ?? "Senza categoria",
    ...(r.notes ? { notes: r.notes } : {}),
    ...(r.recurrence !== "none" ? { recurrence: r.recurrence } : {}),
    ...(r.projectId ? { project: codexService.getProjectById(r.projectId)?.slug ?? r.projectId } : {}),
    ...(r.source !== "me" || r.contactId ? { source: r.sourceLabel ?? r.source } : {}),
    ...(r.contactId ? { contactId: r.contactId } : {}),
    ...(r.sourceMessageId ? { sourceConversationId: r.sourceConversationId, sourceMessageId: r.sourceMessageId } : {}),
    ...(r.completedAt ? { completedAt: r.completedAt } : {}),
  });

  return {
    list: defineOperation({
      name: "list_reminders",
      kind: "read",
      description:
        "List the owner's reminders, i.e. his TODOs (also on his phone's task app). Default: open ones, dated first by due time, then undated. In project mode, defaults to the active project.",
      input: listRemindersInput,
      http: { method: "GET", path: "/api/reminders" },
      tool: { category, present: (rows: ReminderRow[]) => rows.map(present) },
      run: async ({ status = "open", list, projectSlug, q, limit, ...filter }, ctx) =>
        reminderService.list({
          ...filter,
          status: status === "deleted" ? "cancelled" : status,
          listSlug: await listSlug(list),
          projectId: scopedProjectId(projectSlug, ctx) ?? undefined,
          query: q,
          // The Android list asks for more rows as it grows. A model's context cannot
          limit: ctx.source === "api" ? limit : Math.min(limit ?? 50, 200),
        }),
    }),

    get: defineOperation({
      name: "get_reminder",
      kind: "read",
      description: "One reminder by id.",
      input: reminderIdInput,
      http: { method: "GET", path: "/api/reminders/:id" },
      run: ({ id }) => reminderService.require(id),
    }),

    categories: defineOperation({
      name: "list_reminder_categories",
      kind: "read",
      description: "Reminder categories in use, with open counts.",
      input: noInput,
      http: { method: "GET", path: "/api/reminder-categories" },
      run: () => reminderService.categoriesInUse(),
    }),

    lists: defineOperation({
      name: "list_reminder_lists",
      kind: "read",
      description: "Reminder categories with open counts. A task may have several categories on the same calendar.",
      input: noInput,
      http: { method: "GET", path: "/api/reminder-lists" },
      tool: { category },
      run: async () => (reminderLists ? await reminderLists.lists() : reminderService.categoriesInUse()),
    }),

    create: defineOperation({
      name: "create_reminder",
      kind: "safe_write",
      description:
        "Add a reminder/TODO the owner asked for. With dueAt Toro pings him on Telegram at that time; without, it is a plain TODO. It also shows in his phone's task app. If he did not ask for it, use propose_reminder instead.",
      input: createReminderInput,
      http: { method: "POST", path: "/api/reminders", status: 201 },
      tool: { category, present },
      run: async ({ projectSlug, list, sourceMessageId, ...fields }, ctx) =>
        reminderService.create({
          ...fields,
          ...titleFields(fields, ctx),
          listSlug: await listSlug(list),
          projectId: scopedProjectId(projectSlug, ctx),
          ...(sourceMessageId
            ? reminderSourceOfMessage(deps.conversationService, sourceMessageId)
            : {
                source: ctx.source === "api" || ctx.source === "mcp" ? ctx.source : "me",
                sourceConversationId: ctx.conversationId ?? null,
              }),
        }),
    }),

    propose: defineOperation({
      name: "propose_reminder",
      kind: "permission_required",
      description:
        "Suggest a reminder/TODO the owner did not ask for (you noticed a deadline, a promise, an appointment). He approves it with a button before it is added.",
      input: proposeReminderInput,
      tool: { category },
      run: async ({ projectSlug, list, sourceMessageId, ...fields }, ctx) => {
        const project = scopedProjectId(projectSlug, ctx) ?? null;
        const origin = sourceMessageId
          ? reminderSourceOfMessage(deps.conversationService, sourceMessageId)
          : { source: "toro", sourceLabel: "Toro", sourceConversationId: ctx.conversationId ?? null };
        const action = approvalService.createPendingAction({
          actionType: "create_reminder",
          projectId: project,
          sourceConversationId: origin.sourceConversationId,
          // Stored: reminderInputFromPayload must keep reading these names (D8)
          payload: {
            ...fields,
            ...titleFields(fields, ctx),
            dueAt: fields.dueAt ?? null,
            notes: fields.notes ?? "",
            listSlug: (await listSlug(list)) ?? null,
            projectId: project,
            ...origin,
          },
          previewText: `TODO${fields.dueAt ? ` (${fields.dueAt})` : ""}: ${fields.title}${sourceMessageId ? ` · ${origin.sourceLabel}` : ""}`,
          requestedBy: ctx.source === "mcp" || ctx.source === "api" ? ctx.source : "brain",
          ttlMinutes: PROPOSAL_TTL_MINUTES,
        });
        ctx.createdPendingActions.push(action);
        return { status: "pending_confirmation", actionId: action.id, preview: action.previewText };
      },
    }),

    update: defineOperation({
      name: "update_reminder",
      kind: "safe_write",
      description: "Change a reminder. Send only the fields to change.",
      input: updateReminderInput,
      http: { method: "PATCH", path: "/api/reminders/:id" },
      tool: { category, present },
      run: async ({ id, projectSlug, list, ...patch }, ctx) => {
        const current = reminderService.require(id);
        const tagged = ctx.source === "brain" && patch.title?.includes("#")
          ? taggedTitle(patch.title, patch.categories ?? current.categories)
          : {};
        return reminderService.update(id, {
          ...patch,
          ...tagged,
          listSlug: await listSlug(list),
          projectId: projectId(projectSlug),
        });
      },
    }),

    complete: defineOperation({
      name: "complete_reminder",
      kind: "safe_write",
      description: "Mark a reminder/TODO done (a recurring one moves on to its next occurrence).",
      input: reminderIdInput,
      http: { method: "POST", path: "/api/reminders/:id/complete" },
      tool: {
        category,
        present: ({ completed, nextReminder }: ReturnType<ReminderService["complete"]>) => ({
          completed: present(completed),
          next: nextReminder ? present(nextReminder) : null,
        }),
      },
      run: ({ id }) => reminderService.complete(id),
    }),

    reopen: defineOperation({
      name: "reopen_reminder",
      kind: "safe_write",
      description: "Reopen a done reminder, or bring back a deleted one.",
      input: reminderIdInput,
      http: { method: "POST", path: "/api/reminders/:id/reopen" },
      tool: { category, present },
      run: ({ id }) => reminderService.reopen(id),
    }),

    snooze: defineOperation({
      name: "snooze_reminder",
      kind: "safe_write",
      description: "Postpone a reminder: by minutes (default 60), or until a given time.",
      input: snoozeReminderInput,
      http: { method: "POST", path: "/api/reminders/:id/snooze" },
      tool: { category, present },
      run: ({ id, minutes = 60, until }) =>
        until ? reminderService.snoozeUntil(id, until) : reminderService.snooze(id, minutes),
    }),

    delete: defineOperation({
      name: "delete_reminder",
      kind: "safe_write",
      description: "Delete a reminder/TODO (also from the phone). reopen_reminder brings it back.",
      input: reminderIdInput,
      http: { method: "DELETE", path: "/api/reminders/:id" },
      tool: { category, present },
      run: ({ id }) => reminderService.delete(id),
    }),
  };
}
```

## `tests/reminder-operations.test.ts`

```ts
import os from "node:os";
import { beforeEach, expect, it } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { execute } from "../src/operations/define.js";
import { createReminderOperations } from "../src/operations/reminders.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import type { ReminderRow } from "../src/db/schema.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";

function setup() {
  const database = createDatabase(":memory:");
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
  const logger = createLogger("silent");
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const services = { conversationService, memoryService, emailService, codexService, approvalService };
  const toolRegistry = new ToolRegistry(services);
  const app = createApiServer({
    ...services, config, logger, toolRegistry, aiProvider: {} as never, brainService: {} as never,
  });
  const reminders = memoryService.reminders;
  const operations = createReminderOperations({ reminderService: reminders, approvalService, codexService, conversationService });
  const project = codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
  return { app, toolRegistry, operations, reminders, project };
}

let t: ReturnType<typeof setup>;
let before: ReminderRow;
beforeEach(() => {
  t = setup();
  before = t.reminders.create({ title: "Call", notes: "n", dueAt: "2030-01-10T10:00:00Z", projectId: t.project.id });
});

// V1
it.each([{ recurrence: "yearly" }, { projectSlug: "typo" }, { goalId: "missing" }, { due_at: null }, { title: " " }, { dueAt: "tomorrow" }])(
  "rejects %j everywhere and changes nothing",
  async (bad) => {
    const rest = await t.app.inject({ method: "PATCH", url: `/api/reminders/${before.id}`, payload: bad });
    expect(rest.statusCode).toBe(400);
    expect(rest.json().error).not.toContain("FOREIGN KEY");
    const ctx = { createdPendingActions: [], spawnedCodexTasks: [] };
    for (const source of ["mcp", "brain", "api"] as const) {
      expect(await t.toolRegistry.invoke("update_reminder", { id: before.id, ...bad }, { ...ctx, source })).toMatchObject({ ok: false });
    }
    await expect(execute(t.operations.update, { id: before.id, ...bad } as never, { ...ctx, source: "telegram" }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(t.reminders.require(before.id)).toEqual(before);
  }
);

// V2
it("changes only what was sent", async () => {
  const patch = async (payload: object) =>
    (await t.app.inject({ method: "PATCH", url: `/api/reminders/${before.id}`, payload })).json();
  const { updatedAt: _a, ...expected } = { ...before, dueAt: null };
  expect(await patch({ dueAt: null })).toMatchObject(expected);
  expect(await patch({ projectSlug: null })).toMatchObject({ title: "Call", notes: "n", projectId: null });
});

// The Android list grows by 100 rows at a time
it("does not apply the limit for models to REST", async () => {
  for (let i = 0; i < 210; i++) t.reminders.create({ title: `r${i}` });
  expect((await t.app.inject("/api/reminders?limit=501")).json()).toHaveLength(211);
  const listed = await t.toolRegistry.invoke("list_reminders", { limit: 501 }, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] });
  expect((listed as { data: unknown[] }).data).toHaveLength(200);
});

// V4: REST status codes and response shapes stay unchanged for web and Android
it("keeps REST status codes and response shapes across reminder endpoints (V4)", async () => {
  const created = await t.app.inject({ method: "POST", url: "/api/reminders", payload: { title: "Pay rent", dueAt: "2030-02-01T09:00:00Z" } });
  expect(created.statusCode).toBe(201);
  const row = created.json();
  expect(row).toMatchObject({ title: "Pay rent", status: "pending", source: "api", recurrence: "none", categories: [] });

  expect((await t.app.inject(`/api/reminders/${row.id}`)).statusCode).toBe(200);
  expect((await t.app.inject("/api/reminders?status=open&limit=100")).statusCode).toBe(200);
  expect((await t.app.inject("/api/reminder-categories")).statusCode).toBe(200);
  expect((await t.app.inject("/api/reminder-lists")).statusCode).toBe(200);
  expect((await t.app.inject({ method: "POST", url: `/api/reminders/${row.id}/snooze`, payload: { minutes: 30 } })).statusCode).toBe(200);

  const done = await t.app.inject({ method: "POST", url: `/api/reminders/${row.id}/complete`, payload: {} });
  expect(done.statusCode).toBe(200);
  expect(done.json()).toMatchObject({ completed: { id: row.id, status: "done" }, nextReminder: null });

  expect((await t.app.inject({ method: "POST", url: `/api/reminders/${row.id}/reopen`, payload: {} })).json()).toMatchObject({ status: "pending" });
  expect((await t.app.inject({ method: "DELETE", url: `/api/reminders/${row.id}` })).json()).toMatchObject({ status: "cancelled" });
});

// V5: permissions and tool exposure stay unchanged
it("keeps reminder tool kinds and HTTP-only routes unchanged (V5)", async () => {
  expect(t.toolRegistry.getTool("list_reminders")?.kind).toBe("read");
  expect(t.toolRegistry.getTool("list_reminder_lists")?.kind).toBe("read");
  expect(t.toolRegistry.getTool("propose_reminder")?.kind).toBe("permission_required");
  for (const name of ["create_reminder", "update_reminder", "complete_reminder", "reopen_reminder", "snooze_reminder", "delete_reminder"]) {
    expect(t.toolRegistry.getTool(name)?.kind).toBe("safe_write");
  }
  expect(t.toolRegistry.getTool("get_reminder")).toBeUndefined();
  expect(t.toolRegistry.getTool("list_reminder_categories")).toBeUndefined();

  const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
  const proposed = await t.toolRegistry.invoke("propose_reminder", { title: "Review bill" }, ctx);
  expect(proposed).toMatchObject({ ok: true, data: { status: "pending_confirmation" } });
  expect(ctx.createdPendingActions).toHaveLength(1);
  expect(t.reminders.list({ status: "open" })).toHaveLength(1);
});
```

## Phase 1 edits to existing files

```ts
// src/tools/reminder.tools.ts: the whole file
import { createReminderOperations, type ReminderOperationDeps } from "../operations/reminders.js";
import { toTools } from "./operations.adapter.js";

export const buildReminderTools = (deps: ReminderOperationDeps) => toTools(createReminderOperations(deps));

// src/api/reminders.routes.ts: replaces every /api/reminder* handler, ReminderBody, projectIdOf and listSlugOf
import type { FastifyInstance } from "fastify";
import { createReminderOperations } from "../operations/reminders.js";
import { registerOperations } from "./operations.adapter.js";
import type { ApiServerDeps } from "./server.js";

export function registerReminderRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  registerOperations(app, createReminderOperations({
    reminderService: deps.memoryService.reminders,
    approvalService: deps.approvalService,
    codexService: deps.codexService,
    reminderLists: deps.reminderLists,
    conversationService: deps.conversationService,
  }));
}

// src/bot/reminder-board.ts:
// - Create `ops = createReminderOperations(this.deps)` in the constructor body. A field initializer runs before `this.deps` is set.
// - Route reminder buttons (`d`, `u`, `x`, `z`, `T`, `L`, `p`) and typed-input edits (`rename`, `notes`, `due`, `newlist` in `consumeInput`)
//   through `execute(ops.<action>, input, { source: "telegram", createdPendingActions: [] })`.
// - Keep `quickAdd` on `reminderService.create` (it holds internal `projectId` and `listSlug`) and list it in the phase report (B1).
// - In `consumeInput` and `handleCallback` catch blocks, show `err.message` only for `AppError` or errors with a numeric `statusCode`;
//   log any other error and show a general message (B3).

// src/services/reminder.service.ts
export class ReminderInputError extends InvalidInputError {}

// Currently private (`class ReminderNotFoundError`); keep extending `NotFoundError` (export if imported by tests).
export class ReminderNotFoundError extends NotFoundError {
  constructor(id: string) {
    super(`Reminder not found: ${id}`);
  }
}

// ReminderPatch gains `goalId?: string | null`.
// create() calls checkGoal(input.goalId). update() calls it, then saves patch.goalId.
private checkGoal(id: string | null | undefined): void {
  if (id && !this.database.db.select({ id: goals.id }).from(goals).where(eq(goals.id, id)).get()) {
    throw new ReminderInputError(`Unknown goal: ${id}`);
  }
}
```

Also update callers, prompts and tests (K4):

- `src/services/brain.service.ts`: prompt reference `source_message_id` -> `sourceMessageId`.
- `src/tools/personal-data.tools.ts`: `get_contact_messages` description `contact_id` -> `contactId`.
- `src/bot/tool-status.ts`: add `projectSlug` and `q` to `TARGET_KEYS` (keep `project_slug` and `query` until the remaining tools migrate).
- Existing tests (`tests/reminders.test.ts`, `tests/reminder-dates.test.ts`, `tests/sender-contacts.test.ts`, `tests/brain-tool-loop.test.ts`): update tool parameter names (`id`, `dueAt`, `projectSlug`, `contactId`, `sourceMessageId`, `dueBefore`, `q`, `goalId`).
- `tests/api.test.ts`: remove the made-up `contactId` from the creation request, which is now a 400.
