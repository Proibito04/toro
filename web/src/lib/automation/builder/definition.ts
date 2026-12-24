import type { Action, Condition, Definition, Issue, Json, SimpleCondition, Step } from './types.js';

export const triggerKinds = ['manual', 'cron', 'mail'];
export const maxSteps = 50;

export const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const isStep = (value: unknown): value is Step =>
	isObject(value) && typeof value.id === 'string' && !!value.id && typeof value.action === 'string' && !!value.action;

/** A new draft. Approving always publishes the live version, so the mode never asks for a decision. */
export const blank = (): Definition => ({
	name: '', handler: 'workflow', version: 1, mode: 'live',
	trigger: { kind: 'manual' }, parameters: {}, checklist: [],
	policy: { onError: 'ask_owner', onAmbiguity: 'ask_owner', maxRetries: 3, preventDuplicates: true, requireApproval: ['send_to_others'] },
	notifications: { onStart: false, onSuccess: false, onFailure: true, onIntervention: true }
});

/** Why this value cannot be shown in the editor. Missing details are fine: validation reports them. */
export function shapeProblem(value: unknown): string | undefined {
	if (!isObject(value)) return 'Enter a JSON object with a "trigger" and a "checklist".';
	if (value.handler !== undefined && value.handler !== 'workflow') return '"handler" must be "workflow".';
	for (const key of ['name', 'description']) {
		if (value[key] !== undefined && typeof value[key] !== 'string') return `"${key}" must be text.`;
	}
	const { trigger, checklist, policy } = value;
	if (!isObject(trigger) || !triggerKinds.includes(String(trigger.kind))) {
		return '"trigger" needs a "kind" of "manual", "cron" or "mail".';
	}
	if (!Array.isArray(checklist)) return '"checklist" must be a list of steps.';
	const broken = checklist.findIndex(step => !isStep(step));
	if (broken >= 0) return `Step ${broken + 1} needs an "id" and an "action".`;
	for (const key of ['parameters', 'policy', 'notifications']) {
		if (value[key] !== undefined && !isObject(value[key])) return `"${key}" must be an object.`;
	}
	if (isObject(policy) && policy.requireApproval !== undefined &&
		!(Array.isArray(policy.requireApproval) && policy.requireApproval.every(rule => typeof rule === 'string'))) {
		return '"policy.requireApproval" must be a list of rules.';
	}
}

/** Fills in what a stored draft leaves out. Keeps every key it does not know, so validation can report it. */
export function complete(value: Json): Definition {
	const base = blank();
	const { trigger, parameters, checklist, policy, notifications } = value;
	return {
		...value,
		name: typeof value.name === 'string' ? value.name : '',
		handler: 'workflow', version: 1, mode: value.mode === 'preview' ? 'preview' : 'live',
		trigger: isObject(trigger) && triggerKinds.includes(String(trigger.kind)) ? trigger as unknown as Definition['trigger'] : base.trigger,
		parameters: isObject(parameters) ? parameters : {},
		checklist: Array.isArray(checklist) ? checklist.filter(isStep) : [],
		policy: { ...base.policy, ...(isObject(policy) && policy) },
		notifications: { ...base.notifications, ...(isObject(notifications) && notifications) }
	};
}

// ---- Steps ----

/** Steps can be referenced by id or by output, so both share one set of names. */
const names = (steps: Step[]) => steps.flatMap(step => step.output ? [step.id, step.output] : [step.id]);
const reserved = ['parameters', 'trigger', 'previous', 'steps', 'run'];
export const validName = (name: string) => /^[a-z][a-z0-9_-]{0,63}$/i.test(name);

export function uniqueName(wanted: string, taken: string[]): string {
	const base = wanted.replace(/[^a-z0-9_-]+/gi, '_').replace(/^[^a-z]+/i, '').slice(0, 56) || 'step';
	const used = new Set([...taken, ...reserved]);
	let name = base;
	for (let i = 2; used.has(name); i++) name = base.replace(/_\d+$/, '') + '_' + i;
	return name;
}

