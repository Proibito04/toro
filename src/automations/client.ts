import type { ToroDatabase } from "../db/client.js";
import { billDefinition } from "./billing/index.js";
import { AutomationControls } from "./controls.js";
import { HandlerRegistry, heartbeat } from "./registry.js";
import { AutomationStore } from "./store.js";

/** Stdio clients validate proposals against the daemon's schemas without acquiring its resources. */
export function automationClient(database: ToroDatabase) {
  const handlers = [heartbeat, billDefinition].map(handler => ({
    ...handler,
    async execute(): Promise<never> { throw new Error("Only the daemon executes automations"); },
  }));
  return new AutomationControls(new AutomationStore(database), new HandlerRegistry(handlers));
}
