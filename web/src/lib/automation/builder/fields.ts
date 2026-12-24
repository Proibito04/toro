import { isObject } from './definition.js';
import type { Field } from './types.js';

const reference = /^\{\{[^{}]+\}\}$/;
/** A value that is nothing but one reference, such as {{emails}}. */
export const isReference = (value: unknown): value is string => typeof value === 'string' && reference.test(value.trim());
export const refer = (expression: string) => '{{' + expression + '}}';
export const expressionOf = (value: string) => value.trim().slice(2, -2).trim();

/** The text the form shows for a stored value. */
export function showValue(value: unknown): string {
	if (value === undefined || value === null) return '';
	if (typeof value !== 'object') return String(value);
	const lines = Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item && !item.includes('\n'));
	return lines ? value.join('\n') : JSON.stringify(value, null, 2);
}

/** Reads the text back. Every field also accepts a reference to an earlier result. */
export function readValue(type: Field['type'], text: string): { value: unknown } | { error: string } {
	const trimmed = text.trim();
	if (!trimmed) return { value: undefined };
	if (type === 'string' || type === 'enum') return { value: text };
	if (reference.test(trimmed)) return { value: trimmed };
	if (type === 'number') {
		const number = Number(trimmed);
		return Number.isFinite(number) ? { value: number } : { error: 'Enter a number.' };
	}
	if (type === 'boolean') return { value: trimmed === 'true' };
	if (type === 'array' && !trimmed.startsWith('[')) {
		return { value: text.split('\n').map(line => line.trim()).filter(Boolean) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		// Free text may start with a bracket too.
		return type === 'any' ? { value: text } : { error: `Enter a JSON ${type === 'array' ? 'list' : 'object'}.` };
	}
	if (type === 'any') return { value: typeof parsed === 'object' && parsed ? parsed : text };
	return type === 'array' || isObject(parsed) ? { value: parsed } : { error: 'Enter a JSON object.' };
}

/** Numbers and true/false compare as values. Quotes keep them as text. */
export function readOperand(text: string): unknown {
	const trimmed = text.trim();
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
	if (trimmed === 'true' || trimmed === 'false') return trimmed === 'true';
	return /^"[^"]*"$/.test(trimmed) ? trimmed.slice(1, -1) : text;
}
export const showOperand = (value: unknown): string =>
	typeof value !== 'string' ? showValue(value) : typeof readOperand(value) === 'string' ? value : `"${value}"`;

/** Prose and structured values need more than one line. */
const long = new Set(['instruction', 'text', 'caption', 'content', 'question', 'description', 'notes']);
export const isLong = ({ name, type }: Field) => long.has(name) || type === 'array' || type === 'object' || type === 'any';
