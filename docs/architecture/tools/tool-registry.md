# ToolRegistry

The registry provides read-only access to the [groups](tool-group.md) and [tools](tool.md) available in one Toro process. All conversations in that process share the same registry.

## Registration

At startup, `create-registry.ts` collects the groups supplied by `registration/<domain>.ts` and calls the factory in `registry.ts`. Each domain supplies its tools in registration order. For example, the reminders group uses [`toTools(reminderOperations)`](../../../src/tools/operations.adapter.ts) to include only operations exposed as tools.

```ts
const registry = createToolRegistry([reminders, email, whatsapp]);
type ToolRegistry = ReturnType<typeof createToolRegistry>;
```

The factory indexes groups and tools by name and returns an object of functions. The indexes stay private and unchanged after construction. Duplicate group names or duplicate public tool names across the registry stop startup.

## Public functions

| Function | Returns |
| --- | --- |
| `getGroups()` | Registered groups in registration order. |
| `getGroup("email")` | The named group, or `undefined` if absent. |
| `getTools()` | All registered tool definitions in registration order. |
| `getTool("list_reminders")` | The definition for that public name, or `undefined` if absent. |
| `getCatalog(activeGroups?, ctx?)` | A [`ToolCatalog`](tool-catalog.md) for the current caller. With no active groups, it contains group summaries only. |

The lookup functions serve internal callers. The Brain uses `getCatalog` to discover tools. The executor resolves [`ToolCall.action`](tool-call.md) with `getTool` and checks permissions before execution.

The conversation owns `activeGroups`. Changing that selection affects the next catalog for that conversation and leaves the shared registry untouched.

## Current implementation

The existing [registry class](../../../src/tools/registry.ts) combines registration, lookup, catalog rendering and execution. The target [layout](layout.md) separates these responsibilities. External MCP tools remain discoverable through the live hub so a reload can take effect without rebuilding the native registry.
