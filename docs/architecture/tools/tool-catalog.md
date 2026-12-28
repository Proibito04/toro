# ToolCatalog

A `ToolCatalog` is the view of available tools that Toro sends to the model. For each model request, [`list(ctx)`](tool-registry.md#from-discovery-to-execution) supplies the groups visible to this caller. The pure function `buildToolCatalog(visibleGroups, activeGroups)` in `src/tooling/catalog.ts` uses the conversation's selection to decide which tools to describe in full.

```ts
export interface ToolCatalog {
  groups: ToolGroupSummary[];
  tools: ToolSummary[];
}
```

| Field | Source | What the model sees |
| --- | --- | --- |
| `groups` | Visible [groups](tool-group.md) | Each group's `name` and `description`, so the model can choose relevant domains. |
| `tools` | Visible [tools](tool.md) in the active groups | Each tool's `name`, `description`, input parameters and declared output, when available. |

Reuse the descriptions declared by each group and tool. Every native tool has an output contract. Convert its `input` and `output.schema` to model-readable schemas and preserve `output.type`. Keep `execute`, `present`, service dependencies and the trusted execution context private.

## Progressive disclosure

For a conversation with access to reminders and email, an empty selection gives the model two group summaries and an empty tool list.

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
3. The model now sees the parameters for [`list_reminders`](../operations/list-reminders.md) and can request a [`ToolCall`](tool-call.md) with `{ "where": { "open": true } }`. The email group remains discoverable without loading its tool definitions.

## Visibility

| `conversation.activeGroups` | Contents of `catalog.tools` |
| --- | --- |
| `[]` | Empty. The model sees only the group summaries in `catalog.groups`. |
| `["reminders"]` | Visible reminder tools, including `list_reminders`. |
| `["reminders", "email"]` | Visible tools from both groups, in registration order. |

Filter tools before summarizing groups. Omit groups with no visible tools. If context is missing, omit tools whose visibility depends on it. Walk the visible groups in registration order, treating the selection as a set. For example, `["email", "reminders", "email", "unknown"]` produces the same view as `["reminders", "email"]` above.

The conversation owns `activeGroups`. A second conversation can select different groups without changing the registry. Selecting a group grants no permissions. The executor checks access again when a tool is called, even if the caller already knows its name.

The catalog controls what the model sees **before** a call. After the call, [`present()`](tool-result.md#one-result-two-views) controls which result data the model sees.

## External MCP groups

Each [external MCP server](tool-registry.md#external-mcp-tools) with at least one visible tool contributes one group named `mcp:<serverName>`. List these groups after the native groups. Use the configured server name for group selection and the full tool name supplied by the hub for calls.

For example, suppose the caller can use the native reminders group and two MCP servers, GitHub and Spotify.

| `activeGroups` | Group summaries | Tool definitions shown to the model |
| --- | --- | --- |
| `[]` | `reminders`, `mcp:github`, `mcp:spotify` | None |
| `["mcp:github"]` | `reminders`, `mcp:github`, `mcp:spotify` | GitHub tools only, such as `github__list_issues` |
| `["reminders", "mcp:github"]` | `reminders`, `mcp:github`, `mcp:spotify` | Reminder and GitHub tools |

If GitHub uses the prefix `gh`, selecting `mcp:github` reveals `gh__list_issues` with its original JSON Schema. If a reload removes the last visible GitHub tool, the next catalog omits that group and ignores its previous selection.
