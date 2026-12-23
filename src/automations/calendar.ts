import { Cron } from "croner";
import type { Automation, RunStore, Trigger } from "./contracts.js";

const PREVIEW = 3;
/** Lateness still counted as on time under the "skip" policy: slow polls, not downtime. */
const ON_TIME_MS = 30_000;

/**
 * The next three due instants strictly after `after`, in UTC. Empty for triggers without a calendar.
 * Throws if the expression or timezone is invalid, or if the expression never recurs.
 */
export function occurrences(trigger: Trigger, after: Date): string[] {
  if (trigger.kind !== "cron") return [];
  // Croner would silently use the timezone of the host.
  if (!trigger.timezone.trim()) throw new Error("A calendar trigger needs a timezone");
  const next = new Cron(trigger.expression, {
    timezone: trigger.timezone,
    mode: "5-part",
    // Listed hours such as "30 2,14 * * *" run once each on both daylight-saving days.
    fixedTimeRule: "no-wildcard",
    paused: true,
  }).nextRuns(PREVIEW, after);
  // Impossible dates have no occurrence. Croner also accepts a single ISO date, which is not a schedule.
  if (next.length < PREVIEW) throw new Error("The calendar expression does not recur");
  return next.map(date => date.toISOString());
}

/**
 * Advances every due automation by one step. Call it from the existing poll. The store admits the
 * run and moves the due instant atomically, so repeated or concurrent ticks are harmless.
 * One failing automation does not hold back the others: failures are thrown together at the end.
 */
export function tickCalendar(store: RunStore, now: Date, available?: (config: Automation) => boolean): void {
  const failures: Error[] = [];
  for (const config of store.list()) {
    const { id, revision, enabled, retired, trigger, nextAt } = config;
    if (!enabled || retired || trigger.kind !== "cron" || !nextAt) continue;
    if (available && !available(config)) continue;
    const late = now.getTime() - Date.parse(nextAt);
    if (late < 0) continue;
    try {
      const skip = trigger.misfire === "skip" && late > ON_TIME_MS;
      // After a skip, an occurrence that is still on time stays due and is admitted by the next tick.
      const from = skip ? new Date(now.getTime() - ON_TIME_MS) : now;
      store.advance(id, revision, nextAt, occurrences(trigger, from)[0]!, skip);
    } catch (cause) {
      failures.push(new Error(`Could not advance automation ${id}`, { cause }));
    }
  }
  if (failures.length) throw new AggregateError(failures, "Calendar tick failed");
}
