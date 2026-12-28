import type { Definition, Json, Step } from './types.js';

const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

/** Compares JSON. Key order and keys set to undefined do not count as a difference. */
export function equal(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => equal(item, b[i]));
	if (!isObject(a) || !isObject(b)) return false;
	return keysOf(a, b).every(key => equal(a[key], b[key]));
}
const keysOf = (...objects: Json[]) => [...new Set(objects.flatMap(Object.keys))].filter(key => objects.some(o => o[key] !== undefined));

/** One difference between two definitions. `step` is the id of the step it belongs to. */
export interface Change {
	kind: 'added' | 'removed' | 'changed' | 'moved';
	/** Definition key, or the key inside the step, trigger, policy, notifications or parameters. */
	field: string;
	area: 'definition' | 'trigger' | 'parameters' | 'policy' | 'notifications' | 'step';
	step?: string;
	before?: unknown;
	after?: unknown;
}

const kindOf = (before: unknown, after: unknown) => before === undefined ? 'added' : after === undefined ? 'removed' : 'changed';
const groups = ['parameters', 'policy', 'notifications'] as const;
/** Fixed for every workflow. Approval always publishes the live version. */
const fixed = ['handler', 'version', 'mode'];
const settled = new Set<string>([...fixed, 'trigger', 'checklist', ...groups]);

function fieldsThatDiffer(before: Json, after: Json): Pick<Change, 'kind' | 'field' | 'before' | 'after'>[] {
	return keysOf(before, after).filter(key => !equal(before[key], after[key]))
		.map(field => ({ kind: kindOf(before[field], after[field]), field, before: before[field], after: after[field] }));
}

export function diff(before: Definition, after: Definition): Change[] {
	const [old, now] = [before as unknown as Json, after as unknown as Json];
	const changes: Change[] = fieldsThatDiffer(old, now).filter(({ field }) => !settled.has(field)).map(change => ({ ...change, area: 'definition' }));
	if (!equal(before.trigger, after.trigger)) {
		changes.push({ kind: 'changed', area: 'trigger', field: 'trigger', before: before.trigger, after: after.trigger });
	}
	const [was, is] = [before.checklist, after.checklist].map(steps => new Map(steps.map(step => [step.id, step])));
	for (const step of before.checklist) {
		if (!is.has(step.id)) changes.push({ kind: 'removed', area: 'step', field: 'step', step: step.id, before: step });
	}
	// A step moved if it changed places among the steps that both versions have.
	const kept = (steps: Step[]) => steps.map(step => step.id).filter(id => was.has(id) && is.has(id));
	const [from, to] = [kept(before.checklist), kept(after.checklist)];
	const steady = new Set(longestCommon(from, to));
	for (const step of after.checklist) {
		const old = was.get(step.id);
		if (!old) changes.push({ kind: 'added', area: 'step', field: 'step', step: step.id, after: step });
		else {
			if (!steady.has(step.id)) changes.push({ kind: 'moved', area: 'step', field: 'order', step: step.id });
			changes.push(...fieldsThatDiffer(old, step).map(change => ({ ...change, area: 'step' as const, step: step.id })));
		}
	}
	for (const area of groups) changes.push(...fieldsThatDiffer(old[area] as Json ?? {}, now[area] as Json ?? {}).map(change => ({ ...change, area })));
	return changes;
}

/** The longest run of ids that keeps the same order in both lists. At most 50 steps each. */
function longestCommon(a: string[], b: string[]): string[] {
	const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) best[i][j] = a[i] === b[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
	}
	const common: string[] = [];
	for (let i = 0, j = 0; i < a.length && j < b.length;) {
		if (a[i] === b[j]) { common.push(a[i]); i++; j++; }
		else if (best[i + 1][j] >= best[i][j + 1]) i++;
		else j++;
	}
	return common;
}

export interface Merged {
	definition: Definition;
	/** Places that both sides changed differently. The preferred side won there. */
	conflicts: Change[];
}

