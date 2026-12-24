import type { MailFilter, WorkflowTrigger } from './types.js';

export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export type Schedule = { every: 'hour' | 'day' | 'week' | 'month' | 'custom'; hour: number; minute: number; days: number[]; date: number };
export const standard: Schedule = { every: 'week', hour: 9, minute: 0, days: [1], date: 1 };

const whole = (text: string, max: number) => /^\d{1,2}$/.test(text) && Number(text) <= max ? Number(text) : undefined;
const dayNames = weekdays.map(day => day.slice(0, 3).toUpperCase());

/** Reads "1-5", "MON,FRI" and 7 for Sunday. */
function dayList(text: string): number[] | undefined {
	const days = new Set<number>();
	for (const part of text.toUpperCase().split(',')) {
		const [from, to = from] = part.split('-').map(day => dayNames.includes(day) ? dayNames.indexOf(day) : whole(day, 7) ?? NaN);
		if (!(from <= to) || part.split('-').length > 2) return;
		for (let day = from; day <= to; day++) days.add(day % 7);
	}
	return [...days].sort((a, b) => a - b);
}

/** The parts of a cron expression that the form can show. Everything else is "custom". */
export function readSchedule(expression = ''): Schedule {
	const custom: Schedule = { ...standard, every: 'custom' };
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) return custom;
	const [minutes, hours, dates, months, days] = fields;
	const [minute, hour] = [whole(minutes, 59), whole(hours, 23)];
	if (minute === undefined || months !== '*') return custom;
	if (hours === '*') return dates === '*' && days === '*' ? { ...standard, every: 'hour', minute } : custom;
	if (hour === undefined) return custom;
	const time = { ...standard, hour, minute };
	if (dates === '*' && days === '*') return { ...time, every: 'day' };
	if (dates === '*') {
		const list = dayList(days);
		return list ? { ...time, every: 'week', days: list } : custom;
	}
	const date = whole(dates, 31);
	return days === '*' && date ? { ...time, every: 'month', date } : custom;
}

export function writeSchedule({ every, hour, minute, days, date }: Schedule): string {
	if (every === 'hour') return `${minute} * * * *`;
	const list = [...days].sort((a, b) => a - b).join(',');
	return `${minute} ${hour} ${every === 'month' ? date : '*'} * ${every === 'week' ? list === '1,2,3,4,5' ? '1-5' : list || '1' : '*'}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
const and = (items: string[]) => new Intl.ListFormat('en-GB').format(items);

export function describeSchedule(expression = '', timezone = 'Europe/Rome'): string {
	const { every, hour, minute, days, date } = readSchedule(expression);
	if (every === 'custom') return `Custom schedule ${expression} (${timezone})`;
	const when = every === 'hour' ? `Every hour at minute ${pad(minute)}`
		: every === 'day' ? 'Every day'
		: every === 'month' ? `On day ${date} of every month`
		: days.join() === '1,2,3,4,5' ? 'Every weekday'
		: days.length === 7 ? 'Every day' : 'Every ' + and(days.map(day => weekdays[day]));
	return every === 'hour' ? when : `${when} at ${pad(hour)}:${pad(minute)} (${timezone})`;
}

export const mailOperators: Record<string, string> = {
	contains: 'contains', not_contains: 'does not contain', is: 'is', is_not: 'is not', starts_with: 'starts with', ends_with: 'ends with'
};
export function describeFilter(filter: MailFilter): string {
	if ('field' in filter) return `${filter.field} ${mailOperators[filter.op] ?? filter.op} “${filter.value}”`;
	const [items, word] = 'and' in filter ? [filter.and, ' and '] : [filter.or, ' or '];
	return items.map(item => 'field' in item ? describeFilter(item) : `(${describeFilter(item)})`).join(word);
}

export function describeTrigger(trigger: WorkflowTrigger): string {
	if (trigger.kind === 'cron') return describeSchedule(trigger.expression, trigger.timezone);
	if (trigger.kind !== 'mail') return 'When you start it';
	const from = trigger.account ? `When an email arrives in ${trigger.account}` : 'When an email arrives';
	return trigger.filter ? `${from} and ${describeFilter(trigger.filter)}` : from;
}
