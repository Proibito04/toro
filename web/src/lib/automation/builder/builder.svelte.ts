import { api, ApiError, message as errorText } from '#lib/api.js';
import { automationsPath } from '../shared.svelte.js';
import type { Automation } from '../definitions.js';
import { blank, complete, isObject, placeOf, shapeProblem, type Place } from './definition.js';
import { jsonProblem } from './json.js';
import { diff, equal, merge, type Change } from './merge.js';
import type { Catalog, Definition, Draft, Issue, Json, Review, RunProgress, SimulatedStep, Turn, Validation, Version } from './types.js';

export const workflowsPath = automationsPath + '/workflows';
const draftsPath = workflowsPath + '/drafts';
const draftPath = (id: string) => draftsPath + '/' + encodeURIComponent(id);
export const versionsPath = (automationId: string) => `${workflowsPath}/${encodeURIComponent(automationId)}/versions`;
export const checklistPath = (runId: string) => `${automationsPath}/runs/${encodeURIComponent(runId)}`;
export const isDraftId = (id = '') => id.startsWith('draft_');

/** Separates a reply from the change it made in the saved conversation. */
const summaryMark = '\n\nChanges: ';
const maxTurns = 200;
const maxTurnLength = 8000;
// In-flight reads and saves from a closed session must not repopulate its cache.
let session = 0;

/** The actions this server can run and the accounts it knows. Shared by every page that shows a workflow. */
class Library {
	catalog = $state.raw<Catalog>();
	error = $state('');
	private actions = $derived(new Map(this.catalog?.actions.map(action => [action.id, action])));
	capabilities = $derived(this.catalog?.capabilities);
	action = (id: string) => this.actions.get(id);
	load = async () => {
		const started = session;
		try {
			const catalog = await api<Catalog>(workflowsPath + '/catalog');
			if (session !== started) return;
			this.catalog = catalog;
			this.error = '';
		} catch (error) {
			if (session === started) this.error = errorText(error);
		}
	};
}
export const library = new Library();

export interface Exchange extends Turn {
	key: number;
	/** What the assistant changed, in one or two sentences. */
	summary?: string;
	/** Enough to undo this change alone. Kept in memory only. */
	change?: { before: Definition; after: Definition; undone: boolean; kept: Change[] };
	/** A change that arrived after the owner had edited the draft again. */
	proposal?: { base: Definition; definition: Definition; summary: string };
	dismissed?: boolean;
}
export type PlacedIssue = Issue & { place: Place };

const conflicted = (error: unknown) => error instanceof ApiError && error.status === 409;
const missing = (error: unknown) => error instanceof ApiError && error.status === 404;
const sameTurns = (a: Turn[], b: Turn[]) => a.length === b.length && a.every((turn, i) => turn.role === b[i].role && turn.text === b[i].text);
let keys = 0;

const toExchange = ({ role, text }: Turn): Exchange => {
	const at = role === 'assistant' ? text.lastIndexOf(summaryMark) : -1;
	return at < 0 ? { key: ++keys, role, text } : { key: ++keys, role, text: text.slice(0, at), summary: text.slice(at + summaryMark.length) };
};
const toTurn = ({ role, text, summary, change }: Exchange): Turn => {
	const note = summary ? summaryMark + summary.slice(0, 1000) + (change?.undone ? ' (undone)' : '') : '';
	return { role, text: text.slice(0, maxTurnLength - note.length) + note };
};

/** One draft and everything around it. It outlives the page, so leaving the editor loses neither edits nor Undo. */
export class Builder {
	id = $state<string>();
	revision = $state(0);
	automationId = $state<string | null>(null);
	baseRevision = $state<number | null>(null);
	definition = $state.raw<Definition>(blank());
	chat = $state.raw<Exchange[]>([]);
	private turns = $derived(this.chat.map(toTurn).slice(-maxTurns));

