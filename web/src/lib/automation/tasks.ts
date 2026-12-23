export type Kind = 'travel' | 'support' | 'invoice';
export interface TaskSummary {
	runId: string;
	kind: Kind;
	goal: string;
	status: string;
	result: string | null;
	phase: string;
	summary: string;
	pending: { kind: string; question: string } | null;
}
export interface TaskField {
	name: string;
	label: string;
	type: 'text' | 'boolean' | 'choice';
	options?: { id: string; label: string }[];
}
export interface Effect {
	id: string;
	hash: string;
	kind: 'booking' | 'payment' | 'support_request' | 'remote_draft' | 'invoice_transmission';
	state: string;
	origin: string;
	account: string;
	payload: Record<string, unknown>;
	expiresAt: string;
	reference: string | null;
}
export interface Task extends TaskSummary {
	revision: number;
	facts: { name: string; label: string; value: unknown; source: string }[];
	pending: {
		kind: string;
		question: string;
		actions: string[];
		checkpoint?: string;
		fields?: TaskField[];
		options?: { id: string; label: string; details?: Record<string, unknown> }[];
		effect?: Effect;
	} | null;
	effects: Effect[];
	reviews: { checkpoint: string; outcome: string; source: string; note: string | null }[];
	outcome: Record<string, unknown> | null;
	workflow: { available: boolean; steps: number };
	screen: { origin: string } | null;
	corrections: TaskField[];
}

export const approvals = {
	booking: ['Approve booking', 'Toro will reserve this itinerary. You will handle payment separately.'],
	payment: ['Accept total', 'You will complete the payment yourself on the site.'],
	support_request: ['Approve and send', 'Toro will submit this message and its attachments once.'],
	remote_draft: ['Save draft', 'Toro will save this draft on the site. Issuing it requires a separate decision.'],
	invoice_transmission: ['Issue invoice', 'Toro will transmit this exact invoice once.']
} as const;

export const fieldLabels: Record<string, string> = {
	origin: 'Departure city', outboundDate: 'Departure date', returnTrip: 'Include a return journey',
	amountCents: 'Amount in EUR', amountBasis: 'Amount type', contact: 'Client', legalName: 'Legal name',
	taxId: 'Tax or VAT number', attachments: 'Attachment IDs, separated by commas'
};
