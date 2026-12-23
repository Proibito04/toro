import { api } from '#lib/api.js';

export const tasksPath = '/api/browser-tasks';
export const automationsPath = '/api/automations';
export function owner<T>(op: string, args: Record<string, unknown> = {}) {
	return api<T>('/api/browser-owner', 'POST', { op, ...args });
}

export function asDate(value?: string | number | null) {
	return value ? new Intl.DateTimeFormat('en-GB', {
		day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
	}).format(typeof value === 'string' ? Date.parse(value) : value) : '—';
}

export const title = (s: string) => s.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
export const active = (status: string) => ['queued', 'running', 'waiting_for_login', 'waiting_for_approval', 'review'].includes(status);

// An owner must be able to read exactly what is being confirmed, even if a portal
// supplies invisible or bidirectional formatting characters in a field.
export const visible = (s: string) => s.replace(/[\p{Cf}\p{Cc}]/gu, c =>
	c === '\n' ? c : '⟦U+' + c.codePointAt(0)!.toString(16).padStart(4, '0').toUpperCase() + '⟧');

export class Request {
	busy = $state(false);
	error = $state('');
	message = $state('');
	loaded = $state(false);

	async run(task: () => Promise<void>) {
		if (this.busy) return;
		this.busy = true;
		this.message = this.error = '';
		try {
			await task();
			this.loaded = true;
		} catch (error) {
			this.error = error instanceof Error ? error.message : 'The request could not be completed.';
		} finally {
			this.busy = false;
		}
	}
}