	/** The draft as the server last confirmed it. */
	private synced = $state.raw<{ definition: Definition; turns: Turn[] }>({ definition: this.definition, turns: [] });
	dirty = $derived(!equal(this.definition, this.synced.definition) || !sameTurns(this.turns, this.synced.turns));
	saving = $state(false);
	savedAt = $state<Date>();
	saveError = $state('');
	/** Another device saved a different value for the same field. */
	conflict = $state.raw<{ draft: Draft; changes: Change[] }>();
	/** Approved or discarded somewhere else. */
	gone = $state(false);
	notice = $state('');

	versions = $state.raw<Version[]>([]);
	/** The active version changed after this draft was created. */
	outdated = $derived(!!this.automationId && !!this.versions.length && this.versions[0].revision !== this.baseRevision && !!this.id);
	lastRun = $state.raw<RunProgress>();

	validation = $state.raw<Validation>();
	private validated = $state.raw<Definition>();
	validationError = $state('');
	checking = $derived(this.validated !== this.definition && !this.validationError);
	issues = $derived.by((): PlacedIssue[] => {
		const placed = (this.validation?.issues ?? []).map(issue => ({ ...issue, place: placeOf(issue, this.definition.checklist) }));
		// The input check reports an empty required field a second time.
		const empty = new Set(placed.filter(issue => issue.code === 'missing_required_field').map(({ place }) => place.step + '/' + place.field));
		return placed.filter(({ code, place }) => code !== 'invalid_step_input' || !empty.has(place.step + '/' + place.field));
	});
	errors = $derived(this.issues.filter(issue => issue.severity === 'error'));

	question = $state('');
	asking = $state(false);
	askError = $state('');

	review = $state.raw<Review>();
	private reviewed = $state.raw<Definition>();
	/** Whether the review on screen still describes this exact draft. */
	reviewCurrent = $derived(!!this.review && this.reviewed === this.definition && this.review.revision === this.revision);
	ready = $derived(this.reviewCurrent && !!this.review?.reviewId);
	/** What approval would change in the active version. */
	changes = $derived.by(() => this.review?.previous
		? diff(complete(this.review.previous as unknown as Json), complete(this.review.definition as unknown as Json)) : []);
	simulating = $state(false);
	publishing = $state(false);
	reviewError = $state('');
	sample = $state('');

	view = $state<'edit' | 'review'>('edit');
	openStep = $state<string>();
	assistantOpen = $state(false);
	/** Text being typed in the JSON editor, and the draft it started from. */
	private json = $state.raw<{ text: string; base: Definition; error: string }>();
	jsonError = $derived(this.json?.error ?? '');
	jsonText = $derived(this.json && (this.json.error || this.json.base === this.definition) ? this.json.text : JSON.stringify(this.definition, null, 2));
	/** The last removal, until it is taken back. */
	removed = $state.raw<{ text: string; before: Definition; after: Definition }>();

	private saveTimer?: ReturnType<typeof setTimeout>;
	private checkTimer?: ReturnType<typeof setTimeout>;
	private pending?: Promise<boolean>;
	private checks = 0;
	private asked = 0;
	private readonly opened = session;
	private closed = false;
	private get inactive() { return this.closed || this.opened !== session; }

	constructor(start: { definition?: Definition; automationId?: string; sample?: Json; draft?: Draft } = {}) {
		if (start.draft) this.adopt(start.draft);
		else {
			this.automationId = start.automationId ?? null;
			if (start.definition) {
				this.definition = start.definition;
				this.synced = { definition: start.definition, turns: [] };
			}
		}
		if (start.sample) this.sample = JSON.stringify(start.sample, null, 2);
		void this.check();
		void this.loadActive();
	}

	// ---- Editing ----

	edit = (next: Definition) => {
		if (equal(next, this.definition)) return;
		this.definition = next;
		this.touch();
	};
	/** Rebuilds the newest state, so two quick edits cannot overwrite each other. */
	change = (update: (definition: Definition) => Definition) => this.edit(update(this.definition));
	/** Like change, but offers Undo. For edits that take something away. */
	remove(text: string, update: (definition: Definition) => Definition) {
		const before = this.definition;
		this.change(update);
		this.removed = { text, before, after: this.definition };
	}
	restore = () => {
		if (!this.removed) return;
		const { before, after } = this.removed;
		this.removed = undefined;
		this.edit(merge(after, this.definition, before, 'mine').definition);
	};

