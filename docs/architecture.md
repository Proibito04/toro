# Toro architecture rules

These rules apply to every new feature and to all code being migrated. **MUST** and **MUST NOT** are requirements. **SHOULD** allows an exception, stated in the commit message with its reason. Cite rules by their ID in reviews.

Older code breaks many of these rules. It is legacy, not an example to copy. When this document and existing code disagree, follow this document. If following it would change behaviour that section 10 protects, stop and ask the owner.

**Goal:** the parameters of an action are defined once. REST, MCP, the brain, Telegram and the web dashboard all use that definition.

## 1. Layers

```text
Web, Android ──> src/api    ──┐
MCP, brain ────> src/tools  ──┼──> src/operations ──> src/services ──> src/db
Telegram ──────> src/bot    ──┘         │
                                        └──> src/contracts (Zod only)
Sync, scheduler, triage, automations ──────> src/services
```

| Folder | Contains | MUST NOT import |
| --- | --- | --- |
| `src/contracts` | Input schemas and the types inferred from them | Anything except `zod` and other contracts |
| `src/operations` | One object per action: name, permissions, route, input, `run` | `api`, `bot`, `tools`, `mcp`, `automations`, Fastify, grammY, the MCP SDK, Drizzle, SQLite |
| `src/services` | Business rules, storage, connections, sync | `api`, `bot`, `tools`, `operations`, Fastify, grammY |
| `src/api` | HTTP only: authentication, routes, cookies, limits, streams | |
| `src/tools`, `src/mcp` | Turning operations into tools, tool policy | |
| `src/bot` | Telegram messages, buttons and conversation state | |

- **L1.** Business rules MUST live in a service. A rule is anything that must hold whichever surface is used.
- **L2.** Operations are for requests that enter Toro from outside. Internal callers (sync, scheduler, triage, approval handlers, automations) MUST call services directly.
- **L3.** An operation MUST NOT call another operation. Move the shared part into a service.
- **L4.** `tests/architecture.test.ts` enforces the import table. Its `LEGACY` list may only shrink.
- **L5.** Do not add business logic to `src/api/server.ts`, `src/tools/registry.ts` or `src/bot/telegram.bot.ts`. Put new code in a focused file.

### Classes or functions

- **S1.** Use a class when something owns state, a connection, timers or listeners: `ReminderService`, `WhatsAppService`. Pass its dependencies to the constructor.
- **S2.** Use plain objects and functions for everything else, including contracts, operations, adapters, formatting and calculations.
- **S3.** Do not create base classes or inheritance for operations, services or handlers. Error classes are the only exception.
- **S4.** Do not add a dependency injection container, decorators or a new HTTP framework. Fastify stays.

## 2. Contracts

One file per resource: `src/contracts/<resource>.ts`.

- **C1.** Every writable field MUST be defined once, in `<resource>Fields`. Create and update inputs are derived from it.
- **C2.** Types MUST come from `z.infer`. Do not write a second interface for the same input in a route, tool, bot file or web page.
- **C3.** Every input schema MUST end with `.strict()`, so that a misspelled field is an error.
- **C4.** Parameter names are camelCase. The resource's own ID is `id`. References are `<entity>Id`, or `projectSlug` for a project.
- **C5.** Date-times use `z.string().datetime({ offset: true })`. Calendar days without a time use `z.string().date()`. A contract never accepts free text such as "tomorrow". The surface converts it first.
- **C6.** A closed set of values MUST be a `z.enum`, exported when it is used elsewhere.
- **C7.** Contracts MUST NOT use `.default()`, `.transform()`, `.preprocess()` or `z.coerce`. Defaults belong in the service's `create`. Query string conversion belongs in the REST adapter. `.trim()` is allowed.
- **C8.** Use `.describe()` when the name and type do not say enough for a model to fill the field correctly. Include the meaning of `null` and `[]`.
- **C9.** Checks that need the database, such as "this project exists", belong in the operation or the service.

### Patch semantics

