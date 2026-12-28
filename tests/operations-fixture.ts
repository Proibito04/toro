import { createNoteOperations, type NoteOperationDeps } from "../src/operations/notes.js";
import { createReminderOperations, type ReminderOperationDeps } from "../src/operations/reminders.js";
import type { MemoryService } from "../src/services/memory.service.js";

type Services = Partial<NoteOperationDeps & ReminderOperationDeps> & { memoryService?: MemoryService };

/**
 * For a test that builds its own services: adds the reminder and note operations over them. Toro itself gets both from
 * createCore. Without a `noteService` there are no note operations.
 */
export function withOperations<T extends object>(services: T) {
  const deps = services as Services;
  return {
    ...services,
    reminderOperations: createReminderOperations({ reminderService: deps.memoryService?.reminders, ...deps } as ReminderOperationDeps),
    noteOperations: deps.noteService && createNoteOperations(deps as NoteOperationDeps),
  };
}
