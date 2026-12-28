import { api, message } from './api.js';

export interface Overview {
	automations: boolean; checklists: boolean; supervision: boolean; tasks: boolean; learning: boolean;
	t3: boolean; privateOrigin: string | null; projects: number; tools: number; emailAccounts: number;
}
export interface Job {
	id: string; kind: string; title: string; status: string; phase: string; startedAt: number; updatedAt: number;
	summary?: string; error?: string; canCancel: boolean; meta?: {sessionId?: string; conversationId?: string};
	steps: { label:string; status:string; detail?:string; startedAt:number }[];
}
export interface Run {
	id: string; goal: string; automationId: string; browser: boolean; task: boolean; revision: number; status: string;
	state: string; mode: string; need?: {kind: string; label: string}; step?: {code: string; label: string};
	page?: { origin: string | null; label: string | null }; updatedAt: string; createdAt: string;
	control: {state: string; mine: boolean; label: string | null}; allowed: string[];
	health: {browser: string; worker: string}; result?: { label: string; outcome: string };
}
export interface Decision {
	id: string; version: string; actionType: string; status: string; createdAt: string; expiresAt?: string; groupId?: string;
	recipient?: string; projectSlug?: string; chatTitle?: string; previewText: string; text?: string; subject?: string;
	sender?: string; originalMessage?: string; canRestyle: boolean; dueAt?: string; channel?: string;
	/** Requested by an automation. The owner can only approve or reject exactly what is shown. */
	locked?: boolean;
	attachments?: {filename:string; sizeBytes?:number; sha256?:string; contentType?:string}[];
}
export interface Reminder {id:string; title:string; dueAt?:string}
export const supervision = '/attivita/api/runs';

export class Dashboard {
	info = $state<Overview>();
	runs = $state.raw<Run[]>([]);
	private allJobs = $state.raw<Job[]>([]);
	jobs = $derived.by(() => {
		const ids = new Set(this.runs.map(r => r.id));
		return this.allJobs.filter(j => !ids.has(j.id));
	});
	decisions = $state.raw<Decision[]>([]);
	reminders = $state.raw<Reminder[]>([]);
	error = $state('');
	liveError = $state('');
	/** The outcome of the last decision, shown after the page has moved on. */
	notice = $state('');
	busy = $state(false);
	tick = $state(0);
	active = $derived(this.runs.filter(r => !r.result));
	pending = $derived(this.active.filter(r => r.need));
	canView = $derived(!!this.info?.supervision && this.info.privateOrigin === window.location.origin);
	private again = false;
	private runRequest = 0;
	async refreshRuns() {
		if (!this.canView) return;
		const request = ++this.runRequest;
		try {
			const runs = await api<{active:Run[];history:Run[]}>(supervision);
			if (request !== this.runRequest) return;
			this.runs = [...runs.active, ...runs.history];
			this.liveError = '';
			this.tick++;
		} catch(e) { if (request === this.runRequest) this.liveError = message(e); }
	}
	async refresh() {
		if (this.busy) { this.again = true; return; }
		this.busy = true;
		try {
			const results = await Promise.allSettled([
				api<Overview>('/api/dashboard/overview').then(info => { this.info = info; return this.refreshRuns(); }),
				api<{active:Job[];recent:Job[]}>('/api/jobs').then(j => this.allJobs = [...j.active,...j.recent]),
				api<Decision[]>('/api/dashboard/decisions').then(rows => this.decisions = rows),
				api<Reminder[]>('/api/reminders?status=open&limit=100').then(rows => this.reminders = rows)
			]);
			const failed = results.find(result => result.status === 'rejected');
			this.error = failed ? message(failed.reason) : '';
		} finally {
			this.busy = false;
			if (this.again) { this.again = false; void this.refresh(); }
		}
	}
}
