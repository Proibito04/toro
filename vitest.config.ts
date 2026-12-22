import { defineConfig } from "vitest/config";
import { isPi } from "./scripts/pi-checks.mjs";

export default defineConfig({
  test: {
    environment: "node",
    ...(isPi && { fileParallelism: false, globalSetup: ["./scripts/pi-checks.mjs"] }),
    // Never connect tests to the user's real Codex sessions.
    env: { CODEX_APP_SERVER_SOCKET: "off" },
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000,
  },
});
