import { Bot, GrammyError } from "grammy";
import { expect, it } from "vitest";
import { errorDetails } from "../src/utils/errors.js";
import { createLogger } from "../src/utils/logger.js";

/** What reaches the log for an error, as text and parsed. */
function logged(err: unknown) {
  const lines: string[] = [];
  const logger = createLogger("debug", { write: (line) => void lines.push(line) });
  logger.child({ part: "test" }).warn({ err }, "Something failed");
  return { text: lines.join(""), err: JSON.parse(lines[0]).err };
}

it("logs why Telegram refused a message, without the message (E5)", () => {
  const description = "Bad Request: can't parse entities: unsupported start tag \"pin-4821\" at byte offset 3";
  const err = new GrammyError("Call to 'sendMessage' failed!", { ok: false, error_code: 400, description }, "sendMessage", {
    chat_id: 42, text: "My private text",
  });
  const { text, err: out } = logged(err);
  expect(out).toMatchObject({
    type: "GrammyError", method: "sendMessage", error_code: 400, stack: expect.stringContaining("logger.test"),
    description: "Bad Request: can't parse entities: unsupported start tag \"[redacted]\" at byte offset 3",
  });
  expect(text).not.toMatch(/private|4821/);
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