export const newStep = (action: Action, steps: Step[]): Step =>
	({ id: uniqueName(action.id.replaceAll('.', '_'), names(steps)), action: action.id });

export function insertStep(definition: Definition, step: Step, at = definition.checklist.length): Definition {
	return { ...definition, checklist: definition.checklist.toSpliced(at, 0, step) };
}

export function duplicateStep(definition: Definition, index: number): Definition {
	const taken = names(definition.checklist);
	const copy = structuredClone(definition.checklist[index]);
	copy.id = uniqueName(copy.id, taken);
	if (copy.output) copy.output = uniqueName(copy.output, [...taken, copy.id]);
	if (copy.title) copy.title = copy.title.slice(0, 152) + ' (copy)';
	return insertStep(definition, copy, index + 1);
}

export function moveStep(definition: Definition, from: number, to: number): Definition {
	const steps = [...definition.checklist];
	const [step] = steps.splice(from, 1);
	steps.splice(to, 0, step);
	return { ...definition, checklist: steps };
}

export const removeStep = (definition: Definition, index: number): Definition =>
	({ ...definition, checklist: definition.checklist.toSpliced(index, 1) });

export const replaceStep = (definition: Definition, index: number, step: Step): Definition =>
	({ ...definition, checklist: definition.checklist.with(index, step) });

/** A step id is unique in a valid draft. An imported one may still repeat it. */
export const stepKey = (steps: Step[], index: number) =>
	steps.findIndex(step => step.id === steps[index].id) === index ? steps[index].id : steps[index].id + '#' + index;

const shorten = (text: string, max: number) => text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
export function stepTitle(step: Pick<Step, 'title' | 'instruction' | 'action'>, action?: Action): string {
	return step.title?.trim() || shorten(step.instruction?.trim().split('\n')[0] ?? '', 90) || action?.label || step.action;
}
export const stepNumber = (index: number) => String(index + 1).padStart(2, '0');

/** Changes a value or removes it. The API treats a missing key as "use the default". */
export function withKey<T extends object>(object: T, key: string, value: unknown): T {
	const { [key]: _old, ...rest } = object as Json;
	return (value === undefined || value === '' ? rest : { ...object, [key]: value }) as T;
}

/** Inputs usually sit on the step. An import may instead group them in "inputs" or "input". */
function holder(step: Step, name: string, action?: Action): 'input' | 'inputs' | undefined {
	if (name === 'input' || name === 'title' || name === 'instruction') return;
	if (isObject(step.input) && name in step.input && !action?.inputFields.some(field => field.name === 'input')) return 'input';
	if (step[name] === undefined && step.inputs && name in step.inputs) return 'inputs';
}
export function readInput(step: Step, name: string, action?: Action): unknown {
	const group = holder(step, name, action);
	return group ? (step[group] as Json)[name] : step[name] ?? step.inputs?.[name];
}
export function writeInput(step: Step, name: string, value: unknown, action?: Action): Step {
	const group = holder(step, name, action);
	return group ? { ...step, [group]: withKey(step[group] as Json, name, value) } : withKey(step, name, value);
}

/** Drops inputs the new action does not know. The server rejects unknown ones. */
export function changeAction(step: Step, action: Action): Step {
	const { id, title, instruction, output, when, requireApproval, onError, maxRetries } = step;
	const next: Step = { id, action: action.id };
	for (const [key, value] of Object.entries({ title, instruction, output, when, requireApproval, onError, maxRetries })) {
		if (value !== undefined) next[key] = value;
	}
	for (const { name } of action.inputFields) {
		const value = readInput(step, name);
		if (value !== undefined) next[name] = value;
	}
	return next;
}

// ---- References such as {{emails}} or {{contact.jid}} ----

