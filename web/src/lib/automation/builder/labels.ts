import { describeCondition, label, stepTitle } from './definition.js';
import { showValue } from './fields.js';
import type { Change } from './merge.js';
import { describeTrigger } from './schedule.js';
import type { Action, Condition, Policy, Step, WorkflowTrigger } from './types.js';

export const categoryNames: Record<string, string> = {
	ai: 'AI', email: 'Email', browser: 'Approved websites', files: 'Private files', whatsapp: 'WhatsApp',
	telegram: 'Telegram', calendar: 'Calendar', reminders: 'Reminders', control: 'Flow'
};
export const integrationNames: Record<string, string> = { ...categoryNames, browser: 'Browser', files: 'File storage', contacts: 'Contacts' };
export const dataNames: Record<string, string> = {
	email: 'Email', browser: 'Website pages', files: 'Private files', calendar: 'Calendar events', reminders: 'Reminders', contacts: 'Contacts'
};

/** Rules in the order the form lists them. Anything else is an action or a group of actions. */
export const ruleNames: Record<string, string> = {
	send_to_others: 'Messages to anyone but me',
	external_write: 'Changes outside Toro, such as calendar events',
	browser_submit: 'Submissions on websites',
	all: 'Every step that changes something'
};
export const errorNames: Record<string, string> = { ask_owner: 'Ask me what to do', fail: 'Stop the run', continue: 'Skip the step and continue' };
export const ambiguityNames: Record<string, string> = { ask_owner: 'Ask me to choose', fail: 'Stop the run' };
export const noticeNames: Record<string, string> = {
	onStart: 'When a run starts', onSuccess: 'When a run succeeds', onFailure: 'When a run fails', onIntervention: 'When Toro needs me'
};

export function describeRule(rule: string, actionOf: (id: string) => Action | undefined): string {
	if (rule === '*') return ruleNames.all;
	if (rule.endsWith('.*')) return `Every ${categoryNames[rule.slice(0, -2)] ?? rule.slice(0, -2)} step`;
	return ruleNames[rule] ?? actionOf(rule)?.label ?? rule;
}

/** The channel a step sends on. One general action covers both. */
export const channelOf = (step: Step, action?: Action) => step.action === 'message.send' ? step.channel : action?.category;
/** Only Telegram knows the owner by these names. WhatsApp looks up every name in the contacts. */
export const isOwner = (channel: unknown, recipient: unknown) =>
	channel === 'telegram' && typeof recipient === 'string' && ['owner', 'me', 'self'].includes(recipient.trim().toLowerCase());

/** The few details that tell one step from another in a closed list. */
export function describeStep(step: Step, action?: Action): string[] {
	const text = (value: unknown) => typeof value === 'string' && value && !value.includes('{{') ? value : undefined;
	const { days } = step;
	const named = !!step.title?.trim() || !!step.instruction?.trim();
	return [
		named ? action?.label ?? step.action : undefined,
		text(step.siteId), text(step.route) ?? text(step.expectedRoute), text(step.account),
		typeof days === 'number' ? days === 1 ? '1 day' : days + ' days' : undefined,
		isOwner(channelOf(step, action), step.recipient) ? 'to me' : text(step.recipient), text(step.query),
		text(step.saveToFolder) ?? text(step.targetFolder) ?? text(step.folder)
	].flatMap(item => item ? [item] : []);
}

const onOff = (value: unknown) => value === undefined ? undefined : typeof value === 'boolean' ? value ? 'On' : 'Off' : showValue(value);
const names = (table: Record<string, string>) => (value: unknown) => value === undefined ? undefined : table[String(value)] ?? showValue(value);

export interface Described { what: string; before?: string; after?: string }
/** Says what changed in the words the editor uses. */
export function describeChange(change: Change, stepOf: (id: string) => Step | undefined, actionOf: (id: string) => Action | undefined): Described {
	const { kind, area, field, before, after, step: id } = change;
	const both = (what: string, show: (value: unknown) => string | undefined): Described => ({ what, before: show(before), after: show(after) });
	const plain = (value: unknown) => value === undefined ? undefined : showValue(value);
	if (area === 'trigger') return both('When to run', value => value ? describeTrigger(value as WorkflowTrigger) : undefined);
	if (area === 'parameters') return both(`Parameter “${field}”`, plain);
	if (area === 'notifications') return both('Notify me: ' + (noticeNames[field] ?? label(field)).toLowerCase(), onOff);
	if (area === 'policy') {
		if (field === 'requireApproval') {
			return both('Approval rules', rules => Array.isArray(rules) ? (rules as Policy['requireApproval']).map(rule => describeRule(rule, actionOf)).join(', ') || 'None' : undefined);
		}
		if (field === 'onError') return both('If a step fails', names(errorNames));
		if (field === 'onAmbiguity') return both('If a choice is unclear', names(ambiguityNames));
		return both(field === 'preventDuplicates' ? 'Prevent duplicate actions' : field === 'maxRetries' ? 'Automatic retries' : label(field), onOff);
	}
	if (area !== 'step') {
		if (field === 'order' || field === 'checklist') return { what: field === 'order' ? 'The order of the steps' : 'The checklist' };
		return both(label(field), plain);
	}
	const step = (kind === 'removed' && field === 'step' ? before : field === 'step' ? after : undefined) as Step | undefined ?? stepOf(id!);
	const name = step ? `“${stepTitle(step, actionOf(step.action))}”` : `“${id}”`;
	if (field === 'step') return { what: kind === 'added' ? `New step ${name}` : kind === 'removed' ? `Removed step ${name}` : `Step ${name}` };
	if (field === 'order') return { what: `Moved step ${name}` };
	if (field === 'when') return both(`${name} · Condition`, value => value === undefined ? 'Always runs' : 'Only if ' + describeCondition(value as Condition));
	if (field === 'action') return both(`${name} · Action`, value => actionOf(String(value))?.label ?? plain(value));
	if (field === 'requireApproval') return both(`${name} · Approval`, value => value === true ? 'Always ask me first' : 'Follow the approval rules');
	const titles: Record<string, string> = { title: 'Name', output: 'Result name', onError: 'If this step fails', maxRetries: 'Retries' };
	return both(`${name} · ${titles[field] ?? label(field, step?.action)}`, field === 'onError' ? names(errorNames) : plain);
}
