# ToolCatalog

A `ToolCatalog` is the view of available tools that Toro sends to the model. The [registry](tool-registry.md) filters definitions for the current caller, then delegates to the pure function `buildToolCatalog(visibleGroups, activeGroups)` in `catalog.ts`. It builds the view on demand from the original definitions.

```ts
export interface ToolCatalog {
  groups: ToolGroupSummary[];
  tools: ToolSummary[];
}
```

| Field | Source | What the model sees |
| --- | --- | --- |
| `groups` | Visible [`ToolGroup`](tool-group.md) definitions | Each group's `name` and `description`, so the model can choose relevant domains. |
| `tools` | Visible [`Tool`](tool.md) definitions in the active groups | Each tool's `name`, `description`, input parameters and expected output type and structure. |

Reuse the descriptions declared by each group and tool. Convert `input` and `output.schema` to model-readable schemas and preserve `output.type`. Keep `execute`, `present`, service dependencies and the trusted execution context private.

## Progressive disclosure

For a conversation with access to reminders and email, `getCatalog()` starts with group summaries and an empty tool list.

```json
{
  "groups": [
    { "name": "reminders", "description": "Find reminders, manage due dates and track completion." },
    { "name": "email", "description": "Search, read and draft emails." }
  ],
  "tools": []
}
```

1. The user asks “What are my open reminders?” The model selects `reminders`, or Toro preselects it from the current Telegram topic.
2. The conversation updates `activeGroups`. Toro rebuilds the catalog before the next model request.
3. The model now sees the parameters for `list_reminders` and can request a [`ToolCall`](tool-call.md) with `{ "status": "open" }`. The email group remains discoverable without loading its tool definitions.

```ts
const catalog = registry.getCatalog(conversation.activeGroups, ctx);
```

## Visibility

| `conversation.activeGroups` | Contents of `catalog.tools` |
| --- | --- |
| `[]` | Empty. The model sees only the group summaries in `catalog.groups`. |
| `["reminders"]` | Visible reminder tools, including `list_reminders`. |
| `["reminders", "email"]` | Visible tools from both groups, in registration order. |

Omit groups with no visible tools. If context is missing, omit tools whose visibility depends on it. Ignore unavailable selections and include each tool once. Selecting a group grants no permissions. The executor checks access again when a tool is called.

The catalog controls what the model sees **before** a call. After the call, [`present()`](tool-result.md#one-result-two-views) controls which result data the model sees.
