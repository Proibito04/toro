import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Never connect tests to the user's real Codex sessions.
    env: { CODEX_APP_SERVER_SOCKET: "off" },
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000,
  },
});
