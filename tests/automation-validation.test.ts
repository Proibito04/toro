import { describe, expect, it, test, vi } from "vitest";
import { z } from "zod";
import type { Automation, Controls, Definition } from "../src/automations/contracts.js";
import { HandlerRegistry, heartbeat } from "../src/automations/registry.js";
import { buildAutomationTools, definitionInput } from "../src/tools/automations.js";

const permissive = new HandlerRegistry([{ ...heartbeat, schema: z.record(z.any()) }]);
const base = {
  name: "Daily check", handler: "heartbeat", version: 1, parameters: {},
  trigger: { kind: "cron", expression: "0 9 * * *", timezone: "Europe/Rome", misfire: "once" },
};

/** REST and MCP input first, then the registry that also checks what was saved earlier. */
function accepted(patch: object): { input: boolean; registry: boolean } {
  const attempt = (work: () => unknown) => {
    try {
      work();
      return true;
    } catch {
      return false;
    }
  };
  return {
    input: definitionInput.safeParse({ ...base, ...patch }).success,
    registry: attempt(() => permissive.validate({ ...base, ...patch })),
  };
}
const both = { input: true, registry: true };
const neither = { input: false, registry: false };

describe("setting names", () => {
  it.each([
    "password", "userPassword", "passwd", "PASSWD", "db_passwd", "pwd", "userPwd", "pass_word", "passphrase",
    "pin", "PIN", "pins", "PINs", "cardPin", "card_pin", "pinCode", "PINCode", "pincode", "pin2", "p-i-n",
    "otp", "smsOtp", "otpCode", "OTPs", "totp", "smsotp",
    "authorization", "Authorization", "proxy-authorization", "x_authorization", "authorisation",
    "session", "sessionId", "sessionid", "PHPSESSION", "browserSession", "jobSession", "job_session", "jobsession",
    "program", "programs", "programName", "subprogram", "pro_gram",
    "args", "arg", "argv", "extraArgs", "extraargs", "cli_args",
    "script", "scripts", "scriptBody", "nodeScript", "node_script", "nodescript", "postScript", "javascript", "sCrIpT",
    "descriptionScript", "subscriptionscript",
    "accesstoken", "APIToken", "apiKey", "private_key", "accessKey", "clientSecret", "credentials", "cookie",
    "shellCommand", "cmd", "exec", "eval", "executablePath", "filePath", "code", "constructor",
  ])("refuses %s, also nested", (key) => {
    expect(accepted({ parameters: { [key]: "x" } })).toEqual(neither);
    expect(accepted({ parameters: { list: [{ [key]: 1 }] } })).toEqual(neither);
  });

  it.each([
    "description", "jobDescription", "job_description", "subscriptionId", "subscription_id", "subscriptionid",
    "userSubscriptionId", "preSubscription", "unsubscription", "prescription", "transcript", "manuscriptTitle", "descriptor",
    "shippingAddress", "shipping", "opinion", "pinned", "footprint", "obsession", "possession", "largest", "programme",
    "postalCode", "countryCode", "provider", "account", "recipient", "reminderMinutes", "author",
  ])("accepts %s, also nested", (key) => {
    expect(accepted({ parameters: { [key]: "x" } })).toEqual(both);
    expect(accepted({ parameters: { list: [{ [key]: 1 }] } })).toEqual(both);
  });

  it("refuses a very long name quickly", () => {
    const started = performance.now();
    expect(accepted({ parameters: { ["A".repeat(200_000)]: 1 } })).toEqual(neither);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("setting values", () => {
  it.each([
    "..", " .. ", "../x", "..\\x", "a/..", "a/../b", "a\\..\\b", "a/ .. /b", "a/b/../../c", "%2e%2e/x", "a%2F..%2fb", "a/%2E./b",
    "file:/etc/hosts", "file:///etc/hosts", "FILE:notes.txt", "file:", " file: notes", "see file:notes.txt",
    "/etc/hosts", " /etc/hosts", "~/notes", "~", "./run", "C:\\run", "C:/run", "\\\\host\\share",
    "https://example.test", "a\nb", "a\0b", "x".repeat(1025),
  ])("refuses %j", (value) => {
    expect(accepted({ parameters: { note: value } })).toEqual(neither);
    expect(accepted({ parameters: { list: [[value]] } })).toEqual(neither);
  });

  it.each([
    "A/B", "1/2", "profile: home", "profile:home", "2026..2027", "wait...", "a..b/c", "v1.2", "Mario's", "12:30", "50%", "",
  ])("accepts %j", (value) => {
    expect(accepted({ parameters: { note: value } })).toEqual(both);
  });

  it("refuses too much, too deep and what is not JSON in the same way", () => {
    const notes = (length: number) => ({ parameters: { notes: Array.from({ length }, () => "x".repeat(1000)) } });
    expect(accepted(notes(7))).toEqual(both);
    expect(accepted(notes(9))).toEqual(neither);
    let deep: unknown = 1;
    for (let i = 0; i < 12; i++) deep = { deep };
    for (const value of [deep, new Date(0), () => 1, Infinity, new Map()]) {
      expect(accepted({ parameters: { value } })).toEqual(neither);
    }
  });
});

describe("automation names", () => {
  it.each([
    "Rapporto dell'acqua", "Rapporto dell’acqua", "Arte/storia: mostra d'Anna", "Casa: 1/2 (affitto)", "Perché no?".slice(0, -1),
    "S.p.A./luce", "Profile: home", "x".repeat(80),
  ])("accepts %j unchanged", (name) => {
    expect(accepted({ name })).toEqual(both);
    expect(permissive.validate({ ...base, name }).name).toBe(name);
  });

  it.each([
    "", "   ", "x".repeat(81), "/etc/hosts", "~/x", "./x", "../x", "a/../b", "a/..", "C:/x", "https://example.test", "a://b",
    "file:/etc/hosts", "file: x", "Open file:x", "Verify: example.com/login", "example.com:8443/login", "t.me/example",
    "a\nb", "a\\b", "<b>x</b>", "`x`", "a\u202eb", "a\u200bb", "x;y", "$x", "\"x\"",
  ])("refuses %j", (name) => {
    expect(accepted({ name })).toEqual(neither);
  });
});

test("a refusal names the setting but never repeats its value", () => {
  const parsed = definitionInput.safeParse({ ...base, parameters: { userPin: "hidden-value" } });
  expect(parsed.error!.issues).toMatchObject([{ path: ["parameters"], message: expect.stringContaining('"userPin"') }]);
  for (const parameters of [{ userPin: "hidden-value" }, { note: "/hidden-value" }]) {
    const { error } = definitionInput.safeParse({ ...base, parameters });
    expect(JSON.stringify(error!.issues)).not.toContain("hidden-value");
    expect(() => permissive.validate({ ...base, parameters })).toThrow(/^(?!.*hidden-value)/);
  }
});

test("what a handler's schema returns is checked too", () => {
  for (const parameters of [{ sessionId: "x" }, { note: "a/../b" }]) {
    const handlers = new HandlerRegistry([{ ...heartbeat, schema: z.object({}).transform(() => parameters) }]);
    expect(() => handlers.validate(base)).toThrow();
  }
});

test("an AI client can propose a described subscription, but not a script or an OTP", async () => {
  const create = vi.fn((input: unknown): Automation => ({
    ...permissive.validate(input) as Definition, id: "auto_1", revision: 1, enabled: false, retired: false, nextAt: null,
  }));
  const controls = { create, list: vi.fn(), inspect: vi.fn(), history: vi.fn(), change: vi.fn() } as unknown as Controls;
  const propose = buildAutomationTools(controls).find((tool) => tool.name === "propose_automation")!;
  const args = { ...base, name: "Arte/storia: mostra d'Anna", parameters: { description: "Quota", subscriptionId: "A-1" } };
  expect(await propose.execute(args as never, {} as never)).toMatchObject({ status: "saved_disabled", automation: { name: args.name } });

  create.mockClear();
  for (const parameters of [{ script: "x" }, { otp: "1" }, { note: "a/../b" }]) {
    await expect(propose.execute({ ...args, parameters } as never, {} as never)).rejects.toThrow();
  }
  expect(create).not.toHaveBeenCalled();
});