| Value in an update | Meaning |
| --- | --- |
| Field absent or `undefined` | Leave unchanged |
| `null` | Clear. Only for `.nullable()` fields |
| `[]` | Clear the list |
| Any other value | Replace. Lists are replaced as a whole |

- **C10.** An update MUST NOT change a field that the caller did not send.
- **C11.** An update MUST NOT accept a field and ignore it. Save it or leave it out of the contract.

## 3. Operations

One factory per resource: `create<Resource>Operations(deps)` in `src/operations/<resource>.ts`. It returns an object of operations.

- **O1.** Create every operation with `defineOperation`. `name` is `<verb>_<resource>` in snake_case and MUST be unique.
- **O2.** The factory MUST have no side effects and keep no state. Until `createCore` exists (section 11), REST and the tool registry may each call it.
- **O3.** `run` does three things: resolve references such as slugs, set the origin from `ctx`, and call a service. If it grows other logic, move that logic to a service.
- **O4.** `run` returns the full domain result. Use `tool.present` for a smaller version for models. `present` MUST NOT change data.
- **O5.** `http` and `tool` are opt-in. Without `http` there is no route. Without `tool`, neither MCP, the brain nor `/api/tools` can call it.
- **O6.** Read `ctx.source` only to record the origin, or for behaviour that belongs to one source, such as hashtags typed to the brain. Never use it to skip validation or a permission.
- **O7.** An unknown reference MUST throw. Never replace it with `null`.

| `kind` | Use it for |
| --- | --- |
| `read` | No change anywhere, including "mark as read" |
| `safe_write` | A reversible change to Toro's own data that the owner asked for |
| `permission_required` | Creating a proposal that the owner must approve |

Long-running work (`async_task`) is not covered yet. Keep it on `defineTool`.

### What is not an operation

Keep these as hand-written Fastify code: OAuth, `/mcp`, `/health`, `/openapi.json`, dashboard sessions, the email password page, server-sent events, WebSockets, remote browser views, owner-only automation routes, and approving or rejecting actions.

## 4. Surfaces

### REST

- **R1.** Routes for operations MUST be created by `registerOperations`. Do not write a handler that copies body fields.
- **R2.** `GET` and `DELETE` take input from the query string. `POST` and `PATCH` take it from the JSON body. Path parameters always win. `api_key` is authentication and is never passed as input.
- **R3.** Use these shapes:

| Action | Route | Status |
| --- | --- | --- |
| List | `GET /api/<resources>` | 200 |
| Read | `GET /api/<resources>/:id` | 200 |
| Create | `POST /api/<resources>` | 201 |
| Update | `PATCH /api/<resources>/:id` | 200 |
| Delete | `DELETE /api/<resources>/:id` | 200 |
| Other action | `POST /api/<resources>/:id/<verb>` | 200 |

- **R4.** Do not add new `/api/mobile/...` routes for an action that can be an operation. All clients share one route.
- **R5.** Authentication stays in the Fastify hooks. An operation never reads headers, cookies or keys.

### MCP, brain and `/api/tools`

- **T1.** Tools for operations MUST be created by `toTool`.
- **T2.** A tool MUST be registered and validated with its full schema (`tool.schema`), never one rebuilt from `tool.shape`. The rebuilt schema loses `.strict()`. MCP would then drop a misspelled field and report success with nothing changed.
- **T3.** Two tools with the same name MUST stop startup.
- **T4.** OpenAPI schemas MUST be generated from `tool.schema` with `zod-to-json-schema`. The older `zodShapeToJsonSchema` loses `null`.
- **T5.** Write the description for a model: when to call the tool, when to use another one, and what it does not do.

### Telegram

- **B1.** Buttons and commands that match an operation MUST call `execute(operation, input, ctx)` with `source: "telegram"`.
- **B2.** The bot owns text parsing, keyboards, confirmations and wording. It passes finished values to the operation.
- **B3.** Show the message of an `AppError` to the owner. For any other error, log it and show a general message.

