import { expect, test } from "vitest";
import { z } from "zod";
import { HandlerRegistry, heartbeat } from "../src/automations/registry.js";

const registry = new HandlerRegistry([heartbeat]);
const base = { name: "Daily check", handler: "heartbeat", trigger: { kind: "cron", expression: "0 9 * * *" } };

test("only known handlers with a stable version and valid schema can be saved", () => {
  expect(registry.validate(base)).toMatchObject({
    mode: "preview", version: 1, parameters: {}, trigger: { timezone: "Europe/Rome", misfire: "once" },
  });
  expect(() => new HandlerRegistry([heartbeat, heartbeat])).toThrow();
  for (const patch of [
    { version: 2 }, { name: "x\r\nanswer" }, { handler: "./script" }, { enabled: true },
    { parameters: { extra: 1 } }, { trigger: { kind: "email", account: "test", provider: "example" } },
    { trigger: { ...base.trigger, run: "echo" } },
  ]) expect(() => registry.validate({ ...base, ...patch })).toThrow();
});

test("unsafe parameters fail even for a permissive schema", () => {
  const handlers = new HandlerRegistry([{ ...heartbeat, schema: z.record(z.any()) }]);
  for (const parameters of [
    { command: "echo" }, { other: [{ api_key: "example" }] }, { value: "/bin/sh" },
    { executablePath: "a" }, { url: "https://example.test" }, { cookie: "abc" },
    { password: "example" }, { fn: () => 1 }, { value: Infinity }, JSON.parse('{"__proto__":{}}'),
  ]) expect(() => handlers.validate({ ...base, parameters })).toThrow();
});

test("owner credentials stay out of child processes", async () => {
  const { childEnvironment } = await import("../src/utils/child-env.js");
  expect(childEnvironment({ TORO_API_KEY: "private", TORO_OAUTH_PASSWORD: "test", PATH: "/test" }))
    .toEqual({ PATH: "/test" });
});