	private touch() {
		if (this.inactive) return;
		clearTimeout(this.saveTimer);
		clearTimeout(this.checkTimer);
		this.validationError = '';
		this.saveTimer = setTimeout(() => void this.save(), 1200);
		this.checkTimer = setTimeout(() => void this.check(), 350);
	}

	private async check() {
		const token = ++this.checks;
		const { definition } = this;
		try {
			const validation = await api<Validation>(workflowsPath + '/validate', 'POST', { definition });
			if (token !== this.checks) return;
			this.validation = validation;
			this.validated = definition;
			this.validationError = '';
		} catch (error) {
			if (token === this.checks) this.validationError = errorText(error);
		}
	}

	/** Applies valid text at once. Broken text stays in the editor and leaves the draft alone. */
	editJson = (text: string) => {
		const { definition } = this;
		const base = this.json?.error ? this.json.base : definition;
		let value: unknown;
		let error: string | undefined;
		try {
			value = JSON.parse(text);
			error = shapeProblem(value);
		} catch {
			error = jsonProblem(text);
		}
		if (error) {
			this.json = { text, base, error };
			return;
		}
		const next = complete(value as Json);
		if (base === definition) {
			this.edit(next);
			this.json = { text, base: this.definition, error: '' };
		} else {
			this.edit(merge(base, definition, next, 'theirs').definition);
			this.json = undefined;
		}
	};
	resetJson = () => { this.json = undefined; };

	// ---- Saving ----

	private adopt(draft: Draft, turns = draft.conversation) {
		this.id = draft.id;
		this.revision = draft.revision;
		this.automationId = draft.automationId;
		this.baseRevision = draft.baseRevision;
		this.definition = complete(draft.definition);
		this.synced = { definition: this.definition, turns: draft.conversation };
		// Exchanges already known here keep their Undo.
		if (!sameTurns(turns, this.turns)) {
			const known = this.chat;
			this.chat = turns.map((turn, i) => known[i] && sameTurns([toTurn(known[i])], [turn]) ? known[i] : toExchange(turn));
		}
		this.savedAt = new Date(draft.updatedAt);
		this.saveError = '';
	}

	/** Resolves to whether the server now holds this exact draft. */
	save = async (): Promise<boolean> => {
		clearTimeout(this.saveTimer);
		if (this.inactive) return false;
		if (this.pending) {
			await this.pending;
			return this.dirty && !this.saveError && !this.conflict ? this.save() : !this.dirty;
		}
		if (this.conflict || this.gone) return false;
		if (!this.dirty && this.id) return true;
		this.pending = this.send();
		try {
			return await this.pending;
		} finally {
			this.pending = undefined;
		}
	};
	private async send(): Promise<boolean> {
		const { id, revision, automationId, definition, turns } = this;
		this.saving = true;
		this.saveError = '';
		try {
			const draft = await api<Draft>(draftsPath, 'POST', {
				...(id ? { id, revision } : automationId && { automationId }), definition, conversation: turns
			});
			if (this.inactive) return false;
			this.synced = { definition, turns };
			this.id = draft.id;
			this.revision = draft.revision;
			this.automationId = draft.automationId;
			this.baseRevision = draft.baseRevision;
			this.savedAt = new Date(draft.updatedAt);
			builders.set(draft.id, this);
			if (this.dirty) this.saveTimer = setTimeout(() => void this.save(), 1200);
			return !this.dirty;
		} catch (error) {
			if (this.inactive) return false;
			if (id && conflicted(error)) return await this.reconcile();
			if (id && missing(error)) this.gone = true;
			else if (error instanceof ApiError) this.saveError = errorText(error);
			else {
				this.saveError = 'Toro is unreachable. Your changes stay on this page and will be saved when it responds.';
				this.saveTimer = setTimeout(() => void this.save(), 5000);
			}
			return false;
		} finally {
			this.saving = false;
		}
	}
	/** Combining with another device takes a second save. */
	private async settle(): Promise<boolean> {
		for (let i = 0; i < 3; i++) {
			if (await this.save()) return true;
			if (this.saveError || this.conflict || this.gone) return false;
		}
		return false;
	}