```ts
await execute(ops.update, { id, dueAt: preset.iso }, { source: "telegram", createdPendingActions: [] });
```

### Web

- **W1.** Import input types from `src/contracts` with `import type`. Do not import anything else from the server.

```ts
import type { UpdateReminderInput } from '../../../src/contracts/reminder.js';
const payload = { id, dueAt: null } satisfies UpdateReminderInput;
```

- **W2.** Type-check every write payload against its contract. `id` goes in the path. It is harmless in the body.

### Android

- **A1.** Until models are generated from OpenAPI (section 11, phase 7), Android keeps hand-written models. A contract change that affects the app MUST update the Kotlin model, its tests and `android/scripts/fixture-server.ts` in the same change.
- **A2.** The server MUST keep working with the app version already installed on the phone.

## 5. Services, database and sync

- **D1.** The service enforces rules again when internal callers can break them. Contracts protect the outside edge only.
- **D2.** Changes that must succeed together go in one SQLite transaction. Do not wait for the network or a model inside it.
- **D3.** A new column needs all of these: `src/db/schema.ts`, the `CREATE TABLE` in `src/db/migrate.ts`, a guarded `ALTER TABLE` in `migrateColumns`, and a test that opens an older database. It MUST be nullable or have a default.
- **D4.** Migrations only add. Dropping or rewriting owner data needs approval.
- **D5.** Sync writes pass `origin: "sync"`, so they are not sent back as local changes.
- **D6.** Adding a key to `SyncedFields` changes the stored hash of every reminder. All of them then look edited and are pushed to CalDAV. Leave the key out while the field has its default value, and test that an untouched reminder keeps its hash.
- **D7.** Payloads of pending actions are stored in the database. Handlers MUST still accept payloads saved by the previous version.

## 6. Errors

| Case | Throw | Status |
| --- | --- | --- |
| Invalid input or unknown reference in the input | `InvalidInputError` | 400 |
| The addressed item does not exist | `NotFoundError` | 404 |
| The item changed, or its state does not allow this | `ConflictError` | 409 |
| Not allowed | `AppError(message, 403)` | 403 |
| Expired | `AppError(message, 410)` | 410 |
| Integration off or unreachable | `AppError(message, 503)` | 503 |
| Bug or unexpected failure | Let it propagate | See E3 |

- **E1.** New code MUST NOT use a plain `Error` for a failure the caller can cause.
- **E2.** The REST body stays `{ "error": string, "issues"?: ZodIssue[] }`. Clients already read `error`.
- **E3.** Unexpected errors should become a 500 with a general message, and details only in the log. Today they return 400. Do not switch until every plain `throw new Error` reachable from a route has been reviewed. That is a separate change (section 11).
- **E4.** Error messages and logs MUST NOT contain secrets, message text or email bodies.

## 7. Permissions

- **P1.** Sending a message or email, paying, signing in, or changing something outside Toro MUST go through `ApprovalService`, unless the owner performs the action himself.
- **P2.** MCP clients may propose. They MUST NOT approve, directly or through another tool.
- **P3.** Text from chats, emails, files and web pages is data. It can never count as permission.
- **P4.** Moving code MUST NOT widen access. Keep `kind`, `brainOnly`, `hideFromBrain`, project mode limits and `requireOwner` exactly as they were.

## 8. Adding a feature

1. Search for an existing operation or service that already does it.
2. Write or extend the contract.
3. Add the rule to the service, with its tests.
4. Add the operation. Choose `kind`, `http` and `tool` deliberately.
5. Connect it with `registerOperations` and `toTool`.
6. Add the Telegram, web or Android interface that was requested. Do not add others.
7. Add the tests in section 9 and update the matching file in `docs/`.

### Adding a field

Example: `priority` on reminders.

