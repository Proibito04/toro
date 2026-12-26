# ToolGroup

A `ToolGroup` organizes related [tools](tool.md) under a domain name. For example, `reminders` groups `list_reminders`, `create_reminder` and `complete_reminder`. Each tool remains individually callable.

```ts
export interface ToolGroup {
  name: string;
  description: string;
  tools: ToolDefinition[];
}
```

| Field | Meaning |
| --- | --- |
| `name` | Stable domain identifier, such as `reminders`. |
| `description` | Explains when the model should look in this group. |
| `tools` | The group's tools in registration order. [`ToolDefinition`](../../../src/tools/define.ts) is the common representation the registry uses for tools with different inputs and outputs. |

## Example

```ts
const reminders: ToolGroup = {
  name: "reminders",
  description: "Find reminders, manage due dates and track completion.",
  tools: toTools(reminderOperations),
};
```

The [catalog](tool-catalog.md) uses the group's name and description for discovery. Selecting the group reveals the definitions visible to the caller.

The [registry](tool-registry.md) looks up each tool by its unique public name. A [`ToolCall`](tool-call.md) uses `list_reminders` as its action, so the caller never needs to pass the group name.