const template = /\{\{\s*([^}]+?)\s*\}\}/g;
const words = new Set(['and', 'or', 'not', 'true', 'false', 'null', 'equals', 'not_equals', 'contains', 'not_contains', 'starts_with',
	'ends_with', 'gt', 'gte', 'lt', 'lte', 'exists', 'not_exists', 'empty', 'not_empty', 'truthy', 'falsy', 'changed']);
const quoted = /('[^']*'|"[^"]*")/;
const path = /[a-z_][\w-]*(?:\.\w+|\[\d+\])*/gi;

export const resultName = (step: Step) => step.output || step.id;

export function expressions(value: unknown): string[] {
	if (typeof value === 'string') return [...value.matchAll(template)].map(match => match[1]);
	if (Array.isArray(value)) return value.flatMap(expressions);
	return isObject(value) ? Object.values(value).flatMap(expressions) : [];
}
function conditionExpressions(when: Condition | undefined): string[] {
	if (when === undefined) return [];
	if (typeof when === 'string') {
		if (when.includes('{{')) return expressions(when);
		return when.split(quoted).filter((_, i) => i % 2 === 0).flatMap(part => part.match(path) ?? []).filter(word => !words.has(word.toLowerCase()));
	}
	if ('and' in when) return when.and.flatMap(conditionExpressions);
	if ('or' in when) return when.or.flatMap(conditionExpressions);
	if ('not' in when) return conditionExpressions(when.not);
	return [...(when.field.includes('{{') ? expressions(when.field) : [when.field]), ...expressions(when.value)];
}

/** The step id or output an expression reads, if it reads one. */
export function sourceOf(expression: string): string | undefined {
	const [, root, child] = /^\s*([a-z_][\w-]*)(?:\.([\w-]+))?/i.exec(expression) ?? [];
	return root === 'steps' ? child : reserved.includes(root) ? undefined : root;
}
export function sourcesOf(step: Step): string[] {
	const { id: _id, output: _output, when, ...inputs } = step;
	return [...new Set([...expressions(inputs), ...conditionExpressions(when)].flatMap(item => sourceOf(item) ?? []))];
}

/** Every step that reads the result of the step at `index`. */
export function dependents(steps: Step[], index: number): number[] {
	const { id, output } = steps[index];
	return steps.flatMap((step, i) => i !== index && sourcesOf(step).some(name => name === id || name === output) ? [i] : []);
}

/** Renames a result and every reference to it, so the change cannot break a later step. */
export function renameResult(definition: Definition, index: number, name: string): Definition {
	const step = definition.checklist[index];
	const [from, to] = [resultName(step), name || step.id];
	const swap = (expression: string) => sourceOf(expression) === from && !expression.trimStart().startsWith('steps.')
		? to + expression.trimStart().slice(from.length) : expression;
	const text = (value: string) => value.replace(template, (all, body: string) => swap(body) === body ? all : '{{' + swap(body) + '}}');
	const deep = (value: unknown): unknown => typeof value === 'string' ? text(value)
		: Array.isArray(value) ? value.map(deep)
		: isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item)])) : value;
	const condition = (when: Condition): Condition => {
		if (typeof when === 'string') {
			return when.includes('{{') ? text(when) : when.split(quoted).map((part, i) => i % 2 ? part : part.replace(path, swap)).join('');
		}
		if ('and' in when) return { and: when.and.map(condition) };
		if ('or' in when) return { or: when.or.map(condition) };
		if ('not' in when) return { not: condition(when.not) };
		return { ...when, field: when.field.includes('{{') ? text(when.field) : swap(when.field), ...('value' in when && { value: deep(when.value) }) };
	};
	return {
		...definition,
		checklist: definition.checklist.map((item, i) => {
			if (i === index) return withKey(item, 'output', name);
			const { id, output, when, ...inputs } = item;
			return {
				...deep(inputs) as Step, id, ...(output !== undefined && { output }), ...(when !== undefined && { when: condition(when) })
			};
		})
	};
}

