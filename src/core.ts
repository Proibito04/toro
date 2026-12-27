import type { AppConfig } from "./config/env.js";
import type { ToroDatabase } from "./db/client.js";
import { createNoteOperations } from "./operations/notes.js";
import { createReminderOperations } from "./operations/reminders.js";
import { createCoreServices, type ServerOptions } from "./services/core.js";
import { NoteService } from "./services/note.service.js";
import { NotebookCatalog } from "./services/notebooks.js";
import { ReminderListCatalog } from "./services/reminder-lists.js";
import { ReminderReaderService } from "./services/reminder-reader.service.js";
import type { Logger } from "./utils/logger.js";
import { shutdownServices } from "./utils/shutdown.js";

export type Core = ReturnType<typeof createCore>;

/**
 * The services and operations that the entry points share, each built once. It starts nothing (M1): the daemon, the
 * stdio MCP server and the CLI each start what they need. Without `server` it builds what a CLI command needs.
 */
export function createCore(config: AppConfig, database: ToroDatabase, server?: ServerOptions) {
  const services = createCoreServices(config, database, server);
  const { approvalService, codexService, conversationService, memoryService } = services;
  const reminderService = memoryService.reminders;
  const reminderLists = new ReminderListCatalog(reminderService);
  const noteService = new NoteService(database);
  const notebooks = new NotebookCatalog(noteService);
  return {
    ...services,
    reminderLists,
    noteService,
    // REST, the tools and the bot all run these objects (O2)
    reminderOperations: createReminderOperations({
      reminderService, approvalService, codexService, reminderLists, conversationService,
      reminderReader: new ReminderReaderService(database),
    }),
    noteOperations: createNoteOperations({ noteService, notebooks, codexService }),
  };
}

/** Something that runs until the process stops. Without `start`, something else already opens it. */
export type RunningService<Name extends string = string> = {
  name: Name;
  stop: () => void | Promise<void>;
} & (
  // The next service starts only after this one has
  | { waits: true; start: () => PromiseLike<unknown> }
  // Not just `void`: that would also accept a start that returns a promise, and nobody would wait for it
  | { waits?: false; start?: () => void | undefined }
);

/** Starts the services one after the other. `until` (not included) and `from` name a part of the list. */
export async function startServices<Name extends string>(
  services: readonly RunningService<Name>[],
  { from, until }: { from?: NoInfer<Name>; until?: NoInfer<Name> } = {},
): Promise<void> {
  const position = (name: Name) => {
    const index = services.findIndex((service) => service.name === name);
    if (index < 0) throw new Error(`Not in the list of services: ${name}`);
    return index;
  };
  for (const { start, waits } of services.slice(from && position(from), until && position(until))) {
    const started = start?.();
    // Services that need no wait start together, before anything else can run
    if (waits) await started;
  }
}

/**
 * Stops the services one after the other, also when one of them fails, and tells whether all of them stopped well.
 * The order is the reverse of the start order (M2), unless `order` keeps an older one.
 */
export function stopServices<Name extends string>(
  services: readonly RunningService<Name>[],
  logger: Pick<Logger, "error">,
  order?: readonly NoInfer<Name>[],
): Promise<boolean> {
  const sorted = order
    ? services.toSorted((a, b) => order.indexOf(a.name) - order.indexOf(b.name))
    : services.toReversed();
  return shutdownServices(Object.fromEntries(sorted.map(({ name, stop }) => [name, stop])), logger);
}
