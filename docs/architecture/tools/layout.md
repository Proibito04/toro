# Tool layout

[Architecture](../../architecture.md) / [Source layout](../layout.md) / Tools

## Tool definitions

Start with the shared types for [`Tool`](tool.md), [`ToolGroup`](tool-group.md), [`ToolCall`](tool-call.md) and [`ToolResult`](tool-result.md). These describe what an action accepts and returns, how it is called and how it belongs to a domain.

An interface-only task ends with the shared types and their relationships. A domain task adds the requested tools and the contracts they need. The paths below illustrate where those files belong.

```text
src/
├── contracts/
│   └── <domain>/
│       ├── <entity>.ts              Shared data shape and inferred type
│       ├── <action>.ts              Input schema and inferred type
│       └── outputs.ts               Named output schemas for this domain
├── tools/
│   └── <domain>/
│       └── <tool-name>.tool.ts      One hand-written tool and its private types
└── tooling/
    ├── types.ts                     Interfaces shared across domains
    └── outputs.ts                   Derive result types from available domain maps
```

## File conventions

Place each hand-written tool in its own file under `src/tools/<domain>/`. Derive the filename from the full public tool name by replacing underscores with hyphens and appending `.tool.ts`.

| Example | Where to work |
| --- | --- |
| The hand-written `search_emails` tool | `src/tools/email/search-emails.tool.ts` |
| Its input contract | `src/contracts/email/search-emails.ts` |
| The summary shared by listing and searching | `src/contracts/email/email-summary.ts` |
| The generated `list_reminders` tool | [`src/operations/reminders.ts`](../../../src/operations/reminders.ts) contains the operation. No wrapper file is needed. |

Reuse existing contracts such as [`src/contracts/reminder.ts`](../../../src/contracts/reminder.ts). Split a domain when it has multiple independent shapes or actions. Keep a single source for each schema during the split. See [Tool types and contracts](types.md) for the full email example.

The [output map](tool-result.md#output-registry) connects result names to schemas. It does not register or execute tools.
