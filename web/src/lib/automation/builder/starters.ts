import { blank } from './definition.js';
import type { Capabilities, Definition, Json, Step, WorkflowTrigger } from './types.js';

export interface Starter {
	id: string;
	title: string;
	summary: string;
	/** Invented data for the first simulation. The owner can edit it. */
	sample: Json;
	build(capabilities?: Capabilities): Pick<Definition, 'trigger' | 'checklist'>;
}

const weekly = (expression: string): WorkflowTrigger => ({ kind: 'cron', expression, timezone: 'Europe/Rome', misfire: 'once' });
/** Only a mailbox or a site the owner has already connected can be filled in. */
const mailbox = (c?: Capabilities, listening = false) => c?.emailAccounts.filter(a => a.listening || !listening)[0]?.slug;
const portal = (c?: Capabilities) => c?.sites.find(site => site.available);
const optional = (key: string, value?: string) => value ? { [key]: value } : {};
const tell = (step: Partial<Step>): Step => ({ id: 'notify', action: 'telegram.send', title: 'Send it to me on Telegram', recipient: 'owner', ...step });

const openSite = (c: Capabilities | undefined, route: string): Step[] => {
	const site = portal(c);
	return [
		{ id: 'open_site', action: 'browser.open', title: 'Open the approved site', ...optional('siteId', site?.siteId) },
		{ id: 'open_page', action: 'browser.navigate', title: route, ...optional('route', site?.routes?.[0]) }
	];
};

const letter = {
	id: 'sample-1', fromAddr: 'anna.rossi@example.com', subject: 'Contract renewal', sentAt: '2026-01-15T09:30:00.000Z',
	textBody: 'Hello, could you confirm the new terms by Monday? Thank you, Anna'
};
const newsletter = {
	id: 'sample-2', fromAddr: 'news@example.com', subject: 'This week in design', sentAt: '2026-01-14T07:00:00.000Z', textBody: 'Five articles worth reading.'
};

