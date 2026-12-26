# Source layout

[Architecture](../architecture.md) / Source layout

Use this guide to place and name new files. The tree shows the target layout for Toro's server. Some existing modules still combine responsibilities, particularly under `src/tools/`.

## Server code

```text
src/
├── index.ts                         Daemon entry point
├── mcp-stdio.ts                     Standalone MCP entry point
├── cli.ts                           Command-line entry point
├── core.ts                          Assemble shared services and operations
├── contracts/
│   └── <resource>.ts                Zod input and output schemas and inferred types
├── operations/
│   ├── define.ts                    Operation interfaces and execution helpers
│   └── <resources>.ts               Actions shared across entry points
├── services/
│   └── <resource>.service.ts        Business rules, storage and connections
├── tools/                           Hand-written tool definitions by domain
├── tooling/                         Shared tool interfaces, registration and execution
├── api/                             HTTP routes and authentication
├── mcp/                             MCP protocol and server connections
├── bot/                             Telegram commands, buttons and messages
├── automations/                     Schedules, workflow actions and execution
├── providers/                       AI provider integrations
├── db/                              SQLite access, schema and migrations
├── config/                          Configuration and environment parsing
└── utils/                           General-purpose helpers
```

The web dashboard lives in `web/src/`, the Android app in `android/app/src/` and the server tests in `tests/`. Component guides live in `docs/architecture/` and are listed in the [architecture index](../architecture.md#component-guides).

## Resource files

Use the singular resource name for contracts and services and the plural for the module that groups its operations. For example, reminders use [`contracts/reminder.ts`](../../src/contracts/reminder.ts), [`services/reminder.service.ts`](../../src/services/reminder.service.ts) and [`operations/reminders.ts`](../../src/operations/reminders.ts). Use lowercase names with hyphens between words.

## Tool files

Read the [tool layout](tools/layout.md) for the structure of `src/tools/` and `src/tooling/`, file naming conventions and examples.
