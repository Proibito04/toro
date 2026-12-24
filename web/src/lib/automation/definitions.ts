export type Trigger = {
	kind: 'manual' | 'cron' | 'mail';
	expression?: string;
	timezone?: string;
	misfire?: string;
	account?: string;
	filter?: Record<string, unknown>;
};

export interface Automation {
	id: string;
	name: string;
	handler: 'heartbeat' | 'browser_task' | (string & {});
	version: number;
	mode: 'preview' | 'live';
	trigger: Trigger;
	parameters: Record<string, unknown>;
	revision: number;
	enabled: boolean;
	retired: boolean;
	nextAt: string | null;
}

export type Run = {
	id: string; revision: number; preview: boolean; status: string;
	step: string; result: string | null; createdAt: string; attempts: number;
};
export type Attempt = { number: number; startedAt: string; finishedAt: string | null; outcome: string | null; result: string | null };
export type Inspection = {
	automation: Automation;
	review: { revision: number; mode: string; next: string[] };
	warning?: string;
};

export const handlerNames: Record<string, string> = { heartbeat: 'Heartbeat', browser_task: 'Browser tasks', workflow: 'Checklist' };
export const triggerNames = { manual: 'On demand', cron: 'Schedule', mail: 'Incoming email' };
export const statusOf = (item: Automation) => item.retired ? 'Retired' : item.enabled ? 'Enabled' : 'Paused';
