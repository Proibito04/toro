# Toro architecture rules

These rules apply to every new feature and to all code being migrated. **MUST** and **MUST NOT** are requirements. **SHOULD** allows an exception, stated in the commit message with its reason. Cite rules by their ID in reviews.

Older code breaks many of these rules. It is legacy, not an example to copy. When this document and existing code disagree, follow this document. If following it would change behaviour that section 10 protects, stop and ask the owner.

Phases 0 and 1 come with tested code in [architecture-reference.md](architecture-reference.md). That file is temporary. Delete it when phase 1 is merged, because the real files then replace it.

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
| `src/operations` | One object per action: name, permissions, route, input, `run` | `api`, `bot`, `tools`, `mcp`, `automations`, `db/client`, Fastify, grammY, the MCP SDK, Drizzle, SQLite (`import type` from `src/db/schema` is allowed) |
| `src/services` | Business rules, storage, connections, sync | `api`, `bot`, `tools`, `operations`, Fastify, grammY |
| `src/core.ts` | `createCore`: the shared services and operations, built once for all entry points | `api`, `bot`, `tools`, `mcp`, `automations`, Fastify, grammY, the MCP SDK. Services and operations MUST NOT import it |
| `src/api` | HTTP only: authentication, routes, cookies, limits, streams | |
| `src/tools`, `src/mcp` | Turning operations into tools, tool policy | |
| `src/bot` | Telegram messages, buttons and conversation state | |

- **L1.** Business rules MUST live in a service. A rule is anything that must hold whichever surface is used.
- **L2.** Operations are for requests that enter Toro from outside. Internal callers (sync, scheduler, triage, approval handlers, automations) MUST call services directly.
- **L3.** An operation MUST NOT call another operation. Move the shared part into a service.
- **L4.** `tests/architecture.test.ts` enforces the import table. Its `LEGACY` list may only shrink.
- **L5.** Do not add business logic to `src/api/server.ts`, `src/api/*.routes.ts`, `src/tools/registry.ts`, `src/tools/*.tools.ts` or `src/bot/telegram.bot.ts`. Put new code in a focused file.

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
- **C5.** Date-times use `z.string().datetime({ offset: true })`. Calendar days without a time use `z.string().date()`. Fields that legitimately accept either (such as note dates or calendar event bounds) use `z.union([z.string().datetime({ offset: true }), z.string().date()])`. A contract never accepts free text such as "tomorrow". The surface converts it first.
- **C6.** A closed set of values MUST be a `z.enum`, exported when it is used elsewhere.
- **C7.** Contracts MUST NOT use `.default()`, `.transform()`, `.preprocess()` or `z.coerce`. Defaults for stored fields belong in the service's `create`. Defaults for filters and options, such as `status` or `minutes`, belong in `run`. Query string conversion belongs in the REST adapter. `.trim()` is allowed.
- **C8.** Use `.describe()` when the name and type do not say enough for a model to fill the field correctly. Include the meaning of `null` and `[]`.
- **C9.** Checks that need the database, such as "this project exists", belong in the operation or the service.
- **C10.** The top-level input of an operation MUST stay a plain `z.object`. Do not wrap it in `.refine()`, `.superRefine()`, a union or an intersection, because the adapters and MCP read its fields (field-level unions such as `C5` are allowed). When one field depends on another, decide in `run` and throw `InvalidInputError`.
- **C11.** Where REST and a tool use different names for one field, the REST name wins and the tool changes. Example: `q`, not `query`.
- **C12.** Where they accept different values, the contract accepts all of them and `run` maps the aliases. Example: `deleted` and `cancelled`.
- **C13.** A limit in a contract MUST accept what every current client sends. A smaller limit meant for models belongs in `run`.

### Patch semantics

| Value in an update | Meaning |
| --- | --- |
| Field absent or `undefined` | Leave unchanged |
| `null` | Clear. Only for `.nullable()` fields |
| `[]` | Clear the list |
| Any other value | Replace. Lists are replaced as a whole |

