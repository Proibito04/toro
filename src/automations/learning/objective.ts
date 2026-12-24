import { z } from "zod";
import { browserPlan } from "../workflow/browser-scope.js";
import { LearningStop } from "./stop.js";
import { TASK, type Selection, type Wanted } from "./workflow.js";

export const documentCriteria = {
  objective: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/).default(TASK),
  selection: z.enum(["latest", "requested"]).default("latest"),
  number: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/).optional(),
  period: z.string().regex(/^20\d\d-(?:0[1-9]|1[0-2])$/).optional(),
};

export const validCriteria = (args: { selection: Selection; number?: string; period?: string }) =>
  args.selection === "requested" ? !!args.number && !!args.period : !args.number && !args.period;

export interface DocumentObjective {
  task: string;
  selection: Selection;
  requested: Wanted | null;
  target?: string;
  timeoutMs?: number;
}

/** Separate procedures for distinct objectives and selection rules. Values are per-run data. */
export function documentObjective(parameters: Record<string, unknown>): DocumentObjective | null {
  if (!Object.hasOwn(parameters, "checklist")) return null;
  const step = browserPlan(parameters)?.steps.find(({ step }) => step.action === "browser.download");
  if (!step) throw new LearningStop("missing_item_reference");
  const parsed = z.object({
    ...documentCriteria, target: z.string().trim().min(1).max(120).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
  }).refine(validCriteria).safeParse(step.args);
  if (!parsed.success) throw new LearningStop("missing_item_reference");
  const { objective, selection, number, period, target, timeoutMs } = parsed.data;
  return { task: objective + ":" + selection, selection, target, timeoutMs, requested: number && period ? { number, period } : null };
}
