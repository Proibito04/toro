import { Bot, GrammyError } from "grammy";
import { describe, expect, it } from "vitest";
import { errorDetails } from "../src/utils/errors.js";
import { createLogger } from "../src/utils/logger.js";

/** What reaches the log for an error, as text and parsed. */
function logged(err: unknown) {
  const lines: string[] = [];
  const logger = createLogger("debug", { write: (line) => void lines.push(line) });
  logger.child({ part: "test" }).warn({ err }, "Something failed");
  return { text: lines.join(""), err: JSON.parse(lines[0]).err };
}

const refused = (description: string) =>
  new GrammyError("Call to 'sendMessage' failed!", { ok: false, error_code: 400, description }, "sendMessage", {
    chat_id: 42, text: "My private text",
  });

describe.each([
  ["a quoted piece of the text", "Bad Request: can't parse entities: unsupported start tag \"pin-4821\" at byte offset 3"],
  ["a link in single quotes", "Bad Request: inline keyboard button URL 'https://toro.example.test/email-password/tok-4821' is invalid: Wrong HTTP URL"],
  ["a link in double quotes", "Bad Request: BUTTON_URL_INVALID \"https://toro.example.test/email-password/tok-4821\""],
  ["a link without quotes", "Bad Request: wrong URL https://toro.example.test/email-password/tok-4821 in the button"],
])("Telegram refuses a message and explains it with %s", (_, description) => {
  const secrets = /4821|email-password|private/;
  const kind = { type: "GrammyError", method: "sendMessage", error_code: 400 };

  it("logs which call failed and where, not the explanation (E5)", () => {
    const { text, err } = logged(refused(description));
    expect(err).toEqual({ ...kind, stack: expect.stringContaining("logger.test") });
    expect(text).not.toMatch(secrets);
  });

  it("the same when another error carries it", () => {
    const cause = refused(description);
    const wrapped = Object.assign(new Error("Telegram send failed", { cause }), { code: "delivery_uncertain" });
    const { text, err } = logged(wrapped);
    expect(err).toEqual({ type: "Error", code: "delivery_uncertain", cause: kind, stack: expect.stringContaining("logger.test") });
    expect(text).not.toMatch(secrets);
    expect(logged(new Error("Workflow failed", { cause: wrapped })).text).not.toMatch(secrets);
    expect(logged(Object.assign(new Error("Middleware failed"), { error: wrapped })).text).not.toMatch(secrets);
  });
});

it("logs a network failure without the bot token in the address (E5)", async () => {
  const bot = new Bot("123456:SECRET", { client: { apiRoot: "http://127.0.0.1:1" } });
  const err = await bot.api.getMe().catch((e: unknown) => e);
  expect((err as { error: Error }).error.message).toContain("SECRET");
  const { text, err: out } = logged(err);
  expect(out).toMatchObject({ type: "HttpError", cause: { type: expect.any(String) } });
  expect(text).not.toContain("SECRET");
});

it("leaves the other errors of the log as they were", () => {
  const err = Object.assign(new Error("Cannot open the file"), { code: "ENOENT" });
  expect(logged(err).err).toMatchObject({ type: "Error", message: "Cannot open the file", code: "ENOENT", stack: err.stack });
  const cause = new Error("The disk is full");
  expect(logged(new Error("Cannot save", { cause })).err).toMatchObject({ type: "Error", message: "Cannot save: The disk is full" });
  expect(logged("text").err).toBe("text");
  expect(logged(undefined).err).toBeUndefined();
});

it("keeps only the kind and the place of an error, also when its message looks like a stack", () => {
  const err = Object.assign(new Error("secret one\n    at secret two (/x/secret.ts:1:2)"), { code: "secret three!", method: "send" });
  const details = errorDetails(err);
  expect(details).toMatchObject({ type: "Error", method: "send", stack: expect.stringMatching(/^ +at .*logger\.test/) });
  expect(JSON.stringify(details)).not.toContain("secret");
  expect(errorDetails("secret")).toEqual({ type: "string" });
});
