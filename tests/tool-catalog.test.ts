import { expect, it, vi } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/tools/define.js";
import { ToolRegistry, type ToolServices } from "../src/tools/registry.js";
import { withOperations } from "./operations-fixture.js";

// Register the optional tool families without connecting to any of their services.
function registry() {
  return new ToolRegistry(withOperations({
    memoryService: {}, calendarService: {}, contactService: {}, noteService: {},
    t3Service: {}, automations: {}, learning: {}, whatsappMedia: {},
    messageHumanizer: {}, chatgptRequests: {}, garminService: {},
  } as unknown as ToolServices));
}

it("describes the brain's native tool parameters, keeping the quoted platform value \"any\"", () => {
  const catalog = registry().renderToolCatalogForPrompt();
  // Only inspect signatures. Descriptions use the English word "any", and enums can contain "any".
  const signatures = catalog.replace(/\/\*.*?\*\//gs, "").split("\n").map(line => line.split(") [")[0]);
  expect(signatures.filter(s => /\bany\b/.test(s.replace(/"(?:\\.|[^"\\])*"/g, "")))).toEqual([]);
  expect(catalog).toContain('platform?: "telegram" | "whatsapp" | "email" | "any"');
  expect(catalog).toContain('chat_types?: ("dm" | "group" | "supergroup" | "channel")[]');
  expect(catalog).toContain("emails?: { value: string, types?: string[] }[]");
  expect(catalog).toContain("worktree?: { base_ref: string, start_from_origin?: boolean, branch?: string }");
  expect(catalog).toContain("answers: Record<string, unknown>");
  expect(catalog).toContain("automation_id: string");
  expect(catalog).toContain("parameters: Record<string, unknown>");
  expect(catalog).toContain('trigger: { kind: "manual" } | { kind: "cron", expression: string, timezone: string, misfire?: "once" | "skip" } | { kind: "mail", account: string, filter?: { field: "from"');
  expect(catalog).toContain("attachments?: (string | { path: string, filename?: string, content_type?: string } | { filename: string, content_base64: string, content_type?: string })[]");
});

it("renders literals, typed records and the input to effects, reserving any for unconstrained values", () => {
  const tools = registry();
  const fixture = defineTool({
    name: "fixture", category: "second_brain", kind: "read", description: "Test shape",
    shape: {
      input: z.record(z.union([z.literal("any"), z.literal(0), z.literal(false), z.literal(null)])),
      value: z.string().transform(Number).nullable().optional(),
      anything: z.any(),
    },
    execute: async () => ({}),
  });
  vi.spyOn(tools, "listTools").mockReturnValue([fixture]);
  expect(tools.renderToolCatalogForPrompt()).toContain(
    'fixture(input: Record<string, "any" | 0 | false | null>, value?: string | null, anything: any)'
  );
});

it("names a type once when a field accepts two kinds of the same type", () => {
  const tools = registry();
  const date = z.union([z.string().datetime({ offset: true }), z.string().date()]);
  const fixture = defineTool({
    name: "dated", category: "notes", kind: "read", description: "Test union",
    shape: { day: date, until: date.nullable().optional(), days: z.array(date), mixed: z.union([date, z.number()]) },
    execute: async () => ({}),
  });
  vi.spyOn(tools, "listTools").mockReturnValue([fixture]);
  expect(tools.renderToolCatalogForPrompt()).toContain(
    "dated(day: string, until?: string | null, days: string[], mixed: string | number)"
  );
});

it("describes a native refinement over any without running the predicate", () => {
  const tools = registry();
  const isText = vi.fn((v: unknown) => typeof v === "string");
  const fixture = defineTool({
    name: "refined", category: "second_brain", kind: "read", description: "Test refinement",
    shape: {
      constrained: z.any().refine(isText), unrestricted: z.any(), text: z.string().refine(isText),
    },
    execute: async () => ({}),
  });
  vi.spyOn(tools, "listTools").mockReturnValue([fixture]);
  for (const projectMode of [false, true]) {
    expect.soft(tools.renderToolCatalogForPrompt({ projectMode })).toContain(
      "refined(constrained: unknown, unrestricted: any, text: string)"
    );
  }
  expect(isText).not.toHaveBeenCalled();
});

function externalSignature(properties: Record<string, unknown>, required: string[] = [], projectMode = false) {
  const tools = registry();
  vi.spyOn(tools, "listExternalTools").mockReturnValue([{
    fullName: "test__lookup", serverName: "test", originalName: "lookup", description: "Lookup",
    requireApproval: false, inputSchema: { type: "object", properties, required },
  }]);
  return tools.renderToolCatalogForPrompt({ projectMode }).split("\n").find(line => line.startsWith("- test__lookup("));
}

it("distinguishes external MCP alternatives and constants from unrestricted parameters", () => {
  const line = externalSignature({
    value: { anyOf: [{ type: "string" }, { type: "number" }] },
    fixed: { const: "any" },
    free: {},
    choice: { oneOf: [{ const: false }, { const: 0 }, { const: null }] },
    mode: { enum: ["exact", "any"] },
    limit: { type: "integer", description: "Max results" },
  }, ["value", "fixed", "free"]);
  expect(line).toBe(
    '- test__lookup(value: string | number, fixed: "any", free: any, choice?: false | 0 | null, ' +
    'mode?: "exact" | "any", limit?: integer /* Max results */) [external_mcp]: Lookup'
  );
});

it("shows nested external MCP compositions, object properties, records and array items", () => {
  const line = externalSignature({
    filter: { allOf: [
      { properties: { id: { type: ["integer", "string"] } }, required: ["id"] },
      { properties: { tags: { items: { oneOf: [{ const: "red" }, { const: "blue" }] } } } },
    ] },
    flags: { additionalProperties: { type: "boolean" } },
  });
  expect(line).toContain('filter?: { id: integer | string } & { tags?: ("red" | "blue")[] }');
  expect(line).toContain("flags?: Record<string, boolean>");
});

it("keeps constraints without a type visible and recognizes unrestricted external MCP schemas", () => {
  const line = externalSignature({
    code: { pattern: "^A" }, count: { minimum: 1 }, ref: { $ref: "#/$defs/Item" },
    excluded: { not: { const: "reserved" } }, blocked: false, open: true,
    annotated: { description: "Any JSON", title: "Payload", default: 42, examples: [1, false] },
  });
  expect(line).toContain('code?: {"pattern":"^A"}, count?: {"minimum":1}, ref?: {"$ref":"#/$defs/Item"}');
  expect(line).toContain('excluded?: {"not":{"const":"reserved"}}, blocked?: never, open?: any, annotated?: any /* Any JSON */');
});

it("keeps sibling constraints and exclusive alternatives when an external MCP branch is unrestricted", () => {
  const line = externalSignature({
    bounded: { allOf: [{}], minimum: 1 }, exclusive: { oneOf: [true, { type: "string" }] },
    mixed: { allOf: [true, { anyOf: [{ type: "integer" }, { type: "null" }] }, { minimum: 0 }] },
  });
  expect(line).toContain('bounded?: {"allOf":[{}],"minimum":1}');
  expect(line).toContain('exclusive?: {"oneOf":[true,{"type":"string"}]}');
  expect(line).toContain('mixed?: (integer | null) & {"minimum":0}');
});

it.each([false, true])("preserves overlapping external oneOf branches (project mode %s)", projectMode => {
  const oneOf = [{ type: "string" }, { const: "reserved" }];
  const line = externalSignature({
    mode: { oneOf }, typed: { type: "string", oneOf },
    numeric: { oneOf: [{ type: "number" }, { type: "integer" }] },
    option: { oneOf: [{ type: "string" }, { type: "number" }] }, unrestricted: {},
  }, ["mode"], projectMode);
  expect(line).toContain(
    'mode: {"oneOf":[{"type":"string"},{"const":"reserved"}]}, ' +
    'typed?: {"type":"string","oneOf":[{"type":"string"},{"const":"reserved"}]}, ' +
    'numeric?: {"oneOf":[{"type":"number"},{"type":"integer"}]}, option?: string | number, unrestricted?: any'
  );
});

it.each([false, true])("groups unions in a single external array alternative (project mode %s)", projectMode => {
  const line = externalSignature({
    values: { allOf: [{ type: "array" }, { items: { anyOf: [{ type: ["integer", "null"] }] } }] },
    colors: { items: { oneOf: [{ enum: ["red", "blue"] }] } },
  }, ["values"], projectMode);
  expect(line).toContain('values: array & (integer | null)[], colors?: ("red" | "blue")[]');
});
