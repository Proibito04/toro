import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const files = (dir: string, exts = [".ts"]): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(path.join(dir, e.name), exts) : exts.some((ext) => e.name.endsWith(ext)) ? [path.join(dir, e.name)] : [])
    : [];
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "");
const norm = (p: string) => p.replace(/\\/g, "/");
/** Every import and re-export of a file. Relative ones become paths from src. Only `import type ...` is type-only. */
const importsOf = (file: string, code = fs.readFileSync(file, "utf8")) => {
  const src = stripComments(code);
  // A specifier starts like a name or a path. This skips the text between two strings, as in ["from", "to"]
  return [...src.matchAll(/(?:\bfrom\s*["']|\bimport\s*(?:["']|\(\s*["'`]))([\w.@#/][^"'`]*)["'`]/g)].map((match) => {
    // The statement starts at the last import or export keyword up to the path
    const before = src.slice(0, match.index + match[0].length);
    const start = [...before.matchAll(/\b(?:import|export)\b/g)].at(-1)?.index ?? 0;
    const relative = match[1].startsWith(".");
    return {
      spec: relative ? norm(path.relative("src", path.resolve(path.dirname(file), match[1]))) : match[1],
      relative,
      typeOnly: /^import\s+type\b/.test(before.slice(start)),
    };
  });
};

/** Existing violations. Remove entries, never add one. */
const LEGACY = new Set([
  "services/brain.service.ts -> bot/tool-status.js",
  "services/brain.service.ts -> tools/registry.js",
  "services/job-tracker.service.ts -> bot/rich.js",
]);

interface Rule { forbidden: RegExp; /** Allowed with `import type`. */ typeOnly?: RegExp }
const RULES: Record<"contracts" | "operations" | "services" | "core.ts", Rule> = {
  contracts: { forbidden: /^(?!zod$|contracts\/)/ },
  operations: {
    // Everything in src/db is Drizzle or SQLite. Operations may only name its row types
    forbidden: /^(api|bot|tools|mcp|automations|db)\/|^core\.(js|ts)$|^(fastify|grammy|@modelcontextprotocol|drizzle-orm|better-sqlite3|(node:)?sqlite)/,
    typeOnly: /^db\/schema(\.js)?$/,
  },
  services: { forbidden: /^(api|bot|tools|operations)\/|^core\.(js|ts)$|^(fastify|grammy)/ },
  // The surfaces get the core from an entry point. It knows none of them
  "core.ts": { forbidden: /^(api|bot|tools|mcp|automations)\/|^(fastify|grammy|@modelcontextprotocol)/ },
};
type Layer = keyof typeof RULES;

const violations = (layer: Layer, file: string, code?: string) => {
  const { forbidden, typeOnly } = RULES[layer];
  return importsOf(file, code)
    .filter((found) => forbidden.test(found.spec) && !(found.typeOnly && typeOnly?.test(found.spec)))
    .map(({ spec }) => `${norm(path.relative("src", file))} -> ${spec}`);
};

it.each(Object.keys(RULES) as Layer[])("src/%s imports only the layers below it", (layer) => {
  const source = path.join("src", layer);
  const found = (layer.endsWith(".ts") ? [source] : files(source)).flatMap((file) => violations(layer, file));
  expect(found.filter((line) => !LEGACY.has(line))).toEqual([]);
});

it.each([
  ['import { reminders } from "../db/schema.js";', "db/schema.js"],
  ['import { type ReminderRow, reminders } from "../db/schema.js";', "db/schema.js"],
  ['export { reminders } from "../db/schema.js";', "db/schema.js"],
  ['const { reminders } = await import("../db/schema.js");', "db/schema.js"],
  ["const { reminders } = await import(`../db/schema.js`);", "db/schema.js"],
  ["const table = await import(`../db/${name}.js`);", "db/${name}.js"],
  // The exception ends with its own statement
  ['import type { ReminderRow } from "../db/schema.js";\nimport { reminders } from "../db/schema.js";', "db/schema.js"],
  ['import type { ToroDatabase } from "../db/client.js";', "db/client.js"],
  ['import { DatabaseSync } from "node:sqlite";', "node:sqlite"],
  ['import type { DatabaseSync } from "node:sqlite";', "node:sqlite"],
  ['import Database from "better-sqlite3";', "better-sqlite3"],
  ['import { eq } from "drizzle-orm";', "drizzle-orm"],
])("an operation may not use the database: %s", (code, spec) => {
  expect(violations("operations", "src/operations/sample.ts", code)).toEqual([`operations/sample.ts -> ${spec}`]);
});

it.each([
  'import type { ReminderRow } from "../db/schema.js";',
  'import type {\n  PendingActionRow,\n  ReminderRow,\n} from "../db/schema.js";',
  'const range = z.enum(["from", "to"]);',
])("an operation may contain: %s", (code) => {
  expect(violations("operations", "src/operations/sample.ts", code)).toEqual([]);
});

describe("createCore builds the shared services and operations once (O2, M1)", () => {
  const sources = files("src").map((file) => ({ file: norm(path.relative("src", file)), code: stripComments(fs.readFileSync(file, "utf8")) }));
  const mentions = (name: string) => sources.filter(({ code }) => new RegExp(`\\b${name}\\b`).test(code)).map(({ file }) => file).sort();
  const calls = (name: string) => sources.flatMap(({ file, code }) =>
    [...code.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "g"))].map(() => file));
  const factories = sources.filter(({ file }) => file.startsWith("operations/")).flatMap(({ file, code }) =>
    [...code.matchAll(/\b(?:function|const) (create\w*Operations)\b/g)].map((match) => ({ file, factory: match[1] })));

  it("finds the factories", () => {
    expect(factories.map(({ factory }) => factory).sort()).toEqual(["createNoteOperations", "createReminderOperations"]);
  });

  it.each(factories)("only src/core.ts calls $factory, once", ({ file, factory }) => {
    expect(mentions(factory)).toEqual(["core.ts", file]);
    expect(calls(factory)).toEqual(["core.ts"]);
  });

  it("only the three entry points call createCore, and nothing else builds the services", () => {
    expect(calls("createCore").sort()).toEqual(["cli.ts", "index.ts", "mcp-stdio.ts"]);
    expect(mentions("createCoreServices")).toEqual(["core.ts", "services/core.ts"]);
    expect(calls("createCoreServices")).toEqual(["core.ts"]);
  });
});

it("web/src imports only types from src/contracts (W1)", () => {
  const found = files(path.join("web", "src"), [".ts", ".svelte"]).flatMap((file) =>
    importsOf(file)
      .filter(({ spec, relative, typeOnly }) => relative && !spec.startsWith("..") && !(typeOnly && spec.startsWith("contracts/")))
      .map(({ spec }) => `${norm(path.relative("web", file))} -> ${spec}`));
  expect(found).toEqual([]);
});