/** Names inside descriptions such as "Resolved contact ({ jid, name, source })". */
export function resultFields(action?: Action): string[] {
	const [, list] = /\(\{(.+)\}\)/.exec(action?.outputDescription ?? '') ?? [];
	return (list ?? '').replace(/<[^>]*>/g, '').split(',').flatMap(part => /^\s*([a-z_]\w*)/i.exec(part)?.[1] ?? []);
}

export type Source = { expression: string; label: string; group: string };
/** Everything the step at `index` can read: earlier results, the triggering email and the parameters. */
export function available(definition: Definition, index: number, actionOf: (id: string) => Action | undefined): Source[] {
	const { checklist, trigger, parameters } = definition;
	return [
		...checklist.slice(0, index).flatMap((step, i) => {
			const action = actionOf(step.action);
			const label = `${stepNumber(i)} ${stepTitle(step, action)}`;
			const name = resultName(step);
			return [{ expression: name, label, group: 'Earlier results' },
				...resultFields(action).map(field => ({ expression: name + '.' + field, label: `${label} · ${field}`, group: 'Earlier results' }))];
		}),
		...(trigger.kind === 'mail' ? ['from', 'to', 'subject', 'body', 'sentAt'] : []).map(field =>
			({ expression: 'trigger.' + field, label: 'Incoming email · ' + field, group: 'Trigger' })),
		...Object.keys(parameters).map(key => ({ expression: 'parameters.' + key, label: key, group: 'Parameters' }))
	];
}

// ---- Conditions ----

export const operators: Record<string, string> = {
	not_empty: 'has content', empty: 'is empty', truthy: 'is true', falsy: 'is false', equals: 'is', not_equals: 'is not',
	contains: 'contains', not_contains: 'does not contain', starts_with: 'starts with', ends_with: 'ends with',
	gt: 'is more than', gte: 'is at least', lt: 'is less than', lte: 'is at most',
	exists: 'exists', not_exists: 'does not exist', changed: 'changed since the last run'
};
export const unary = new Set(['not_empty', 'empty', 'truthy', 'falsy', 'exists', 'not_exists', 'changed']);
const symbols: Record<string, string> = {
	'==': 'equals', '===': 'equals', '!=': 'not_equals', '!==': 'not_equals', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte'
};

/** One comparison the form can show. Anything longer stays an expression. */
export function simpleCondition(when: Condition | undefined): SimpleCondition | undefined {
	if (when === undefined) return;
	if (typeof when !== 'string') return 'field' in when ? { ...when, field: when.field.replace(/^\{\{\s*|\s*\}\}$/g, '') } : undefined;
	const match = /^\s*(?:\{\{\s*([^}]+?)\s*\}\}|([a-z_][\w.[\]]*))(?:\s*(===|!==|==|!=|>=|<=|>|<)\s*|\s+([a-z_]+)\s*|\s*$)(.*)$/i.exec(when);
	if (!match) return;
	const field = match[1] ?? match[2];
	const op = match[3] ? symbols[match[3]] : match[4]?.toLowerCase() ?? 'truthy';
	const rest = match[5].trim();
	if (!operators[op] || unary.has(op) !== !rest) return;
	if (!rest) return { field, op };
	const string = /^(?:'([^'\\]*)'|"([^"\\]*)")$/.exec(rest);
	if (string) return { field, op, value: string[1] ?? string[2] };
	if (/^-?\d+(\.\d+)?$/.test(rest)) return { field, op, value: Number(rest) };
	if (/^(true|false)$/i.test(rest)) return { field, op, value: rest.toLowerCase() === 'true' };
	if (/^\{\{[^}]+\}\}$/.test(rest)) return { field, op, value: rest };
}
export function describeCondition(when: Condition): string {
	const simple = simpleCondition(when);
	if (simple) return [simple.field, operators[simple.op] ?? simple.op, unary.has(simple.op) ? '' : JSON.stringify(simple.value ?? '')].join(' ').trim();
	if (typeof when === 'string') return when;
	if ('and' in when) return when.and.map(describeCondition).join(' and ');
	if ('or' in when) return when.or.map(describeCondition).join(' or ');
	return 'not (' + ('not' in when ? describeCondition(when.not) : '') + ')';
}

