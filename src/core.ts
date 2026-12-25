import type { AppConfig } from "./config/env.js";
import type { ToroDatabase } from "./db/client.js";
import { createNoteOperations } from "./operations/notes.js";
import { createReminderOperations } from "./operations/reminders.js";
import { createCoreServices, type ServerOptions } from "./services/core.js";
import { NoteService } from "./services/note.service.js";
import { NotebookCatalog } from "./services/notebooks.js";
import { ReminderListCatalog } from "./services/reminder-lists.js";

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
    }),
    noteOperations: createNoteOperations({ noteService, notebooks, codexService }),
  };
}