export const starters: Starter[] = [
	{
		id: 'weekly-email', title: 'Weekly email summary', summary: 'Find emails that still need a reply and summarize them by priority.',
		sample: {
			emails: [letter, newsletter], filtered_emails: [letter], unanswered: [letter],
			report: 'High priority\n• Anna Rossi asks you to confirm the contract terms by Monday.'
		},
		build: c => ({
			trigger: weekly('0 18 * * 5'),
			checklist: [
				{ id: 'read_emails', action: 'email.read', title: 'Read the last seven days', ...optional('account', mailbox(c)), days: 7, includeReplies: true, output: 'emails' },
				{ id: 'filter_emails', action: 'ai.filter', title: 'Exclude newsletters', input: '{{emails}}',
					instruction: 'Keep messages written to me by a person. Exclude newsletters and automated messages.', output: 'filtered_emails' },
				{ id: 'find_unanswered', action: 'ai.filter', title: 'Find unanswered emails', input: '{{filtered_emails}}',
					instruction: 'Keep emails that need a reply from me and that I have not answered in the thread.', output: 'unanswered' },
				{ id: 'summary', action: 'ai.compose', title: 'Summarize by priority', input: '{{unanswered}}',
					instruction: 'Write a concise summary grouped by priority. For each email give the sender, the request and any deadline.',
					when: { field: 'unanswered', op: 'not_empty' }, output: 'report' },
				tell({ text: '{{report}}', when: { field: 'unanswered', op: 'not_empty' } })
			]
		})
	},
	{
		id: 'attachment-archive', title: 'Automatic attachment archive', summary: 'Save the PDF attachments of matching emails and confirm what was stored.',
		sample: {
			trigger: { from: 'billing@example.com', subject: 'Invoice for January' },
			attachments: [{ filename: 'invoice-january.pdf', contentType: 'application/pdf', sizeBytes: 48213, fileRef: 'archive/email/invoice-january.pdf' }]
		},
		build: c => ({
			trigger: { kind: 'mail', ...optional('account', mailbox(c, true)), filter: { field: 'subject', op: 'contains', value: 'invoice' } },
			checklist: [
				{ id: 'save_attachments', action: 'email.attachments', title: 'Save the PDF attachments', filenamePattern: '.pdf', saveToFolder: 'archive/email', output: 'attachments' },
				tell({
					title: 'Tell me what was archived', text: 'Archived {{attachments.length}} file(s) from “{{trigger.subject}}”.',
					when: { field: 'attachments', op: 'not_empty' }
				})
			]
		})
	},
	{
		id: 'calendar-briefing', title: 'Calendar briefing', summary: 'Start each weekday with a short overview of today’s events.',
		sample: {
			events: [
				{ title: 'Project review', start: '2026-01-15T10:00:00+01:00', end: '2026-01-15T11:00:00+01:00', location: 'Room 2' },
				{ title: 'Dentist', start: '2026-01-15T17:30:00+01:00', end: '2026-01-15T18:00:00+01:00' }
			],
			briefing: 'Two events today. Project review at 10:00 in Room 2, then the dentist at 17:30. Your afternoon is free until then.'
		},
		build: () => ({
			trigger: weekly('30 7 * * 1-5'),
			checklist: [
				{ id: 'read_calendar', action: 'calendar.read', title: 'Read today’s events', days: 1, output: 'events' },
				{ id: 'write_briefing', action: 'ai.compose', title: 'Write the briefing', input: '{{events}}',
					instruction: 'Write a short briefing of the day in time order. Mention locations, overlaps and long free periods.', output: 'briefing' },
				tell({ text: '{{briefing}}' })
			]
		})
	},
	{
		id: 'portal-document', title: 'Document from an approved portal', summary: 'Sign in to an approved site, retrieve the latest document and send it to me.',
		sample: { document: { filename: 'statement.pdf', fileRef: 'portal/statement.pdf', mimeType: 'application/pdf', sizeBytes: 120431 } },
		build: c => ({
			trigger: weekly('0 9 1 * *'),
			checklist: [
				...openSite(c, 'Go to the documents'),
				{ id: 'download', action: 'browser.download', title: 'Retrieve the latest document', selection: 'latest', saveToFolder: 'portal', output: 'document' },
				{ id: 'notify', action: 'telegram.send_file', title: 'Send the file to me on Telegram', recipient: 'owner', fileRef: '{{document.fileRef}}', caption: 'Latest document from the portal' }
			]
		})
	},
	{
		id: 'website-change', title: 'Website change alert', summary: 'Check a page every morning and write to me only when it changed.',
		sample: {
			page: 'Opening hours\nMonday to Friday, 9:00 to 18:00',
			previous: { compare_page: 'Opening hours\nMonday to Friday, 9:00 to 17:00' }
		},
		build: c => ({
			trigger: weekly('0 8 * * *'),
			checklist: [
				...openSite(c, 'Open the page to watch'),
				{ id: 'read_page', action: 'browser.extract', title: 'Read the page', format: 'text', output: 'page' },
				{ id: 'compare_page', action: 'control.compare', title: 'Compare with the previous check', input: '{{page}}', output: 'comparison' },
				tell({
					title: 'Tell me what changed', text: 'The page changed.\n{{comparison.diffSummary}}',
					when: { and: [{ field: 'comparison.hasPrevious', op: 'truthy' }, { field: 'comparison.changed', op: 'truthy' }] }
				})
			]
		})
	},
	{
		id: 'contact-delivery', title: 'Document delivery to a contact', summary: 'Send a stored document to a contact after I approve the exact message.',
		sample: {
			contact: { jid: '390000000001@s.whatsapp.net', name: 'Anna Rossi' }, message: 'Hello Anna, here is the document we discussed.',
			delivery: { sent: true, attachmentName: 'contract.pdf' }
		},
		build: () => ({
			trigger: { kind: 'manual' },
			checklist: [
				{ id: 'find_contact', action: 'whatsapp.resolve_contact', title: 'Find the contact', output: 'contact' },
				{ id: 'write_message', action: 'ai.compose', title: 'Write the message', input: '{{contact.name}}',
					instruction: 'Write one short, polite sentence that presents the attached document.', output: 'message' },
				{ id: 'deliver', action: 'whatsapp.send', title: 'Send the document on WhatsApp', jid: '{{contact.jid}}', caption: '{{message}}',
					requireApproval: true, output: 'delivery' },
				tell({ title: 'Confirm the delivery', text: '{{delivery.attachmentName}} was sent to {{contact.name}}.' })
			]
		})
	}
];

export function fromStarter({ title, summary, build }: Starter, capabilities?: Capabilities): Definition {
	return { ...blank(), name: title, description: summary, ...structuredClone(build(capabilities)) };
}
