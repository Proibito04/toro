import type { ToroDatabase } from "../db/client.js";
import { AutomationControls } from "./controls.js";
import { installedRegistry } from "./handlers.js";
import { AutomationStore } from "./store.js";

/** Stdio clients validate proposals against the daemon's schemas without acquiring its resources. */
export function automationClient(database: ToroDatabase, { billSchedules = false } = {}) {
  return new AutomationControls(new AutomationStore(database), installedRegistry(undefined, { billSchedules }));
}