/**
 * Applies the difference between `base` and `theirs` to `mine`. Where both changed the same field, `prefer` decides.
 * Undoing a change is the same operation from the changed version back to the version before it.
 */
export function merge(base: Definition, mine: Definition, theirs: Definition, prefer: 'mine' | 'theirs'): Merged {
	const conflicts: Change[] = [];
	type Where = Pick<Change, 'area' | 'step'>;

	function value(b: unknown, m: unknown, t: unknown, field: string, where: Where): unknown {
		if (equal(m, t) || equal(b, t)) return m;
		if (equal(b, m)) return t;
		conflicts.push({ kind: kindOf(m, t), field, before: m, after: t, ...where });
		return prefer === 'mine' ? m : t;
	}
	function fields<T extends object>(b: T | undefined, m: T, t: T, where: Where, skip: (key: string) => boolean = () => false): T {
		const [from, own, other] = [(b ?? {}) as Json, m as Json, t as Json];
		const result: Json = {};
		for (const key of keysOf(own, other, from)) {
			const next = skip(key) ? own[key] : value(from[key], own[key], other[key], key, where);
			if (next !== undefined) result[key] = next;
		}
		return result as T;
	}

	const definition = fields<Definition>(base, mine, theirs, { area: 'definition' }, key => settled.has(key));
	// Fields of two different trigger kinds make no sense together.
	definition.trigger = mine.trigger.kind === theirs.trigger.kind && base.trigger.kind === mine.trigger.kind
		? fields(base.trigger, mine.trigger, theirs.trigger, { area: 'trigger' })
		: value(base.trigger, mine.trigger, theirs.trigger, 'trigger', { area: 'trigger' }) as Definition['trigger'];
	definition.parameters = fields(base.parameters, mine.parameters, theirs.parameters, { area: 'parameters' });
	definition.policy = fields(base.policy, mine.policy, theirs.policy, { area: 'policy' });
	definition.notifications = fields(base.notifications, mine.notifications, theirs.notifications, { area: 'notifications' });
	definition.checklist = steps();
	return { definition, conflicts };

	function steps(): Step[] {
		const lists = [base.checklist, mine.checklist, theirs.checklist];
		// Without unique ids there is no telling which step is which.
		if (lists.some(list => new Set(list.map(step => step.id)).size !== list.length)) {
			return value(lists[0], lists[1], lists[2], 'checklist', { area: 'definition' }) as Step[];
		}
		const [b, m, t] = lists.map(list => new Map(list.map(step => [step.id, step])));
		const result = new Map<string, Step>();
		for (const id of new Set([...m.keys(), ...t.keys()])) {
			const [from, own, other] = [b.get(id), m.get(id), t.get(id)];
			const where: Where = { area: 'step', step: id };
			const next = own && other ? fields(from, own, other, where) : value(from, own, other, 'step', where) as Step | undefined;
			if (next) result.set(id, next);
		}
		return order(...lists.map(list => list.map(step => step.id)) as [string[], string[], string[]], [...result.keys()]).map(id => result.get(id)!);
	}

	function order(b: string[], m: string[], t: string[], ids: string[]): string[] {
		const known = (list: string[], other: string[]) => list.filter(id => other.includes(id));
		const mineMoved = !equal(known(b, m), known(m, b));
		const theirsMoved = !equal(known(b, t), known(t, b));
		const clash = mineMoved && theirsMoved && !equal(known(m, t), known(t, m));
		if (clash) conflicts.push({ kind: 'moved', area: 'definition', field: 'order' });
		const lead = clash ? prefer === 'theirs' : theirsMoved;
		const [first, second] = lead ? [t, m] : [m, t];
		const result = first.filter(id => ids.includes(id));
		// A step only one side has goes right after the step it follows there.
		second.forEach((id, i) => {
			if (!ids.includes(id) || result.includes(id)) return;
			const before = second.slice(0, i).findLast(other => result.includes(other));
			result.splice(before === undefined ? 0 : result.indexOf(before) + 1, 0, id);
		});
		return result;
	}
}
