import type { ReminderRecurrence } from '../../../../src/contracts/reminder.js';

export type Project = { id: string; slug: string; name: string };
export type PlannerSection = 'reminders' | 'notes' | 'goals' | 'memories';
export type RecordItem = {
	id: string;
	title: string;
	projectId?: string;
	updatedAt: string;
	status?: string;
	notes?: string;
	body?: string;
	description?: string;
	content?: string;
	dueAt?: string;
	date?: string;
	targetDate?: string;
	priority?: string;
	progressNotes?: string;
	recurrence?: ReminderRecurrence;
	categories?: string[];
	tags?: string[];
	category?: string;
	pinned?: boolean;
	sourceLabel?: string;
	sourceConversationId?: string;
};

export const memoryTypes = ['context', 'fact', 'preference', 'decision', 'person', 'project'];
export const goalStatuses = ['active', 'paused', 'completed', 'archived'];
export const captions = { notes: 'note', reminders: 'reminder', goals: 'goal', memories: 'memory' };

export function params(values: Record<string, string | undefined>) {
	const result = new URLSearchParams();
	for (const [k, v] of Object.entries(values)) if (v) result.set(k, v);
	return result.toString();
}

export class RequestState {
	busy = $state(false);
	error = $state('');
	notice = $state('');

	async run(task: () => Promise<void>) {
		if (this.busy) return;
		this.busy = true;
		this.error = this.notice = '';
		try {
			await task();
		} catch (error) {
			this.error = error instanceof Error ? error.message : 'Something went wrong. Please try again.';
		} finally {
			this.busy = false;
		}
	}
}

// Match the shared upload limits before allocating the Base64 payload.
export async function attachments(files?: FileList) {
	if (!files?.length) return undefined;
	const batch = Array.from(files);
	if (batch.length > 10 || batch.reduce((bytes, file) => bytes + file.size, 0) > 15 * 1024 * 1024) {
		throw new Error('Choose up to 10 files with a combined size of 15 MiB or less.');
	}
	return Promise.all(batch.map(async (file) => {
		const contentBase64 = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result).split(',')[1]);
			reader.onerror = () => reject(new Error('Could not read ' + file.name));
			reader.readAsDataURL(file);
		});
		return { filename: file.name, contentType: file.type || undefined, contentBase64 };
	}));
}

export function dateLabel(iso?: string | null) {
	if (!iso) return '';
	const day = /^\d{4}-\d{2}-\d{2}$/.test(iso);
	const value = new Date(day ? iso + 'T12:00' : iso);
	return Number.isFinite(value.getTime())
		? value.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: day ? undefined : 'short' })
		: iso;
}

export function asLocalInput(iso?: string) {
	if (!iso) return '';
	const d = new Date(iso);
	return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export const uri = encodeURIComponent;
export const caption = (text: string) => text.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
