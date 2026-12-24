/** The JSON exchanged with the workflow API. The server owns the rules, so a draft may be incomplete. */
export type Json = Record<string, unknown>;

export type MailCondition = { field: string; op: string; value: string };
export type MailFilter = MailCondition | { and: MailFilter[] } | { or: MailFilter[] };
export type WorkflowTrigger = {
	kind: 'manual' | 'cron' | 'mail';
	expression?: string;
	timezone?: string;
	misfire?: 'once' | 'skip';
	account?: string;
	filter?: MailFilter;
};

export type SimpleCondition = { field: string; op: string; value?: unknown };
export type Condition = string | SimpleCondition | { and: Condition[] } | { or: Condition[] } | { not: Condition };

export interface Step {
	id: string;
	action: string;
	title?: string;
	instruction?: string;
	output?: string;
	when?: Condition;
	requireApproval?: boolean;
	onError?: string;
	maxRetries?: number;
	inputs?: Json;
	/** Action inputs sit next to the fields above. */
	[key: string]: unknown;
}

export interface Policy {
	onError: string;
	onAmbiguity: string;
	maxRetries: number;
	preventDuplicates: boolean;
	requireApproval: string[];
}
export interface Notifications { onStart: boolean; onSuccess: boolean; onFailure: boolean; onIntervention: boolean }

export interface Definition {
	name: string;
	description?: string;
	handler: 'workflow';
	version: 1;
	mode: 'preview' | 'live';
	trigger: WorkflowTrigger;
	parameters: Json;
	checklist: Step[];
	policy: Policy;
	notifications: Notifications;
}

export type Turn = { role: 'user' | 'assistant'; text: string };
export interface Draft {
	id: string;
	revision: number;
	automationId: string | null;
	baseRevision: number | null;
	definition: Json;
	conversation: Turn[];
	updatedAt: string;
}
export type Version = { revision: number; definition: Definition };

export interface Issue {
	code: string;
	severity: 'error' | 'warning';
	message: string;
	path?: string;
	stepId?: string;
	stepIndex?: number;
	relatedStepId?: string;
	relatedStepIndex?: number;
	fixHint?: string;
}
export interface Validation {
	valid: boolean;
	definition?: Definition;
	/** Includes the reference and security problems. */
	issues: Issue[];
	missingCapabilities: string[];
}

export interface Field {
	name: string;
	type: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'any' | 'enum';
	required?: boolean;
	description: string;
	enumValues?: string[];
	defaultValue?: unknown;
	example?: unknown;
}
export interface Action {
	id: string;
	category: string;
	label: string;
	description: string;
	aiAssisted: boolean;
	inputFields: Field[];
	outputDescription: string;
	requiredIntegrations: string[];
	available: boolean;
	missingIntegrations: string[];
	permissions: string[];
	previewBehavior: 'read_only' | 'simulated' | 'side_effect_preview';
	requiresApprovalByDefault: boolean;
	approvalCategory?: string;
}
export interface Capabilities {
	integrations: Record<string, { id: string; available: boolean; configured: boolean; reason?: string }>;
	emailAccounts: { slug: string; displayName: string; listening: boolean }[];
	sites: { siteId: string; available: boolean; origin?: string; routes?: string[]; reason?: string }[];
	browserEnabled: boolean;
	aiAvailable: boolean;
}
export interface Catalog { actions: Action[]; capabilities: Capabilities }

export interface SimulatedStep {
	stepId: string;
	action: string;
	title?: string;
	status: 'simulated' | 'skipped' | 'error';
	aiUsed: boolean;
	dependsOnLiveData: boolean;
	wouldRequireApproval: boolean;
	approvalReason?: string;
	preview: Json;
	output: unknown;
	skippedReason?: string;
	issues: string[];
}
export interface ReviewSummary {
	accounts: string[];
	sites: string[];
	dataAccessed: string[];
	expectedFiles: string[];
	recipients: { channel: string; recipient: string; requiresApproval: boolean }[];
	aiDecisions: { stepId: string; action: string; instruction?: string }[];
	approvalSteps: string[];
	missingCapabilities: string[];
}
/** What the owner reads before approving. Without a reviewId there is nothing to approve. */
export interface Review {
	simulation: { valid: boolean; validation: Validation; steps: SimulatedStep[]; review: ReviewSummary };
	reviewId: string | null;
	revision: number;
	next: string[];
	definition: Definition;
	previous: Definition | null;
}

export interface ChecklistStep {
	stepId: string;
	action: string;
	title?: string;
	status: string;
	aiUsed: boolean;
	durationMs: number | null;
	result?: string;
	error?: string;
}
export interface RunApproval {
	actionType?: string;
	id: string;
	version: string;
	stepId: string;
	channel?: string;
	recipient?: string;
	text?: string;
	caption?: string;
	attachmentName?: string;
	attachmentSha256?: string;
	sizeBytes?: number;
	previewText: string;
}
export interface RunProgress {
	run: {
		id: string; automationId: string; revision: number; preview: boolean; status: string;
		step: string; result: string | null; createdAt: string; attempts: number;
	};
	steps: ChecklistStep[];
	input: { id: string; stepId: string; question: string; options: string[] | null } | null;
	paused: boolean;
	approval: RunApproval | null;
}
