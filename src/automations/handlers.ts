import type { Handler } from "./contracts.js";
import { HandlerRegistry, heartbeat } from "./registry.js";
import { workflowHandlerDefinition } from "./workflow/schema.js";

export interface HandlerServices {
  workflow?: Handler["execute"];
  browserHandler?: Handler;
  handlers?: Handler[];
}

interface Registration {
  definition: Omit<Handler, "execute">;
  bind: (services: HandlerServices) => Handler["execute"];
}

// The only registration list. Stdio reads the same schemas without constructing any handlers.
const installed: Registration[] = [
  { definition: heartbeat, bind: () => heartbeat.execute },
  { definition: workflowHandlerDefinition, bind: services => services.workflow ?? unavailable },
];

async function unavailable(): Promise<never> {
  throw new Error("Only the daemon executes automations");
}

export function installedRegistry(services?: HandlerServices): HandlerRegistry {
  const handlers: Handler[] = installed.map(({ definition, bind }) => ({
    ...definition,
    execute: services ? bind(services) : unavailable,
  }));
  if (services?.browserHandler) handlers.push(services.browserHandler);
  if (services?.handlers) handlers.push(...services.handlers);
  return new HandlerRegistry(handlers);
}