	/** Another device saved first. Combine both versions, and ask only about fields that both changed. */
	private async reconcile(): Promise<boolean> {
		let draft: Draft;
		try {
			draft = await api<Draft>(draftPath(this.id!));
		} catch (error) {
			if (missing(error)) this.gone = true;
			else this.saveError = errorText(error);
			return false;
		}
		if (draft.revision === this.revision) {
			this.saveError = 'The server rejected this version. Reload the page and try again.';
			return false;
		}
		const { conflicts } = merge(this.synced.definition, this.definition, complete(draft.definition), 'mine');
		if (conflicts.length) {
			this.conflict = { draft, changes: conflicts };
			return false;
		}
		this.combine(draft, 'mine');
		this.notice = 'Combined with changes saved on another device.';
		return false;
	}
	private combine(draft: Draft, prefer: 'mine' | 'theirs') {
		const { definition } = merge(this.synced.definition, this.definition, complete(draft.definition), prefer);
		const known = this.synced.turns.length;
		const added = sameTurns(this.turns.slice(0, known), this.synced.turns) ? this.turns.slice(known) : [];
		this.adopt(draft, [...draft.conversation, ...added].slice(-maxTurns));
		this.conflict = undefined;
		if (!equal(definition, this.definition)) this.definition = definition;
		this.touch();
	}
	settleConflict = (prefer: 'mine' | 'theirs') => {
		if (this.conflict) this.combine(this.conflict.draft, prefer);
	};

	/** Picks up edits from Telegram or another device while nothing is unsaved here. */
	sync = async () => {
		if (!this.publishing && !this.simulating && !this.asking) await this.pull();
	};
	private async pull() {
		if (!this.id || this.dirty || this.pending || this.gone) return;
		const { id, revision, definition } = this;
		try {
			const draft = await api<Draft>(draftPath(id));
			if (this.dirty || this.pending || this.revision !== revision || draft.revision === revision) return;
			this.adopt(draft);
			if (equal(definition, this.definition)) return;
			this.notice = 'Updated with changes saved on another device.';
			void this.check();
		} catch (error) {
			if (missing(error)) this.gone = true;
		}
	}
	/** Keeps edits whose draft disappeared, as a new draft. */
	saveCopy = () => {
		this.id = undefined;
		this.gone = false;
		return this.save();
	};

	/** The versions and the last run of the automation this draft edits. */
	private async loadActive() {
		if (!this.automationId) return;
		const id = this.automationId;
		// Both only add context. Simulating compares with the active version again on the server.
		const [versions, runs] = await Promise.allSettled([
			api<Version[]>(versionsPath(id)), api<{ id: string }[]>(`${automationsPath}/${encodeURIComponent(id)}/history`)
		]);
		if (versions.status === 'fulfilled') this.versions = versions.value;
		if (runs.status !== 'fulfilled' || !runs.value.length) return;
		this.lastRun = await api<RunProgress>(checklistPath(runs.value[0].id) + '/checklist').catch(() => undefined);
	}
	/** Continues with the same edits on top of the active version, and drops the old draft. */
	rebase = async () => {
		if (!this.automationId || !(await this.settle())) return;
		const { id, revision, definition, turns, automationId } = this;
		const [from, to] = [this.baseRevision, this.versions[0]?.revision].map(number => {
			const version = this.versions.find(item => item.revision === number);
			return version && complete(version.definition as unknown as Json);
		});
		try {
			const draft = await api<Draft>(draftsPath, 'POST', {
				automationId, conversation: turns, definition: from && to ? merge(from, definition, to, 'mine').definition : definition
			});
			if (this.inactive) return;
			await api(draftPath(id!) + '/discard', 'POST', { revision }).catch(() => {});
			if (this.inactive) return;
			builders.delete(id!);
			builders.set(draft.id, this);
			this.adopt(draft);
			this.review = undefined;
			this.reviewError = '';
			this.notice = `This draft now starts from version ${draft.baseRevision}.`;
			void this.check();
		} catch (error) {
			this.saveError = errorText(error);
		}
	};
	discard = async (): Promise<boolean> => {
		clearTimeout(this.saveTimer);
		await this.pending;
		if (this.id && !this.gone) {
			try {
				await api(draftPath(this.id) + '/discard', 'POST', { revision: this.revision });
			} catch (error) {
				if (conflicted(error)) await this.reconcile();
				else this.saveError = errorText(error);
				if (!this.gone) {
					this.saveError ||= 'This draft changed on another device. Check it, then discard it again.';
					return false;
				}
			}
		}
		this.close();
		return true;
	};
	/** Stops every timer and forgets the draft on this device. */
	close = () => {
		this.closed = true;
		clearTimeout(this.saveTimer);
		clearTimeout(this.checkTimer);
		this.checks++;
		this.asked++;
		if (this.id && builders.get(this.id) === this) builders.delete(this.id);
		if (unsaved === this) unsaved = undefined;
	};

