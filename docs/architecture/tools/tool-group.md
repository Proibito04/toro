# ToolGroup

A `ToolGroup` organizes native [tools](tool.md) by domain. For example, `reminders` groups `list_reminders`, `create_reminder` and `complete_reminder`. Each tool remains individually callable.

```ts
export interface ToolGroup {
  readonly name: string;
  readonly description: string;
  readonly tools: readonly ToolDefinition[];
}
```

| Field | Meaning |
| --- | --- |
| `name` | Stable domain identifier, such as `reminders`. |
| `description` | Explains when the model should look in this group. |
| `tools` | The group's tools in registration order. [`ToolDefinition`](../../../src/tooling/types.ts) is the common representation the registry uses for tools with different inputs and outputs. |

## Example

In [`src/tools/reminders/group.ts`](layout.md#file-conventions), assemble the group from tools bound to the shared reminder operations. Their order here determines their order in the catalog.

```ts
const reminders = {
  name: "reminders",
  description: "Find reminders, manage due dates and track completion.",
  tools: [listReminders, createReminder, completeReminder],
} as const satisfies ToolGroup;
```

The [catalog](tool-catalog.md) uses the group's name and description for discovery. Selecting the group reveals the definitions visible to the caller. The same selection rule applies to [groups supplied by external MCP servers](tool-catalog.md#external-mcp-groups).

The [registry](tool-registry.md) looks up each tool by its unique public name. A [`ToolCall`](tool-call.md) uses `list_reminders` as its action, so the caller never needs to pass the group name.
