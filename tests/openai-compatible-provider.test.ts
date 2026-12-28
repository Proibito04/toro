import { afterEach, expect, it, vi } from "vitest";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible-provider.js";
import { createLogger } from "../src/utils/logger.js";

afterEach(() => { vi.unstubAllGlobals(); });

const provider = new OpenAICompatibleProvider("http://style.test/v1", "m", undefined, createLogger("silent"));
const ask = (extra: { signal?: AbortSignal; timeoutMs?: number }) =>
  provider.completeStructured({ systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "t", ...extra });

/** Never answers: it only ends when the request is given up. */
function silentServer() {
  vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
}

it("gives up at once when the request was cancelled before it started, or while it waits", async () => {
  silentServer();
  await expect(ask({ signal: AbortSignal.abort(new Error("cancelled")), timeoutMs: 2000 })).rejects.toThrow("cancelled");
  const controller = new AbortController();
  const waiting = ask({ signal: controller.signal, timeoutMs: 2000 });
  controller.abort(new Error("cancelled later"));
  await expect(waiting).rejects.toThrow("cancelled later");
});

it("says that it timed out", async () => {
  silentServer();
  await expect(ask({ timeoutMs: 20 })).rejects.toMatchObject({ name: "TimeoutError" });
});

it("does not duplicate /chat/completions when baseUrl has a trailing slash", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] });
  });
  const trailing = new OpenAICompatibleProvider(
    "http://style.test/v1/chat/completions/",
    "m",
    undefined,
    createLogger("silent")
  );
  const out = await trailing.completeStructured<{ ok: boolean }>({
    systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "t",
  });
  expect(out).toEqual({ ok: true });
  expect(urls).toEqual(["http://style.test/v1/chat/completions"]);
});

it("wraps invalid braced non-JSON responses in a descriptive parse error", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ choices: [{ message: { content: "Sorry, {not valid json}" } }] })
  );
  await expect(ask({})).rejects.toThrow(/Failed parsing Style API JSON:/);
});