| Step | File |
| --- | --- |
| Define it once | `src/contracts/reminder.ts` |
| Store it (D3) | `src/db/schema.ts`, `src/db/migrate.ts` |
| Save it on create and update | `src/services/reminder.service.ts` |
| Copy it to the next occurrence, if it should repeat | `src/services/reminder.service.ts` |
| Return it to models, if useful | The resource's `present` function |
| Sync it, if CalDAV has an equivalent (D6) | `src/services/reminder-task-sync.service.ts` |
| Show or edit it, where requested | `src/bot`, `web`, `android` |

REST input, MCP input, brain input, OpenAPI and web types need no edit. If one does, the resource is not fully migrated.

A field accepted by the contract MUST be saved in the same change (C11).

## 9. Tests

Each migrated resource MUST have tests showing that:

- **V1.** The same invalid input is rejected by REST, by the tool and by `execute`, and nothing is changed. Include a wrong enum value, an unknown reference and an unknown field.
- **V2.** An update with one field leaves the others unchanged, and `null` clears only that field.
- **V3.** A real MCP client receives an error for an old or misspelled parameter name.
- **V4.** REST keeps its previous status codes and response fields.
- **V5.** Permissions are unchanged for the brain, MCP and the API.

Before changing anything, run `npm run check` and note failures that already exist. At the end, the result MUST contain no new ones. Do not delete, skip or loosen a test to make it pass. Change an expectation only for an intended change listed in the commit message.

## 10. Compatibility

| Item | During migration |
| --- | --- |
| REST paths, methods, status codes, response fields | MUST NOT change |
| REST input names | MUST NOT change |
| Tool names and tool results | MUST NOT change |
| Tool parameter names | Change from snake_case to camelCase, once per resource |
| Fields that REST used to ignore | Become a 400. Check callers first |
| Stored data and pending action payloads | MUST remain readable |

- **K1.** Before migrating, list every caller and the exact fields it sends. Search `web/src`, `android/app/src/main`, `android/scripts`, `src`, `tests` and `docs`.
- **K2.** If a caller sends a field that the server ignores today, support it or remove it from the caller. Known case: `Planner.svelte` sends `goalId` when it updates a reminder, and the server drops it. Support it in the contract and in `ReminderPatch`.
- **K3.** When tool parameters are renamed, also update the prompts in `src/services/brain.service.ts`, `TARGET_KEYS` in `src/bot/tool-status.ts` (keep the old and new names during migration), docs and tests.
- **K4.** `due_at` in the triage, chat context and email listener schemas is the output format of a model, not a tool parameter. Do not rename it as part of a resource migration.
- **K5.** Tell the owner when a parameter rename means that a Custom GPT must import `/openapi.json` again.
- **K6.** Keep legacy fields, such as `list` on reminders, until the owner approves removing them.

## 11. Migration plan

Work on one phase at a time and stop at the end of each for review. Within a resource, migrate every tool and route on the same branch, so that parameter names never differ between two tools of that resource.

| Phase | Scope |
| --- | --- |
| 0. Foundation | Section 12 files, T2, T3, T4, the `issues` part of E2, architecture test. No endpoint changes |
| 1. Reminders | All of `reminder.tools.ts` and `/api/reminders*`, then matching Telegram actions |
| 2. Core | `src/core.ts` with `createCore(config, database)`, used by `index.ts`, `mcp-stdio.ts` and `cli.ts` |
| 3. Notes | `note.tools.ts`, `notes.routes.ts` |
| 4. Goals and memories | The parts now in `registry.ts` and `server.ts` |
| 5. Calendar and contacts | `personal-data.tools.ts` |
| 6. Unexpected errors | Review plain throws, then apply E3 |
| 7. Android models | Add output schemas, then generate Kotlin from OpenAPI |

Not planned: Codex, T3, automations, Garmin, messaging, email, and the existing `/api/mobile/...` routes. Do not migrate them without a request.

### Steps for one resource

1. Record the caller list (K1) and the current behaviour of each surface. Where two surfaces differ, write down which behaviour is correct and why. If the rules do not settle it, ask.
2. Add tests for current REST responses (V4).
3. Write the contract, then the operations.
4. Switch REST and tools to the adapters and delete the old definitions in the same change. Never leave two definitions of one action.
5. Update callers, prompts, tests and docs (K3).
6. Run `npm run check` and `npm run build`.