- **C14.** An update MUST NOT change a field that the caller did not send.
- **C15.** An update MUST NOT accept a field and ignore it. Save it or leave it out of the contract.

## 3. Operations

One factory per resource: `create<Resource>Operations(deps)` in `src/operations/<resource>.ts`. It returns an object of operations.

- **O1.** Create every operation with `defineOperation`. `name` is `<verb>_<resource>` in snake_case and MUST be unique.
- **O2.** The factory MUST have no side effects and keep no state. Only `createCore` calls it. REST, the tool registry and the bot receive the same objects.
- **O3.** `run` does three things: resolve references such as slugs, set the origin from `ctx`, and call a service. If it grows other logic, move that logic to a service.
- **O4.** `run` returns the full domain result. Use `tool.present` for a smaller version for models. `present` MUST NOT change data. Write the type of its parameter, because TypeScript cannot infer it when `tool` comes before `run`.
- **O5.** `http` and `tool` are opt-in, and an operation may have only one of them. Without `http` there is no route. Without `tool`, neither MCP, the brain nor `/api/tools` can call it.
- **O6.** Read `ctx.source` only to record the origin, or for behaviour that belongs to one source, such as hashtags typed to the brain or a shorter list for models. Never use it to skip validation or a permission.
- **O7.** An unknown reference MUST throw `InvalidInputError`. Never replace it with `null`, and never leave it to SQLite, which answers "FOREIGN KEY constraint failed".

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

- **T1.** Tools for operations MUST be created by `toTools`.
- **T2.** A tool MUST be registered and validated with its full schema (`tool.schema`), never one rebuilt from `tool.shape`. The rebuilt schema loses `.strict()`. MCP would then drop a misspelled field and report success with nothing changed.
- **T3.** Two tools with the same name MUST stop startup.
- **T4.** OpenAPI schemas MUST be generated from `tool.schema` with `zod-to-json-schema`. The older `zodShapeToJsonSchema` loses `null`, integer types and limits. Delete it in phase 0.
- **T5.** Write the description for a model: when to call the tool, when to use another one, and what it does not do.

### Telegram

- **B1.** Buttons and commands that match an operation MUST call `execute(operation, input, ctx)` with `source: "telegram"`. A flow that holds internal values a contract does not accept, such as a project ID, may keep calling the service. List it in the phase report.
- **B2.** The bot owns text parsing, keyboards, confirmations and wording. It passes finished values to the operation.
- **B3.** Show the owner the message of an `AppError`, or of an older error that has a `statusCode`. For any other error, log it and show a general message.

```ts
await execute(ops.update, { id, dueAt: preset.iso }, { source: "telegram", createdPendingActions: [] });
```

### Web

- **W1.** Import input types from `src/contracts` with `import type` (adjust relative depth for nested folders, e.g. `../../../../src/contracts/...` from `web/src/lib/personal/`). Do not import anything else from the server.

```ts
import type { UpdateReminderInput } from '../../../src/contracts/reminder.js';
const payload = { dueAt: null } satisfies Omit<UpdateReminderInput, 'id'>;
```

- **W2.** Type-check every write payload against its contract. For routes where `id` is in the path, prefer `Omit<..., 'id'>` for the body (including `id` in the body is also harmless because path parameters always win).

### Android

- **A1.** Until models are generated from OpenAPI (section 11, phase 7), Android keeps hand-written models. A contract change that affects the app MUST update the Kotlin model, its tests and `android/scripts/fixture-server.ts` in the same change.
- **A2.** The server MUST keep working with the app version already installed on the phone.

## 5. Services, database and sync

