import type { FastifyInstance } from "fastify";
import { createNoteOperations, type NoteOperationDeps } from "../operations/notes.js";
import { registerOperations } from "./operations.adapter.js";

export function registerNoteRoutes(app: FastifyInstance, deps: NoteOperationDeps): void {
  registerOperations(app, createNoteOperations(deps));
}
