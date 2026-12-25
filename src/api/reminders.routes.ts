import type { FastifyInstance } from "fastify";
import { createReminderOperations } from "../operations/reminders.js";
import { registerOperations } from "./operations.adapter.js";
import type { ApiServerDeps } from "./server.js";

export function registerReminderRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  registerOperations(app, createReminderOperations({
    reminderService: deps.memoryService.reminders,
    approvalService: deps.approvalService,
    codexService: deps.codexService,
    reminderLists: deps.reminderLists,
    conversationService: deps.conversationService,
  }));
}
