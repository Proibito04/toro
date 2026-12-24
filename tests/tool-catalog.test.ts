import { expect, it, vi } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/tools/define.js";
import { ToolRegistry, type ToolServices } from "../src/tools/registry.js";

// Register the optional tool families without connecting to any of their services.
function registry() {
  return new ToolRegistry({
    memoryService: {}, calendarService: {}, contactService: {}, noteService: {},
    t3Service: {}, automations: {}, learning: {}, browserChat: {}, whatsappMedia: {},
    messageHumanizer: {}, chatgptRequests: {}, garminService: {},
  } as unknown as ToolServices);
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
