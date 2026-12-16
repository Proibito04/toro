import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TORO_BOT_COMMANDS } from "../src/bot/telegram.bot.js";

const source = fs.readFileSync(path.resolve(__dirname, "../src/bot/telegram.bot.ts"), "utf8");
const handled = new Set([...source.matchAll(/bot\.command\("([^"]+)"/g)].map((m) => m[1]));

describe("Telegram command menu", () => {
  it("only lists commands that have a handler", () => {
    const missing = TORO_BOT_COMMANDS.map((c) => c.command).filter((c) => !handled.has(c));
    expect(missing).toEqual([]);
  });

  it("meets Telegram's limits for commands and descriptions", () => {
    expect(TORO_BOT_COMMANDS.length).toBeLessThanOrEqual(100);
    for (const { command, description } of TORO_BOT_COMMANDS) {
      expect(command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(256);
    }
    expect(new Set(TORO_BOT_COMMANDS.map((c) => c.command)).size).toBe(TORO_BOT_COMMANDS.length);
  });
});