// ---- Validation messages ----

export type Place = { area: 'step' | 'trigger' | 'name' | 'policy' | 'notifications' | 'general'; step?: number; field?: string };

/** Validation answers for an earlier moment. Match by id, because steps may have moved since. */
export function placeOf(issue: Issue, steps: Step[]): Place {
	const [, position, inner] = /^checklist[.[](\d+)\]?(?:\.(.+))?$/.exec(issue.path ?? '') ?? [];
	const index = issue.stepIndex ?? (position === undefined ? undefined : Number(position));
	if (index !== undefined || issue.stepId) {
		const step = index !== undefined && (!issue.stepId || steps[index]?.id === issue.stepId) ? index
			: steps.findIndex(item => item.id === issue.stepId);
		const own = issue.stepId && issue.path?.startsWith(issue.stepId + '.') ? issue.path.slice(issue.stepId.length + 1) : undefined;
		if (steps[step]) return { area: 'step', step, field: (inner ?? own)?.split(/[.[]/)[0] };
	}
	const [area, field] = (issue.path ?? '').split('.');
	if (area === 'name' || area === 'description') return { area: 'name', field: area };
	if (area === 'trigger' || area === 'policy' || area === 'notifications') return { area, field };
	return { area: issue.code === 'invalid_schedule' || issue.code === 'mail_not_listening' ? 'trigger' : 'general' };
}

/** Server messages name steps by id and repeat the field. The editor shows numbers and titles instead. */
export function explain(issue: Issue, steps: Step[] = [], actionOf: (id: string) => Action | undefined = () => undefined): { text: string; hint?: string } {
	const { code, path = '', message, fixHint: hint } = issue;
	const { step: at, field = '' } = placeOf(issue, steps);
	const step = at === undefined ? undefined : steps[at];
	const name = path.startsWith('trigger.filter') ? 'The text to match' : label(field || path.split('.').at(-1)!, step?.action);
	const index = related(issue, steps);
	const other = index === undefined ? 'another step' : `step ${stepNumber(index)} “${stepTitle(steps[index], actionOf(steps[index].action))}”`;
	const used = /\{\{[^}]+\}\}/.exec(message)?.[0] ?? 'A value';
	switch (code) {
		case 'missing_required_field': return { text: field === 'input' ? 'Choose what this step works on.' : name + ' is required.' };
		case 'forward_reference': return { text: `This step uses the result of ${other}, which runs later.`, hint: 'Move that step above this one, or choose an earlier result.' };
		case 'self_reference': return { text: 'This step uses its own result.', hint: 'Choose the result of an earlier step.' };
		case 'undefined_reference': return { text: `${used} does not match any earlier result.`, hint: 'Choose an earlier result, or restore the step that produced it.' };
		case 'undefined_parameter': return { text: `${used} does not match any parameter.`, hint: 'Add the parameter in Advanced JSON, or choose another value.' };
		case 'duplicate_output': return { text: `This step uses the same result name as ${other}.`, hint: 'Give one of them a different result name.' };
		case 'duplicate_step_id': return { text: `This step has the same ID as ${other}.`, hint: 'Change one of the IDs in Advanced JSON.' };
		case 'missing_capability': {
			const reason = /unavailable \((.+)\)\.$/.exec(message)?.[1];
			return reason ? { text: reason.replace(/\.?$/, '.'), hint: 'Connect it before you enable this automation.' } : { text: message };
		}
		case 'invalid_step_input': {
			const text = inWords(message.replace(/^Step "[^"]*" \([^)]*\) invalid input(?: at "[^"]*")?: /, ''), name);
			// A reference is empty when the step it reads is not complete yet.
			const source = step && expressions(readInput(step, field)).map(sourceOf).find(Boolean);
			const from = source ? steps.findIndex(item => item.id === source || item.output === source) : -1;
			return from < 0 || from === at ? { text } : { text, hint: `Its value comes from step ${stepNumber(from)} “${stepTitle(steps[from], actionOf(steps[from].action))}”. Check that step too.` };
		}
		case 'unknown_action': return { text: `This server does not support the action “${step?.action ?? ''}”.`, hint: 'Choose another action.' };
		case 'forbidden_execution_key': return { text: 'An automation cannot contain commands or scripts.', hint: 'Remove that input. Toro only runs the actions in its list.' };
		case 'path_traversal': return { text: `${name} must stay inside Toro’s private files.`, hint: 'Use a plain folder and file name, without “..”.' };
		case 'browser_scope': return { text: 'Open one approved site before the other website steps.', hint: 'That step needs a fixed site and account, and no condition. One run can download one document.' };
		case 'schema_invalid':
			if (path === 'name') return { text: 'Give this automation a name of up to 120 characters, without links.' };
			if (path === 'checklist') return { text: 'Add at least one step.' };
			if (path === 'trigger.account') return { text: 'Choose the mailbox to watch.' };
			return { text: inWords(message.startsWith(path + ': ') ? message.slice(path.length + 2) : message, name), hint };
	}
	return { text: message, hint };
}

