import { createNoteOperations, type NoteOperationDeps } from "../operations/notes.js";
import { toTools } from "./operations.adapter.js";

export const buildNoteTools = (deps: NoteOperationDeps) => toTools(createNoteOperations(deps));
