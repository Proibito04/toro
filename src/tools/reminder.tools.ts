import { createReminderOperations, type ReminderOperationDeps } from "../operations/reminders.js";
import { toTools } from "./operations.adapter.js";

export const buildReminderTools = (deps: ReminderOperationDeps) => toTools(createReminderOperations(deps));
