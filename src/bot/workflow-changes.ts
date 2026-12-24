import { describeMailFilter, mailFilter } from "../automations/mail-filter.js";

/** Compares, merges and describes workflow drafts. A draft may be incomplete, so nothing here trusts its shape. */

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keysOf(...objects: Json[]): string[] {
  const keys = new Set(objects.flatMap((object) => Object.keys(object)));
  return [...keys].filter((key) => objects.some((object) => object[key] !== undefined));
}

/** The order of keys, and keys set to undefined, make no difference. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  return isObject(a) && isObject(b) && keysOf(a, b).every((key) => sameJson(a[key], b[key]));
}

type Step = Json & { id: string };

/** Null when the steps cannot be told apart, as in a plain-language checklist. */
function stepsOf({ checklist = [] }: Json): Step[] | null {
  if (!Array.isArray(checklist)) return null;
  if (!checklist.every((step): step is Step => isObject(step) && typeof step.id === "string")) return null;
  return new Set(checklist.map((step) => step.id)).size === checklist.length ? checklist : null;
}

// ------------------------------------------------------------------ merge

/** Compared field by field. Every other setting counts as one value. */
const SECTIONS = new Set(["trigger", "parameters", "policy", "notifications"]);

export interface Merged {
  definition: Json;
  /** Places that both sides changed in different ways. The preferred side won there. */
  conflicts: string[];
}

/**
 * Applies what changed from `base` to `theirs` onto `mine`. Undoing a change is the same operation,
 * from the changed version back to the one before it.
 */
export function mergeDefinitions(base: Json, mine: Json, theirs: Json, prefer: "mine" | "theirs"): Merged {
  const conflicts: string[] = [];
  const pick = (b: unknown, m: unknown, t: unknown, place: string): unknown => {
    if (sameJson(m, t) || sameJson(b, t)) return m;
    if (sameJson(b, m)) return t;
    conflicts.push(place);
    return prefer === "mine" ? m : t;
  };
  const fields = (b: Json, m: Json, t: Json, place: (key: string) => string): Json => {
    const result: Json = {};
    for (const key of keysOf(m, t)) {
      const value = pick(b[key], m[key], t[key], place(key));
      if (value !== undefined) result[key] = value;
    }
    return result;
  };
  const steps = (): unknown => {
    const lists = [base, mine, theirs].map(stepsOf);
    const [b, m, t] = lists;
    if (!b || !m || !t) return pick(base.checklist, mine.checklist, theirs.checklist, "checklist");
    const [from, own, other] = [b, m, t].map((list) => new Map(list.map((step) => [step.id, step])));
    const merged = new Map<string, unknown>();
    for (const id of new Set([...own.keys(), ...other.keys()])) {
      const [was, ours, their] = [from.get(id), own.get(id), other.get(id)];
      const name = stepName(ours ?? their!);
      const step = ours && their
        ? fields(was ?? {}, ours, their, (key) => `${name}: ${key}`)
        : pick(was, ours, their, name);
      if (step) merged.set(id, step);
    }
    const ids = (list: Step[]) => list.map((step) => step.id);
    return order(ids(b), ids(m), ids(t)).filter((id) => merged.has(id)).map((id) => merged.get(id));
  };
  const order = (b: string[], m: string[], t: string[]): string[] => {
    const shared = (list: string[], other: string[]) => list.filter((id) => other.includes(id));
    const mineMoved = !sameJson(shared(b, m), shared(m, b));
    const theirsMoved = !sameJson(shared(b, t), shared(t, b));
    const clash = mineMoved && theirsMoved && !sameJson(shared(m, t), shared(t, m));
    if (clash) conflicts.push("order of the steps");
    const [first, second] = (clash ? prefer === "theirs" : theirsMoved) ? [t, m] : [m, t];
    const result = [...first];
    // A step that only one side has goes right after the step it follows there
    second.forEach((id, i) => {
      if (result.includes(id)) return;
      const previous = second.slice(0, i).findLast((other) => result.includes(other));
      result.splice(previous === undefined ? 0 : result.indexOf(previous) + 1, 0, id);
    });
    return result;
  };

  const definition: Json = {};
  for (const key of keysOf(mine, theirs)) {
    const [b, m, t] = [base[key] ?? {}, mine[key], theirs[key]];
    // The fields of two different kinds of trigger make no sense together
    const byField = SECTIONS.has(key) && isObject(b) && isObject(m) && isObject(t) &&
      (key !== "trigger" || (b.kind === m.kind && m.kind === t.kind));
    const value = key === "checklist" ? steps()
      : byField ? fields(b, m, t, (field) => `${key}: ${field}`)
      : pick(base[key], m, t, key);
    if (value !== undefined) definition[key] = value;
  }
  return { definition, conflicts };
}

// ------------------------------------------------------------------ words

/** What the catalog knows about an action */
export type ActionLookup = (action: string) => { label: string; aiAssisted: boolean } | undefined;

