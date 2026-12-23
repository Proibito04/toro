import { owner } from './shared.svelte';

export type Limits = { models: number; tools: number; activeMs: number; tokens: number };
export interface Usage {
	mode: string;
	limits: Limits;
	extensions: Limits[];
	models: number;
	tools: number;
	tokens: number | null;
	activeMs: number;
	stop: string | null;
}
export interface ProcedureRun {
	id: string;
	status: string;
	step?: string;
	result?: string | null;
	usage?: Usage | null;
	demo?: { phase: string } | null;
}
export interface Account {
	name: string;
	automationId: string;
	revision: number;
	provider: string;
	maskedAccount: string;
	verifiedAt: number | null;
	suspended: boolean;
	runs: ProcedureRun[];
}
export interface Workflow {
	id: string;
	provider: string;
	maskedAccount: string;
	lastSuccessAt: string | null;
	active: { id: string; number: number } | null;
	pending: string | null;
	candidates: number;
	paused: boolean;
	autoPromote: boolean;
	recovery: boolean;
}
export interface Change {
	step: string;
	kind: string;
	from: string | null;
	to: string | null;
}
export interface Version {
	id: string;
	workflowId: string;
	number: number;
	parentId: string | null;
	source: string;
	validation: { passed: boolean; compatible: boolean | null; checks: { name: string; passed: boolean }[] };
	createdAt: string;
	status: string;
	questions: string[];
	changes: Change[];
}
export interface Metrics {
	runs: number;
	succeeded: number;
	lastSuccessAt: string | null;
	locators: { step: string; target: string; succeeded: number; missed: number }[];
	suggestions: { step: string; first: string }[];
	recent: { runId: string; path: string; version: number | null; outcome: string | null; failure: string | null;
		durationMs: number; modelCalls: number | null; tokens: number | null; interventions: number;
		lastStep: string | null; alternative: string | null; nextAction: string }[];
}
export interface Preview {
	steps: { step: string; action: string; target: string | null; alternative: number | null }[];
	stopped: string | null;
}
export interface Library {
	accounts: Account[];
	workflows: Workflow[];
	taskStops: ProcedureRun[];
	proposals: { id: string }[];
}
export async function command<T>(action: string, input: Record<string, unknown>) {
	return (await owner<{ result: T }>('workflow', { action, input })).result;
}
