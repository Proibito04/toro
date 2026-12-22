import lockChecks, { isPi } from "./pi-checks.mjs";

if (isPi) process.title = "toro-tsc";
lockChecks();
await import("typescript/bin/tsc");