	// ---- Assistant ----

	ask = async (text = this.question) => {
		const message = text.trim().slice(0, maxTurnLength);
		if (!message || this.asking) return;
		const token = ++this.asked;
		const base = this.definition;
		const conversation = this.turns.slice(-40);
		const question: Exchange = { key: ++keys, role: 'user', text: message };
		this.chat = [...this.chat, question];
		this.question = '';
		this.asking = true;
		this.askError = '';
		try {
			const answer = await api<{ definition: Json; reply: string; summary: string }>(
				workflowsPath + '/assist', 'POST', { definition: base, conversation, message });
			if (token !== this.asked) return;
			const definition = complete(answer.definition);
			const summary = answer.summary || 'Updated the draft.';
			const reply: Exchange = { key: ++keys, role: 'assistant', text: answer.reply };
			if (equal(base, definition)) this.chat = [...this.chat, reply];
			else if (equal(base, this.definition)) {
				this.chat = [...this.chat, { ...reply, summary, change: { before: base, after: definition, undone: false, kept: [] } }];
				this.definition = definition;
			} else this.chat = [...this.chat, { ...reply, proposal: { base, definition, summary } }];
			this.touch();
		} catch (error) {
			if (token !== this.asked) return;
			this.askError = errorText(error);
			this.takeBack(question);
		} finally {
			if (token === this.asked) this.asking = false;
		}
	};
	/** An unanswered question returns to the composer, so nothing has to be typed again. */
	private takeBack(question: Exchange) {
		this.chat = this.chat.filter(turn => turn !== question);
		this.question ||= question.text;
	}
	stopAsking = () => {
		this.asked++;
		this.asking = false;
		const last = this.chat.at(-1);
		if (last?.role === 'user') this.takeBack(last);
	};

	private replace({ key }: Exchange, next: Partial<Exchange>) {
		this.chat = this.chat.map(turn => turn.key === key ? { ...turn, ...next } : turn);
	}
	/** What a late reply would do to the draft as it is now. */
	preview = ({ proposal }: Exchange) => {
		if (!proposal) return;
		const { definition, conflicts } = merge(proposal.base, this.definition, proposal.definition, 'theirs');
		return { changes: diff(this.definition, definition), conflicts };
	};
	accept = (exchange: Exchange, prefer: 'mine' | 'theirs') => {
		const { proposal } = exchange;
		if (!proposal) return;
		const before = this.definition;
		const { definition: after } = merge(proposal.base, before, proposal.definition, prefer);
		this.replace(exchange, { proposal: undefined, summary: proposal.summary, change: { before, after, undone: false, kept: [] } });
		this.definition = after;
		this.touch();
	};
	dismiss = (exchange: Exchange) => {
		this.replace(exchange, { proposal: undefined, dismissed: true });
		this.touch();
	};
	/** Takes back this change only. A field the owner edited afterwards keeps the owner's value. */
	undo = (exchange: Exchange) => {
		const { change } = exchange;
		if (!change || change.undone) return;
		const { definition, conflicts } = merge(change.after, this.definition, change.before, 'mine');
		this.replace(exchange, { change: { ...change, undone: true, kept: conflicts } });
		this.definition = definition;
		this.touch();
	};

