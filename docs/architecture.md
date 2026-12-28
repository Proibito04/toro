# Toro architecture

Toro is a single-user assistant. The web dashboard and Android app call the Fastify API. The API, MCP server and Telegram bot share services backed by one SQLite database.

## Component guides

These guides describe the target architecture. Read the shared rules below and every guide that applies to your change. Follow [AGENTS.md](../AGENTS.md) for safety, commands and verification.

| Before you | Required reading |
| --- | --- |
| Create, move or rename any file | [Source layout](architecture/layout.md) |
| Model a domain's data | [Data models](#data-models) |
| Define how callers use a shared action | [Operations](#operations) |
| Place or name a tool and its contracts | [Tool layout](architecture/tools/layout.md) |
| Decide where to define a schema, a shared type or a private dependency | [Tool types and contracts](architecture/tools/types.md) |
| Group native tools by domain | [`ToolGroup`](architecture/tools/tool-group.md) |
| Group external tools by MCP server | [External MCP groups](architecture/tools/tool-catalog.md#external-mcp-groups) |
| Define a callable action, its inputs, outputs or implementation | [`Tool`](architecture/tools/tool.md) |
| Change how Toro builds a tool call or supplies its execution context | [`ToolCall`](architecture/tools/tool-call.md) |
| Handle execution outcomes, pass data between steps or prepare results for a model | [`ToolResult`](architecture/tools/tool-result.md) |
| Register groups at startup or look up a tool by name | [`ToolRegistry`](architecture/tools/tool-registry.md) |
| Choose which groups and tool definitions the model sees | [`ToolCatalog`](architecture/tools/tool-catalog.md) |

## Shared rules

- Define action inputs once in `src/contracts/` and infer their types with `z.infer`. Use plain, strict Zod objects. An omitted field stays unchanged on update. An explicit `null` clears a nullable field.
- Define shared actions in `src/operations/`. REST uses `registerOperations` and Telegram uses `execute`. Give each native tool [its own `.tool.ts` file](architecture/tools/layout.md#file-conventions) that calls the shared operation.
- Keep business rules in `src/services/`. Operations and internal callers such as sync jobs and automations call services directly. Unknown references are errors.
- Build shared services and operations once in [`createCore`](../src/core.ts). Use classes for state and connections, plain objects and functions for stateless behavior.

## Data models

Each guide in `docs/architecture/data-models/` describes the fields, relationships and storage rules for one domain.

- [Reminders](architecture/data-models/reminders.md) covers the proposed model for one-time reminders and their categories.

## Operations

Each guide in `docs/architecture/operations/` describes the inputs, behavior and result of one shared action.

- [`list_reminders`](architecture/operations/list-reminders.md) covers the proposed filters, sorting and pagination for reminders.
