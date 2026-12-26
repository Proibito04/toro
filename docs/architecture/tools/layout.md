# Tool layout

[Architecture](../../architecture.md) / [Source layout](../layout.md) / Tools

Each domain assembles a [`ToolGroup`](tool-group.md) from reusable [`Tool`](tool.md) definitions. At startup, `createToolRegistry(groups)` builds a shared [`ToolRegistry`](tool-registry.md). Its `getCatalog()` function generates a [`ToolCatalog`](tool-catalog.md) for the model from the groups selected by the conversation.

Each [`ToolCall`](tool-call.md) invokes one tool and produces a [`ToolResult`](tool-result.md).

## Target structure

```text
src/
├── tools/
│   └── <domain>/
│       └── <tool-name>.tool.ts      One hand-written tool definition
└── tooling/
    ├── types.ts                     ToolGroup, Tool, ToolCall and ToolResult
    ├── outputs.ts                   Combine domain schemas and derive result types
    ├── define.ts                    defineTool helper
    ├── operations.adapter.ts        Expose operations through toTools
    ├── registry.ts                  createToolRegistry and read-only lookups
    ├── create-registry.ts           Collect domain groups and call the factory
    ├── registration/
    │   └── <domain>.ts              Assemble a ToolGroup for one domain
    ├── policy.ts                    Visibility and access rules
    ├── executor.ts                  Validate calls and build results
    ├── external-mcp.ts              Look up and invoke external MCP tools
    ├── catalog.ts                   Build the model-facing view for getCatalog()
    └── openapi.ts                   Generate the OpenAPI specification
```

## File conventions

Place each hand-written tool in its own file under `src/tools/<domain>/`. Derive the filename from the full public tool name by replacing underscores with hyphens and appending `.tool.ts`.

| What to place | Example path |
| --- | --- |
| The hand-written `search_emails` tool | `src/tools/email/search-emails.tool.ts` |
| The `email` tool group | `src/tooling/registration/email.ts` |
| The `reminders` tool group | `src/tooling/registration/reminders.ts` assembles the group from `toTools(reminderOperations)`. |
| The generated `list_reminders` tool | [`src/operations/reminders.ts`](../../../src/operations/reminders.ts) contains the operation. No wrapper file is needed. |
| The `reminder_list` output schema | `src/contracts/reminder.ts` exports it as part of `reminderOutputs`. |

Each domain owns its input and output schemas in `src/contracts/<resource>.ts`. [The output registry](tool-result.md#output-registry) in `src/tooling/outputs.ts` imports each domain's map once. Adding a key to an existing map automatically extends the available result types.

Keep cross-domain interfaces in `src/tooling/types.ts`. A dependency type used by one tool can stay beside its factory.