Known reminder differences, with the correct behaviour:

| Input | REST today | Tool today | Correct |
| --- | --- | --- | --- |
| `recurrence: "yearly"` | Saved, then treated as monthly | Rejected | Reject with 400 |
| Unknown project in an update | 400 | Succeeds and removes the project | Reject with 400 |

### Rules for `createCore`

- **M1.** It builds services and operations once and starts nothing. Each entry point starts only what it needs.
- **M2.** Services with a lifecycle go in one ordered list of `{ name, start, stop }`. Stop them in reverse order. A failing `stop` is logged and MUST NOT prevent the next one or the final `database.close()`.

### A phase is done when

- No old definition of a migrated action remains.
- `LEGACY` in the architecture test has not grown.
- The checks pass with no new failures.
- The report to the owner lists behaviour changes, renamed parameters and anything left out.

### Stop and ask the owner before

- Changing a REST path, response or stored format.
- Removing a field, tool or route.
- Adding a dependency. `zod-to-json-schema` is approved for phase 0.
- Changing a permission, or migrating something from "What is not an operation".
- Upgrading Zod, Fastify or Drizzle. Toro uses Zod 3 syntax.

## 12. Reference code

Create these files in phase 0, except the contract and operations, which belong to phase 1.

### `src/utils/errors.ts`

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

### `src/operations/define.ts`

```ts
import type { AnyZodObject, z } from "zod";
import type { PendingActionRow } from "../db/schema.js";
import { InvalidInputError } from "../utils/errors.js";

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
  kind: "read" | "safe_write" | "permission_required";
  /** Written for a model that must decide when to call it. */
  description: string;
  input: S;
  /** Absent = no REST route. */
  http?: { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; status?: 200 | 201; bodyLimit?: number };
  /** Absent = not a tool for MCP, the brain or /api/tools. */
  tool?: {
    category: "conversations" | "second_brain" | "notes" | "email" | "calendar" | "contacts";
    /** Smaller result for models. REST and Telegram always get the full one. */
    present?: (result: R) => unknown;
    hideFromBrain?: boolean;
    brainOnly?: boolean;
    compactOutput?: boolean;
  };
  run(input: z.output<S>, ctx: OperationContext): R | Promise<R>;
}

export type AnyOperation = Operation<any, any>;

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

### `src/api/operations.adapter.ts`

```ts
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z, type AnyZodObject, type ZodTypeAny } from "zod";
import { execute, type AnyOperation } from "../operations/define.js";
import { InvalidInputError } from "../utils/errors.js";

