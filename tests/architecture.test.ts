import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const files = (dir: string, exts = [".ts"]): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(path.join(dir, e.name), exts) : exts.some((ext) => e.name.endsWith(ext)) ? [path.join(dir, e.name)] : [])
    : [];
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "");
const norm = (p: string) => p.replace(/\\/g, "/");
const importsOf = (file: string) =>
  [...stripComments(fs.readFileSync(file, "utf8")).matchAll(/(?:from\s+|import\s*\(?\s*)["']([^"']+)["']/g)].map(([, spec]) =>
    spec.startsWith(".") ? norm(path.relative("src", path.resolve(path.dirname(file), spec))) : spec);

/** Existing violations. Remove entries, never add one. */
const LEGACY = new Set([
  "services/brain.service.ts -> bot/tool-status.js",
  "services/brain.service.ts -> tools/registry.js",
  "services/job-tracker.service.ts -> bot/rich.js",
]);

const RULES: Array<[layer: string, forbidden: RegExp]> = [
  ["contracts", /^(?!zod$|contracts\/)/],
  ["operations", /^(api|bot|tools|mcp|automations)\/|^(db\/client(\.js)?$|fastify|grammy|@modelcontextprotocol|drizzle-orm|better-sqlite3)/],
  ["services", /^(api|bot|tools|operations)\/|^(fastify|grammy)/],
];

it.each(RULES)("src/%s imports only the layers below it", (layer, forbidden) => {
  const found = files(path.join("src", layer)).flatMap((file) =>
    importsOf(file).filter((spec) => forbidden.test(spec)).map((spec) => `${norm(path.relative("src", file))} -> ${spec}`));
  expect(found.filter((line) => !LEGACY.has(line))).toEqual([]);
});

it("web/src imports only types from src/contracts (W1)", () => {
  const found = files(path.join("web", "src"), [".ts", ".svelte"]).flatMap((file) => {
    const src = stripComments(fs.readFileSync(file, "utf8"));
    return [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].flatMap((match) => {
      if (!match[1].startsWith(".")) return [];
      const target = norm(path.relative("src", path.resolve(path.dirname(file), match[1])));
      if (target.startsWith("..")) return [];
      // The statement starts at the last import or export keyword up to the path
      const before = src.slice(0, match.index + match[0].length);
      const start = [...before.matchAll(/\b(?:import|export)\b/g)].at(-1)?.index ?? 0;
      const typeOnly = /^import\s+type\b/.test(before.slice(start));
      return typeOnly && target.startsWith("contracts/") ? [] : [`${norm(path.relative("web", file))} -> ${target}`];
    });
  });
  expect(found).toEqual([]);
});