- **D1.** The service enforces rules again when internal callers can break them. Contracts protect the outside edge only.
- **D2.** References such as `goalId` that arrive as raw IDs are checked by the service, so that every caller gets the same clear error.
- **D3.** Changes that must succeed together go in one SQLite transaction. Do not wait for the network or a model inside it.
- **D4.** A new column needs all of these: `src/db/schema.ts`, the `CREATE TABLE` in `src/db/migrate.ts`, a guarded `ALTER TABLE` in `migrateColumns`, and a test that opens an older database. It MUST be nullable or have a default.
- **D5.** Migrations only add. Dropping or rewriting owner data needs approval.
- **D6.** Sync writes pass `origin: "sync"`, so they are not sent back as local changes.
- **D7.** Adding a key to `SyncedFields` changes the stored hash of every reminder. All of them then look edited and are pushed to CalDAV. Leave the key out while the field has its default value, and test that an untouched reminder keeps its hash.
- **D8.** Payloads of pending actions are stored in the database. Handlers MUST still accept payloads saved by the previous version.

## 6. Errors

| Case | Throw | Status |
| --- | --- | --- |
| Invalid input or unknown reference in the input | `InvalidInputError` | 400 |
| The addressed item does not exist | `NotFoundError` | 404 |
| The item changed, or its state does not allow this | `ConflictError` | 409 |
| Not allowed | `AppError(message, 403)` | 403 |
| Expired | `AppError(message, 410)` | 410 |
| Integration off or unreachable | `AppError(message, 503)` | 503 |
| Bug or unexpected failure | Let it propagate | See E4 |

These status codes apply to REST routes registered with `registerOperations`. `POST /api/tools/:toolName` keeps returning `400` with `{ "error": string }` from `ToolRegistry.invoke` for compatibility.

- **E1.** New code MUST NOT use a plain `Error` for a failure the caller can cause.
- **E2.** When a resource is migrated, its existing error classes MUST extend these, for example `class ReminderInputError extends InvalidInputError {}`. Keep their names, because tests and callers use them.
- **E3.** The REST body stays `{ "error": string, "issues"?: ZodIssue[] }`. Clients already read `error`.
- **E4.** Unexpected errors should become a 500 with a general message, and details only in the log. Today they return 400. `ToolRegistry.invoke` also returns their raw message. Do not switch either one until every plain `throw new Error` that a caller can reach has been reviewed. That is a separate change (section 11).
- **E5.** Error messages and logs MUST NOT contain secrets, message text or email bodies.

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
5. For a new resource, create its operations in `createCore` and connect them with `registerOperations` and `toTools`.
6. Add the Telegram, web or Android interface that was requested. Do not add others.
7. Add the tests in section 9 and update `README.md` or any relevant file in `docs/`.

### Adding a field

Example: `priority` on reminders.

| Step | File |
| --- | --- |
| Define it once | `src/contracts/reminder.ts` |
| Store it (D4) | `src/db/schema.ts`, `src/db/migrate.ts` |
| Save it on create and update | `src/services/reminder.service.ts` |
| Check the next occurrence. `complete()` copies every field, so reset it there if it should not repeat | `src/services/reminder.service.ts` |
| Return it to models, if useful | `present` in `src/operations/reminders.ts` |
| Sync it, if CalDAV has an equivalent (D7) | `src/services/reminder-task-sync.service.ts` |
| Show or edit it, where requested | `src/bot`, `web`, `android` |

REST input, MCP input, brain input, OpenAPI and web types need no edit. If one does, the resource is not fully migrated.

A field accepted by the contract MUST be saved in the same change (C15).

## 9. Tests

Each migrated resource MUST have tests showing that:

- **V1.** The same invalid input is rejected by REST, by the tool and by `execute`, and nothing is changed. Include a wrong enum value, one unknown reference of each kind and an unknown field.
- **V2.** An update with one field leaves the others unchanged, and `null` clears only that field.
- **V3.** An old or misspelled tool parameter is rejected. `tests/operations.adapter.test.ts` proves it once with a real MCP client. Each resource proves it through `ToolRegistry.invoke`.
- **V4.** REST keeps its previous status codes and response fields, for the exact requests that the web and Android send.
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
| Loose values that REST used to accept: `""` to clear, dates without a time or offset, unknown enum values | Become a 400. Check callers first |
| Wording of validation errors | May change |
| Stored data and pending action payloads | MUST remain readable |

