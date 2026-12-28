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
│       ├── group.ts                 Assemble the domain's ordered ToolGroup
│       └── <tool-name>.tool.ts      One tool definition and its private types
└── tooling/
    ├── create-registry.ts           Choose the native groups available in this process
    ├── registry.ts                  Index the supplied groups and look up tools by name
    ├── access.ts                    Check access for discovery and execution
    ├── catalog.ts                   Describe visible groups and selected tools for the model
    ├── executor.ts                  List visible tools and execute authorized calls
    ├── types.ts                     Interfaces shared across domains
    └── outputs.ts                   Derive result types from available domain maps
```

## File conventions

Give every native tool its own file under `src/tools/<domain>/`, including tools that share an operation with REST or Telegram. Derive the filename from the full tool name by replacing underscores with hyphens and appending `.tool.ts`.

Each file defines one [`Tool`](tool.md). Inject the shared operation, reuse its input contract and select a named output with `outputFor`. Keep business rules and database queries in services.

Keep one [`group.ts`](tool-registry.md#registration) beside the domain's `.tool.ts` files. List the tools explicitly in display order. Creating a file does not grant access. Preserve each caller's permissions when moving an operation into its own file.

The hub supplies [external MCP groups](tool-catalog.md#external-mcp-groups) at runtime. Adding an MCP server requires no files under `src/tools/`.

| Example | Where to work |
| --- | --- |
| The `search_emails` tool | `src/tools/email/search-emails.tool.ts` |
| Its input contract | `src/contracts/email/search-emails.ts` |
| The summary shared by listing and searching | `src/contracts/email/email-summary.ts` |
| The `list_reminders` tool | `src/tools/reminders/list-reminders.tool.ts` |
| Its shared operation | [`src/operations/reminders.ts`](../../../src/operations/reminders.ts) |
| The [`reminders` group](tool-group.md) | `src/tools/reminders/group.ts` |
| The order of native groups in Toro | `src/tooling/create-registry.ts` |

Reuse existing contracts such as [`src/contracts/reminder.ts`](../../../src/contracts/reminder.ts). Split a domain when it has multiple independent shapes or actions. Keep a single source for each schema during the split. See [Tool types and contracts](types.md) for the full email example.

The [output map](tool-result.md#output-registry) connects result names to schemas. It does not register or execute tools.
