# Toro: instructions for coding agents

Toro is a single-user personal assistant: Fastify API, MCP server, Telegram bot, Svelte dashboard and Android app over one SQLite database.

## Read first

Before you add a feature, change an API or tool, or migrate code, read [docs/architecture.md](docs/architecture.md) in full. Its rules are mandatory. Older code that breaks them is not an example to copy.

Before creating, moving or renaming any file, read the [source layout guide](docs/architecture/layout.md).

## Rules that matter most

- Define an action's parameters once, in `src/contracts`. Never copy them into a route, tool, bot file or web page.
- An action that enters from outside is an operation in `src/operations`. REST uses `registerOperations`, tools use `toTools`, Telegram uses `execute`.
- Business rules live in `src/services`. Services and operations never import Fastify, grammY, `src/api`, `src/bot` or `src/tools`.
- Use classes for things with state or connections. Use plain objects and functions for the rest. No inheritance except for errors.
- Input schemas are `.strict()`. In an update, absent means unchanged and `null` means clear.
- An operation input stays a plain `z.object`: no `.refine()`, defaults or coercion.
- An unknown project, contact or ID is an error. Never turn it into `null`.
- MCP clients may propose actions, never approve them. Do not widen any permission while moving code.
- Do not change REST paths, response fields or stored formats without asking the owner.
- Before you delete, move or rename a file, search the whole repository for its name, including `tests` and `*.md`. For example, tests load `docs/workflows/*.json`.

## Commands

Use Node.js 22+, npm for scripts and Bun for dependencies.

| Task | Command |
| --- | --- |
| Install | `bun install --frozen-lockfile && (cd web && bun install --frozen-lockfile)` |
| Type-check the server | `npm run typecheck` |
| One test file | `npx vitest run tests/<file>.test.ts` |
| Everything, before finishing | `npm run check && npm run build` |
| Android tests and debug APK (when `android/` changes) | `(cd android && ./gradlew :app:testDebugUnitTest :app:assembleDebug)` |

Run `npm run check` before you start and note the failures that already exist. Never skip or loosen a test to make it pass.

## Safety

- Never read, print or commit `.env`, `mcp-servers.json`, `data/` or session files.
- Never start, stop or restart the owner's running Toro, and never open its database. Do not run CLI commands that log in, sync, send or import, because they act on real accounts.
- Tests use `:memory:` or temporary databases and fake providers. Never connect them to real accounts.
- Do not add or upgrade dependencies without asking, unless explicitly approved in `docs/architecture.md`.

## When you finish

Report what changed in behaviour, which parameters were renamed (and whether a Custom GPT must re-import `/openapi.json`), which checks you ran with their results, and what you left out.
