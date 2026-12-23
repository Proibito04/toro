import type { RunChange, RunSource } from "../../services/job-tracker.service.js";

/** `reset` = load the snapshot again, because some changes are unknown here. */
export type RunUpdate = RunChange | { reset: true };

/**
 * Sends each change of a run once, also those that a reader missed while it was away. `after` is the
 * ID of the last update it received. A reader without one starts with a reset. Returns the way out.
 */
export function followRuns(runs: RunSource, after: unknown, send: (update: RunUpdate, id: number) => void): () => void {
  const known = typeof after === "string" && /^\d{1,15}$/.test(after);
  let cursor = known ? Number(after) : runs.cursor();
  if (!known) send({ reset: true }, cursor);
  const follow = () => {
    const { reset, cursor: latest, changes } = runs.since(cursor);
    cursor = latest;
    if (reset) send({ reset: true }, latest);
    for (const change of changes) send(change, change.seq);
  };
  follow();
  return runs.onChange(follow);
}