const typeNames: Record<string, string> = { string: 'text', number: 'a number', array: 'a list', object: 'an object', boolean: 'yes or no' };
/** The schema library describes limits in its own terms. Messages written for people pass through. */
function inWords(message: string, name: string): string {
	const [limit] = /-?\d+/.exec(message) ?? [];
	if (message === 'Required') return `${name} is required.`;
	if (/^(String|Array) must contain at least 1 /.test(message)) return `${name} cannot be empty.`;
	if (/^String must contain at most /.test(message)) return `${name} can have up to ${limit} characters.`;
	if (/^Number must be greater than or equal to /.test(message)) return `${name} must be at least ${limit}.`;
	if (/^Number must be less than or equal to /.test(message)) return `${name} must be at most ${limit}.`;
	const [, type] = /^Expected (\w+), received /.exec(message) ?? [];
	if (typeNames[type]) return `${name} must be ${typeNames[type]}.`;
	const [, options, value] = /^Invalid enum value\. Expected (.+), received '(.*)'$/.exec(message) ?? [];
	return options ? `${name} cannot be “${value}”. Use ${options.replaceAll("'", '').replaceAll(' | ', ' or ')}.` : message;
}

/** The other step a problem involves, so the editor can mark both. */
export function related({ relatedStepId: id, relatedStepIndex: index }: Issue, steps: Step[]): number | undefined {
	if (id === undefined) return;
	const found = index !== undefined && steps[index]?.id === id ? index : steps.findIndex(step => step.id === id);
	return found < 0 ? undefined : found;
}

/** Clearer names for inputs whose key says little to someone who never reads the JSON. */
const fieldNames: Record<string, string> = {
	input: 'What to work on', siteId: 'Site', route: 'Page', expectedRoute: 'Page after the click', query: 'Search text',
	jid: 'WhatsApp ID', chatId: 'Telegram chat ID', fileRef: 'File', dedupKey: 'Duplicate key', since: 'From date', dueAt: 'Due date',
	saveToFolder: 'Save in folder', filenamePattern: 'File name contains', contentBase64: 'Content in Base64',
	timeoutMs: 'Time limit in milliseconds', durationMs: 'Duration in milliseconds', onFalse: 'If the condition is not met',
	'whatsapp.resolve_contact.query': 'Contact', 'browser.navigate.query': 'Page parameters', 'browser.click.target': 'Link name', 'browser.fill.label': 'Filter name'
};
export function label(name: string, action?: string): string {
	const known = fieldNames[action + '.' + name] ?? fieldNames[name];
	if (known) return known;
	const text = name.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
	return text.replace(/^./, c => c.toUpperCase()).replace(/\b(id|jid|ai)\b/gi, word => word.toUpperCase());
}
