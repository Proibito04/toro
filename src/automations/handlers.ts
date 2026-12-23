import { billDefinition, createBillHandler, type BillDependencies } from "./billing/index.js";
import type { Handler } from "./contracts.js";
import { HandlerRegistry, heartbeat } from "./registry.js";

interface Services {
  bill: BillDependencies;
  browserHandler?: Handler;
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

export function installedRegistry(services?: Services, { billSchedules = false } = {}): HandlerRegistry {
  const handlers: Handler[] = installed.map(({ definition, bind }) => ({
    ...definition,
    execute: services ? bind(services) : unavailable,
  }));
  const bill = handlers.find((handler) => handler.name === "bill")!;
  if (billSchedules) {
    bill.triggers = [...bill.triggers, "cron"];
  } else if (services) {
    // A scheduled run may already be in Liteque when learning is disabled.
    const execute = bill.execute;
    bill.execute = (ctx) => ctx.config.trigger.kind === "cron"
      ? Promise.resolve({ status: "review", result: "bill_schedule_disabled" })
      : execute(ctx);
  }
  if (services?.browserHandler) handlers.push(services.browserHandler);
  return new HandlerRegistry(handlers);
}