- **K1.** Before migrating, list every caller and the exact fields it sends. Search `web/src`, `android/app/src/main`, `android/scripts`, `src`, `tests` and `docs`.
- **K2.** If a caller sends a field that the server ignores today, support it or remove it from the caller. For reminders, also add `goalId` to `ReminderPatch` and save it in `ReminderService.update`, since `reminderFields` exposes `goalId` (`C1`, `C15`).
- **K3.** Known case: the Android list grows by 100 rows at a time and has no maximum. The tool allows 200. A shared maximum of 200 would break the app (C13).
- **K4.** When tool parameters are renamed, also update the prompts in `src/services/brain.service.ts`, `TARGET_KEYS` in `src/bot/tool-status.ts` (keep the old and new names during migration), cross-references in other tool descriptions (for example `get_contact_messages` in `src/tools/personal-data.tools.ts`), docs and tests.
- **K5.** `due_at` in the triage, chat context and email listener schemas is the output format of a model, not a tool parameter. Do not rename it as part of a resource migration.
- **K6.** Tell the owner when a parameter rename means that a Custom GPT must import `/openapi.json` again.
- **K7.** Keep legacy fields, such as `list` on reminders, until the owner approves removing them.

## 11. Migration plan

Work on one phase at a time and stop at the end of each for review. Within a resource, migrate every tool and route on the same branch, so that parameter names never differ between two tools of that resource.

| Phase | Scope |
| --- | --- |
| 0. Foundation | The files marked phase 0 in the [reference code](architecture-reference.md), T2, T3, T4 (including migrating the `zodShapeToJsonSchema` test in `tests/mcp-hub.test.ts` to `buildOpenApiSpec`), the `issues` part of E3, architecture test. No endpoint changes |
| 1. Reminders | All of `src/tools/reminder.tools.ts` and `src/api/reminders.routes.ts`, then the buttons and typed-input edits (`consumeInput`, plus `B3` error handling) of `src/bot/reminder-board.ts`. Its quick add stays on the service, because it holds a project ID and an internal list |
| 2. Core | `src/core.ts` with `createCore(config, database)`, replacing or wrapping the existing `src/services/core.ts` (since `src/services` cannot import `src/operations`) and building on `src/utils/shutdown.ts`, used by `index.ts`, `mcp-stdio.ts` and `cli.ts` |
| 3. Notes | `src/tools/note.tools.ts`, `src/api/notes.routes.ts` |
| 4. Goals and memories | `src/tools/memory.tools.ts`, `src/api/goals.routes.ts` and `src/api/memories.routes.ts` |
| 5. Calendar and contacts | `src/tools/personal-data.tools.ts` |
| 6. Unexpected errors | Review plain throws, then apply E4 to REST and tools |
| 7. Android models | Add output schemas, then generate Kotlin from OpenAPI |

Not planned: Codex, T3, automations, Garmin, messaging, email, and the existing `/api/mobile/...` routes. Do not migrate them without a request.

### Steps for one resource

1. Record the caller list (K1) and the current behaviour of each surface. Where two surfaces differ, write down which behaviour is correct and why. If the rules do not settle it, ask.
2. Add tests for current REST responses (V4).
3. Write the contract, then the operations.
4. Switch REST and tools to the adapters and delete the old definitions in the same change. Never leave two definitions of one action.
5. Update callers, prompts, tests and docs (K4).
6. Run `npm run check` and `npm run build`.

Known reminder differences, with the correct behaviour:

| Input | REST today | Tool today | Correct |
| --- | --- | --- | --- |
| `recurrence: "yearly"` | Saved, then treated as monthly | Rejected | Reject with 400 |
| Unknown goal on creation | "FOREIGN KEY constraint failed" | Same | Reject with 400 and "Unknown goal" |
| `limit` above 200 | Accepted | Rejected | Accept. Return at most 200 rows to models |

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
