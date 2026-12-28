# ToolRegistry

[Architecture](../../architecture.md) / [Tool layout](layout.md) / ToolRegistry

The registry lists native [groups](tool-group.md) and finds a [tool](tool.md) by name. The daemon and standalone MCP server each build one at startup. All conversations in a process share it.

## Registration

1. [`createCore`](../../../src/core.ts) builds the shared operations once.
2. Each `src/tools/<domain>/group.ts` supplies dependencies to its [tool definitions](layout.md#file-conventions) and returns one ordered `ToolGroup`.
3. `src/tooling/create-registry.ts` passes the groups to `createToolRegistry` in display order, skipping unavailable integrations.

For example, `src/tools/reminders/group.ts` binds [`list_reminders`](../operations/list-reminders.md) to `reminderOperations.list`. The [REST-only `list_reminder_rows` operation](../../../src/operations/reminders.ts) stays outside the group. Register a new reminder tool in that same `group.ts`. Only a new domain needs an entry in `create-registry.ts`.

```ts
const registry = createToolRegistry([reminders, email, whatsapp]);
type ToolRegistry = ReturnType<typeof createToolRegistry>;
```

## Registry contract

`src/tooling/registry.ts` depends only on the [shared types](../../../src/tooling/types.ts). Its factory accepts `readonly ToolGroup[]` and returns a plain object.

| Member | Contract |
| --- | --- |
| `groups` | Read-only groups in registration order. Each group keeps its own tool order. |
| `getTool(name)` | The `ToolDefinition` with that exact public name, or `undefined` when absent. |

Copy the group and tool lists at construction. Keep one private index by tool name, pointing to the same definitions as the lists. Later changes to the input arrays cannot affect the registry.

Stop startup on duplicate group names or duplicate tool names within or across groups. Reserve `__` in tool names and the `mcp:` group prefix for [external MCP servers](#external-mcp-tools). Reject native names that use either reservation. Report the offending name and groups. Match names exactly. For example, `getTool("reminders.list_reminders")` returns `undefined`.

## From discovery to execution

`src/tooling/executor.ts` keeps the registry private and exposes two functions.

| Function | Responsibility |
| --- | --- |
| `list(ctx)` | Return visible groups with tool descriptions and schemas, without handlers. MCP and OpenAPI use the full visible list. Only the Brain's [catalog](tool-catalog.md) applies `activeGroups`. |
| `execute(call)` | Resolve [`call.action`](tool-call.md), check access, validate input, run the tool and validate its [result](tool-result.md). |

Only the executor pairs validated parameters with the [matching handler](../../../tests/tooling.test-d.ts). Unknown and forbidden names produce the same safe `tool_error`, without listing private tools or running a handler.

## Access checks

Both functions ask `src/tooling/access.ts` whether the caller can use a tool by name. Check the trusted source, channel, project scope and live T3 state each time. Deny access when required information is missing. Test the rules against the registered names with optional integrations enabled so a rename cannot silently drop a restriction.

The entry point supplies the channel independently of model arguments. The approval service and its callers still check which proposal and version the owner reviewed. Keep that per-turn state out of the registry.

| Case to verify | Expected behavior |
| --- | --- |
| Two conversations select different groups | Both resolve `list_reminders` to the same definition. Only their [catalogs](tool-catalog.md#visibility) change. |
| An MCP or `/api/tools` client knows the name of an approval tool | Clients can propose actions. They can neither discover nor invoke `approve_pending_action` or `reject_pending_action`. |
| The Brain handles a web or Android request | The model cannot bypass [on-screen review](../../../tests/mobile-api.test.ts). |
| [Garmin](../../../tests/garmin.test.ts) is configured | Its tools stay hidden from the Brain and direct Brain calls fail. |
| A proposal was created or edited during the current turn | The Brain cannot approve it using an [earlier review](../../../tests/tool-safety.test.ts). |
| T3 becomes active after discovery | The Brain can no longer start a [Codex worker](../../../tests/t3-routing.test.ts), even by name. Other callers keep their own access rules. |

## External MCP tools

The [MCP hub](../../../src/mcp/hub.service.ts) owns remote definitions, connections and reloads. Each `list(ctx)` reads the hub's current tools and combines native descriptions with [one group per visible server](tool-catalog.md#external-mcp-groups). Reloading the hub leaves the native registry unchanged. Native tools keep their Zod contracts. Remote tools keep their JSON Schema.

For names containing `__`, the executor passes the full name to `hub.call`. The hub checks availability and approval before any remote call. All other names go to `registry.getTool`. A failure ends the call without trying the other source.

For example, a reload can change `calendar__list_events` after discovery. The hub checks the current definition at dispatch.

| What changed | Required outcome |
| --- | --- |
| The tool disappeared | Reject the call. |
| The tool now requires approval | Queue a proposal and return `pending_confirmation` without contacting the remote tool. |
| A different server now owns the name of a pending proposal | Require a fresh review. The earlier approval applies only to the original server, tool and arguments. |

The [current proposal payload](../../../src/tools/registry.ts) stores only a full name and arguments. Changing that stored format requires a separate decision.

## Current implementation

The [current class](../../../src/tools/registry.ts) also executes calls, renders prompts and generates OpenAPI. It uses [`toTools`](../../../src/tools/operations.adapter.ts) for reminders and notes, as required by [the current contributor instructions](../../../AGENTS.md). Update those instructions when adopting explicit registration. Remove generated entries in the same change as their replacements. Each tool has one registration path.