	// ---- Review ----

	/** The latest known result of a step: this simulation, or the last run of the active version. */
	simulated = (stepId: string): SimulatedStep | undefined =>
		this.reviewCurrent ? this.review?.simulation.steps.find(step => step.stepId === stepId) : undefined;
	ran = (stepId: string) => this.lastRun?.steps.find(step => step.stepId === stepId && step.status !== 'pending');

	private readSample(): Json | undefined {
		if (!this.sample.trim()) return;
		let value: unknown;
		try {
			value = JSON.parse(this.sample);
		} catch {
			throw new Error('Sample data: ' + jsonProblem(this.sample));
		}
		if (!isObject(value)) throw new Error('Sample data must be a JSON object with step or result names as keys.');
		return value;
	}
	simulate = async () => {
		if (this.simulating) return;
		this.simulating = true;
		this.reviewError = '';
		try {
			const sampleData = this.readSample();
			if (!(await this.settle())) {
				if (this.saveError) throw new Error('The draft must be saved before a simulation. ' + this.saveError);
				return;
			}
			const { definition, revision } = this;
			this.review = await api<Review>(draftPath(this.id!) + '/simulate', 'POST', { revision, sampleData });
			this.reviewed = definition;
			this.view = 'review';
		} catch (error) {
			this.review = undefined;
			this.reviewError = errorText(error);
			this.view = 'review';
			if (conflicted(error)) await this.refresh();
		} finally {
			this.simulating = false;
		}
	};
	/** Resolves to the enabled automation. An approval that came too late enables nothing. */
	publish = async (): Promise<Automation | undefined> => {
		if (!this.ready || this.publishing) return;
		this.publishing = true;
		this.reviewError = '';
		try {
			const automation = await api<Automation>(draftPath(this.id!) + '/publish', 'POST', { revision: this.revision, reviewId: this.review!.reviewId });
			this.close();
			return automation;
		} catch (error) {
			this.reviewError = errorText(error);
			if (conflicted(error) || missing(error)) {
				this.review = undefined;
				this.reviewError = 'Something changed after this review, so nothing was enabled. Simulate again to review the current plan.';
				await this.refresh();
			}
		} finally {
			this.publishing = false;
		}
	};
	private async refresh() {
		await Promise.all([this.pull(), this.loadActive()]);
		if (this.outdated) this.reviewError = 'The active automation changed after this draft was created. Update the draft first, then simulate again.';
	}
}

// ---- Drafts open on this device ----

const builders = new Map<string, Builder>();
let unsaved: Builder | undefined;

export function startBuilder(start?: ConstructorParameters<typeof Builder>[0]): Builder {
	unsaved = new Builder(start);
	return unsaved;
}
/** A new draft with edits that never reached the server. */
export const unsavedBuilder = () => unsaved && !unsaved.id && unsaved.dirty ? unsaved : undefined;

export async function openBuilder(id: string): Promise<Builder> {
	const known = builders.get(id);
	if (known) {
		void known.sync();
		return known;
	}
	const started = session;
	const draft = await api<Draft>(draftPath(id));
	if (session !== started) throw new Error('Your session ended.');
	const builder = new Builder({ draft });
	builders.set(id, builder);
	return builder;
}
export const listDrafts = () => api<Draft[]>(draftsPath);
export const discardDraft = ({ id, revision }: Draft) => builders.get(id)?.discard() ?? api(draftPath(id) + '/discard', 'POST', { revision });

/** After signing out, the next person at this browser must not find earlier drafts in memory. */
export function forgetBuilders() {
	session++;
	library.catalog = undefined;
	library.error = '';
	for (const builder of [...builders.values()]) builder.close();
	unsaved?.close();
}
