import { billDefinition, createBillHandler, type BillDependencies } from "./billing/index.js";
import type { Handler } from "./contracts.js";
import { HandlerRegistry, heartbeat } from "./registry.js";

interface Services {
  bill: BillDependencies;
}

interface Registration {
  definition: Omit<Handler, "execute">;
  bind: (services: Services) => Handler["execute"];
}

// The only registration list. Stdio reads the same schemas without constructing any handlers.
const installed: Registration[] = [
  { definition: heartbeat, bind: () => heartbeat.execute },
  { definition: billDefinition, bind: ({ bill }) => createBillHandler(bill).execute },
];

async function unavailable(): Promise<never> {
  throw new Error("Only the daemon executes automations");
}

export function installedRegistry(services?: Services): HandlerRegistry {
  return new HandlerRegistry(installed.map(({ definition, bind }) => ({
    ...definition,
    execute: services ? bind(services) : unavailable,
  })));
}
