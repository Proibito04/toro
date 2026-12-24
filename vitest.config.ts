import { defineConfig } from "vitest/config";
import { isPi } from "./scripts/pi-checks.mjs";

export default defineConfig({
  envDir: false,
  test: {
    environment: "node",
    ...(isPi && { fileParallelism: false, globalSetup: ["./scripts/pi-checks.mjs"] }),
    // Disable automatic discovery of the owner's local sessions.
    env: { CODEX_APP_SERVER_SOCKET: "off", T3_URL: "off" },
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000,
  },
});