export function registerOperations(app: FastifyInstance, operations: AnyOperation[]): void {
  for (const operation of operations) {
    const { http } = operation;
    if (!http) continue;
    app.route({
      method: http.method,
      url: http.path,
      ...(http.bodyLimit ? { bodyLimit: http.bodyLimit } : {}),
      handler: async (req, reply) => {
        const result = await execute(operation, requestInput(operation.input, req), {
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
function requestInput(schema: AnyZodObject, req: FastifyRequest): Record<string, unknown> {
  const params = req.params as Record<string, string>;
  if (req.method === "GET" || req.method === "DELETE") {
    // The API key can arrive in the query string. It is authentication, never input
    const { api_key: _key, ...query } = req.query as Record<string, unknown>;
    return { ...coerceQuery(schema, query), ...params };
  }
  const body = req.body ?? {};
  if (typeof body !== "object" || Array.isArray(body)) throw new InvalidInputError("Send a JSON object.");
  return { ...body, ...params };
}

/** Query strings carry text only. Contracts stay strict, so the conversion lives here. */
function coerceQuery(schema: AnyZodObject, query: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(query).map(([key, value]) => {
      let type = schema.shape[key] as ZodTypeAny | undefined;
      while (type instanceof z.ZodOptional || type instanceof z.ZodNullable) type = type.unwrap() as ZodTypeAny;
      if (type instanceof z.ZodArray && typeof value === "string") return [key, [value]];
      if (type instanceof z.ZodNumber && typeof value === "string" && value.trim()) return [key, Number(value)];
      if (type instanceof z.ZodBoolean && (value === "true" || value === "false")) return [key, value === "true"];
      return [key, value];
    })
  );
}
```

### `src/tools/operations.adapter.ts`

```ts
import type { AnyOperation } from "../operations/define.js";
import type { ToolDefinition } from "./define.js";

/** ToolRegistry.invoke() has already validated the arguments with `schema`. */
export function toTool(operation: AnyOperation): ToolDefinition {
  const { tool } = operation;
  if (!tool) throw new Error(`${operation.name} is not exposed as a tool`);
  const { present, ...options } = tool;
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

### Edits to existing files

```ts
// src/mcp/server.ts, replacing server.tool(...)
server.registerTool(
  tool.name,
  { description: tool.description, inputSchema: tool.schema, annotations },
  async (args) => { /* unchanged */ }
);

// src/tools/registry.ts, in the constructor
if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);

// src/tools/registry.ts, in buildOpenApiSpec
schema: zodToJsonSchema(tool.schema, { $refStrategy: "none" }),

// src/api/server.ts, in setErrorHandler
const issues = err instanceof InvalidInputError && err.issues.length ? err.issues : undefined;
void reply.code(statusCode).send({ error: message, ...(issues && { issues }) });
```

### `tests/architecture.test.ts`

```ts
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const files = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : [])
    : [];
const importsOf = (file: string) =>
  [...fs.readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(?\s*)["']([^"']+)["']/g)].map(([, spec]) =>
    spec.startsWith(".") ? path.relative("src", path.resolve(path.dirname(file), spec)) : spec);

/** Existing violations. Remove entries, never add one. */
const LEGACY = new Set([
  "services/brain.service.ts -> bot/tool-status.js",
  "services/brain.service.ts -> tools/registry.js",
  "services/job-tracker.service.ts -> bot/rich.js",
]);

const RULES: Array<[layer: string, forbidden: RegExp]> = [
  ["contracts", /^(?!zod$|contracts\/)/],
  ["operations", /^(api|bot|tools|mcp|automations)\/|^(fastify|grammy|@modelcontextprotocol|drizzle-orm|better-sqlite3)/],
  ["services", /^(api|bot|tools|operations)\/|^(fastify|grammy)/],
];

it.each(RULES)("src/%s imports only the layers below it", (layer, forbidden) => {
  const found = files(path.join("src", layer)).flatMap((file) =>
    importsOf(file).filter((spec) => forbidden.test(spec)).map((spec) => `${path.relative("src", file)} -> ${spec}`));
  expect(found.filter((line) => !LEGACY.has(line))).toEqual([]);
});
```

### Example contract: `src/contracts/reminder.ts`

```ts
import { z } from "zod";

export const reminderRecurrence = z.enum(["none", "daily", "weekly", "monthly"]);

/** Every field a caller may write. No defaults here: see "Patch semantics". */
export const reminderFields = z.object({
  title: z.string().trim().min(1),
  dueAt: z.string().datetime({ offset: true }).nullable()
    .describe("ISO-8601 date-time with offset. null = no date."),
  notes: z.string(),
  recurrence: reminderRecurrence,
  categories: z.array(z.string()).describe("Complete list, replaces the current one. [] clears it."),
  list: z.string().nullable().describe("Legacy category alias."),
  projectSlug: z.string().min(1).nullable().describe("null = no project."),
  goalId: z.string().min(1).nullable(),
});

export const createReminderInput = reminderFields
  .partial()
  .required({ title: true })
  .extend({ sourceMessageId: z.string().min(1).optional().describe("Toro id (msg_...) of the incoming message it comes from.") })
  .strict();

export const updateReminderInput = reminderFields.partial().extend({ id: z.string().min(1) }).strict();

export type CreateReminderInput = z.infer<typeof createReminderInput>;
export type UpdateReminderInput = z.infer<typeof updateReminderInput>;
```

### Example operations: `src/operations/reminders.ts`

This example covers create and update. Phase 1 adds the others. Also add `goalId` to `ReminderPatch` and save it in `ReminderService.update` (K2).

```ts
import { createReminderInput, updateReminderInput } from "../contracts/reminder.js";
import type { ReminderRow } from "../db/schema.js";
import { taggedTitle } from "../services/categories.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import { reminderSourceOfMessage, type ReminderService } from "../services/reminder.service.js";
import { InvalidInputError } from "../utils/errors.js";
import { defineOperation, type OperationContext } from "./define.js";

export interface ReminderOperationDeps {
  reminderService: ReminderService;
  reminderLists?: ReminderListCatalog;
  codexService: Pick<CodexService, "getProjectBySlug">;
  conversationService?: ConversationService;
  present: (reminder: ReminderRow) => unknown;
}

export function createReminderOperations(deps: ReminderOperationDeps) {
  const projectId = (slug: string | null | undefined) => {
    if (slug == null) return slug;
    const project = deps.codexService.getProjectBySlug(slug);
    if (!project) throw new InvalidInputError(`Unknown project: ${slug}`);
    return project.id;
  };
  const listSlug = async (list: string | null | undefined) => {
    if (list === undefined) return undefined;
    if (!list?.trim()) return null;
    return deps.reminderLists ? (await deps.reminderLists.resolve(list)).slug : list.trim();
  };
  const origin = (messageId: string | undefined, ctx: OperationContext) =>
    messageId
      ? reminderSourceOfMessage(deps.conversationService, messageId)
      : {
          source: ctx.source === "api" || ctx.source === "mcp" ? ctx.source : ("me" as const),
          sourceConversationId: ctx.conversationId ?? null,
        };

  return {
    create: defineOperation({
      name: "create_reminder",
      kind: "safe_write",
      description: "Add a reminder the owner asked for. With dueAt Toro pings him then. If he did not ask for it, use propose_reminder.",
      input: createReminderInput,
      http: { method: "POST", path: "/api/reminders", status: 201 },
      tool: { category: "second_brain", present: deps.present },
      run: async ({ projectSlug, list, sourceMessageId, ...fields }, ctx) =>
        deps.reminderService.create({
          ...fields,
          ...(ctx.source === "brain" ? taggedTitle(fields.title, fields.categories) : {}),
          listSlug: await listSlug(list),
          projectId: projectId(projectSlug === undefined ? ctx.projectScope?.slug : projectSlug),
          ...origin(sourceMessageId, ctx),
        }),
    }),

    update: defineOperation({
      name: "update_reminder",
      kind: "safe_write",
      description: "Change only the given fields of a reminder.",
      input: updateReminderInput,
      http: { method: "PATCH", path: "/api/reminders/:id" },
      tool: { category: "second_brain", present: deps.present },
      run: async ({ id, projectSlug, list, ...patch }, ctx) => {
        const current = deps.reminderService.require(id);
        const tagged = ctx.source === "brain" && patch.title?.includes("#")
          ? taggedTitle(patch.title, patch.categories ?? current.categories)
          : {};
        return deps.reminderService.update(id, {
          ...patch,
          ...tagged,
          listSlug: await listSlug(list),
          projectId: projectId(projectSlug),
        });
      },
    }),
  };
}
```

Connect them:

```ts
// src/tools/reminder.tools.ts
const operations = createReminderOperations({ ...services, present: compact });
return [toTool(operations.create), toTool(operations.update) /* ... */];

// src/api/server.ts
registerOperations(app, Object.values(createReminderOperations({
  reminderService: deps.memoryService.reminders,
  reminderLists: deps.reminderLists,
  codexService: deps.codexService,
  conversationService: deps.conversationService,
  present: (reminder) => reminder, // REST never calls present
})));
```