export interface DescribeOptions {
  /** Longest value shown. Left out for a review, where nothing may be cut. */
  clip?: number;
  actions?: ActionLookup;
}

export function stepName(step: Json, actions?: ActionLookup): string {
  const { title, action, id } = step;
  if (typeof title === "string" && title.trim()) return title.trim();
  return (typeof action === "string" && (actions?.(action)?.label ?? action)) || String(id ?? "Unnamed step");
}

export function showValue(value: unknown, clip = Infinity): string {
  if (value === undefined || value === "") return "none";
  if (typeof value === "boolean") return value ? "yes" : "no";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > clip ? `${text.slice(0, clip - 1)}…` : text;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Common schedules in words. Any other one stays as written. */
function describeCron(expression: string): string {
  const [minute = "", hour = "", day, month, weekday, ...rest] = expression.trim().split(/\s+/);
  if (rest.length || month !== "*" || !weekday || !/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour)) return expression;
  const at = `at ${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (day === "*") {
    if (weekday === "*") return `Every day ${at}`;
    if (weekday === "1-5") return `Monday to Friday ${at}`;
    if (/^[0-7](,[0-7])*$/.test(weekday)) return `Every ${weekday.split(",").map((n) => DAYS[Number(n) % 7]).join(", ")} ${at}`;
  }
  return weekday === "*" && /^\d{1,2}$/.test(day) ? `Day ${day} of every month ${at}` : expression;
}

export function describeTrigger(trigger: unknown): string {
  if (!isObject(trigger)) return "not set yet";
  if (trigger.kind === "manual") return "Only when you start it";
  if (trigger.kind === "cron" && typeof trigger.expression === "string") {
    const { expression, timezone = "Europe/Rome", misfire = "once" } = trigger;
    return `${describeCron(expression)} (${timezone}), ${
      misfire === "skip" ? "missed runs are skipped" : "one catch-up run after downtime"}`;
  }
  if (trigger.kind === "mail") {
    const account = trigger.account ?? "a mailbox to choose";
    if (trigger.filter === undefined) return `Every new email in ${account}`;
    const filter = mailFilter.safeParse(trigger.filter);
    return `New email in ${account} where ${filter.success ? describeMailFilter(filter.data) : JSON.stringify(trigger.filter)}`;
  }
  return JSON.stringify(trigger);
}

/** Set by Toro: approval always publishes the live version. */
const FIXED = new Set(["handler", "version", "mode"]);
const LABELS: Record<string, string> = {
  name: "Name", description: "Description", parameters: "Parameter", policy: "Policy", notifications: "Notification",
};

/** One line for each difference, in the order the editor shows them. */
export function describeChanges(before: Json, after: Json, options: DescribeOptions = {}): string[] {
  const { clip, actions } = options;
  const show = (value: unknown) => showValue(value, clip);
  const lines: string[] = [];
  const compare = (b: Json, a: Json, label: (key: string) => string, skip: (key: string) => boolean = () => false) => {
    for (const key of keysOf(b, a)) {
      if (!skip(key) && !sameJson(b[key], a[key])) lines.push(`${label(key)}: ${show(b[key])} → ${show(a[key])}`);
    }
  };

  compare(before, after, (key) => LABELS[key] ?? key, (key) => FIXED.has(key) || SECTIONS.has(key) || key === "checklist");
  if (!sameJson(before.trigger, after.trigger)) {
    lines.push(`When: ${describeTrigger(before.trigger)} → ${describeTrigger(after.trigger)}`);
  }

  const [was, now] = [stepsOf(before), stepsOf(after)];
  if (!was || !now) {
    if (!sameJson(before.checklist, after.checklist)) lines.push("The checklist was replaced");
  } else {
    const place = (list: Step[], step: Step) => `step ${list.indexOf(step) + 1}, “${stepName(step, actions)}”`;
    const [old, current] = [was, now].map((list) => new Map(list.map((step) => [step.id, step])));
    for (const step of was) if (!current.has(step.id)) lines.push(`Removed ${place(was, step)}`);
    for (const step of now) if (!old.has(step.id)) lines.push(`Added ${place(now, step)}`);
    const kept = (list: Step[], other: Map<string, Step>) => list.map((step) => step.id).filter((id) => other.has(id));
    if (!sameJson(kept(was, current), kept(now, old))) {
      lines.push(`New order: ${now.map((step) => stepName(step, actions)).join(", ")}`);
    }
    for (const step of now) {
      const previous = old.get(step.id);
      if (previous) compare(previous, step, (key) => `Changed ${place(now, step)}, ${key}`);
    }
  }

  for (const section of ["parameters", "policy", "notifications"]) {
    const [b, a] = [before[section] ?? {}, after[section] ?? {}];
    if (isObject(b) && isObject(a)) compare(b, a, (key) => `${LABELS[section]} ${key}`);
    else if (!sameJson(b, a)) lines.push(`${LABELS[section]}: ${show(b)} → ${show(a)}`);
  }
  return lines;
}
