<script lang="ts">
	import { onMount } from 'svelte';
	import { Check, Clock, ListPlus, Pin, Plus, Search, Undo2 } from '@lucide/svelte';
	import type { AppendToNoteInput, CreateNoteInput, NoteIdInput, UpdateNoteInput } from '../../../../src/contracts/note.js';
	import type {
		CreateReminderInput, ReminderIdInput, ReminderRecurrence, SnoozeReminderInput, UpdateReminderInput
	} from '../../../../src/contracts/reminder.js';
	import { api, href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Modal from './Modal.svelte';
	import Choice from './Choice.svelte';
	import Paged from './Paged.svelte';
	import Status from './Status.svelte';
	import {
		asLocalInput, caption, captions, dateLabel, goalStatuses, memoryTypes,
		params, RequestState, uri, type PlannerSection, type Project, type RecordItem
	} from './shared.svelte';

	let { section, focusId }: { section: PlannerSection; focusId?: string } = $props();
	const request = new RequestState();
	const limit = 500;
	const repeats: ReminderRecurrence[] = ['none', 'daily', 'weekly', 'monthly'];
	let rows = $state<RecordItem[]>([]);
	let projects = $state<Project[]>([]);
	let goals = $state<RecordItem[]>([]);
	let name = $derived(captions[section]);
	let reminder = $derived(section === 'reminders');
	let note = $derived(section === 'notes');
	let memory = $derived(section === 'memories');
	let goal = $derived(section === 'goals');
	let base = $derived('/api/' + section);
	let statuses = $derived(reminder ? ['open', 'pending', 'notified', 'done', 'cancelled', 'all']
		: note ? ['active', 'deleted', 'all'] : goal ? goalStatuses : memoryTypes);
	let projectOptions = $derived(projects.map(p => ({ label: p.name, value: p.slug })));
	let status = $state('');
	let project = $state('');
	let pinned = $state(false);
	let query = $state('');
	let tag = $state('');
	let listKey = $state('');
	let selected = $state<RecordItem>();
	let mode = $state<'edit' | 'quick' | 'snooze' | 'append' | 'delete'>();
	let projectSlug = $state('');
	// Empty keeps an older value that Toro no longer offers, such as "yearly"
	let recurrence = $state<ReminderRecurrence | ''>('none');
	let oldRepeat = $derived(repeats.some(r => r === (selected?.recurrence ?? 'none')) ? undefined : selected?.recurrence);
	let undo = $state<{ path: string; updatedAt: string; nextReminderId?: string }>();
	let pageTitle = $derived(mode === 'quick' ? 'Quick add reminders' : mode === 'snooze' ? 'Snooze reminder'
		: mode === 'append' ? 'Append to note' : mode === 'delete' ? 'Delete ' + name + '?'
		: !selected ? 'New ' + name : memory || selected.status === 'deleted' ? caption(name) : 'Edit ' + name);

	function open(item?: RecordItem) {
		selected = item;
		recurrence = repeats.find(r => r === (item?.recurrence ?? 'none')) ?? '';
		projectSlug = item ? (projects.find(p => p.id === item.projectId)?.slug ?? '') : project;
		request.error = request.notice = '';
		mode = 'edit';
	}

	async function load() {
		const search = query.trim();
		const path = base + (memory && search ? '/search' : '');
		const filters = params({
			q: goal ? undefined : search, status: memory ? undefined : status, projectSlug: project,
			category: memory ? status : reminder ? tag.trim() : undefined, tag: note ? tag.trim() : undefined,
			pinnedOnly: pinned ? 'true' : undefined, limit: String(limit)
		});
		const result = await api<RecordItem[]>(path + '?' + filters);
		rows = goal && search ? result.filter(r => [r.title, r.description, r.progressNotes]
			.some(text => text?.toLowerCase().includes(search.toLowerCase())))
			: memory && search ? result.filter(r => (!status || r.category === status) && (!pinned || r.pinned)) : result;
		listKey = filters + search;
	}

	function refresh() {
		return request.run(load);
	}

	onMount(() => {
		status = reminder ? 'open' : note ? 'active' : '';
		void request.run(async () => {
			[projects, goals] = await Promise.all([
				api<Project[]>('/api/projects'),
				reminder ? api<RecordItem[]>('/api/goals?status=active&limit=500') : []
			]);
			await load();
			if (focusId === 'new') open();
			else if (focusId) {
				const item = rows.find(row => row.id === focusId)
					?? (note || reminder ? await api<RecordItem>(base + '/' + uri(focusId)) : undefined);
				if (item) open(item);
			}
		});
	});

	function mutate(task: () => Promise<string>) {
		void request.run(async () => {
			undo = undefined;
			request.notice = await task();
			mode = undefined;
			await load();
		});
	}

	function transition(item: RecordItem) {
		const op = item.status === 'done' || item.status === 'cancelled' ? 'reopen' : 'complete';
		mutate(async () => {
			const path = '/api/mobile/reminders/' + uri(item.id);
			if (item.status === 'cancelled') {
				await api(base + '/' + uri(item.id) + '/reopen', 'POST', {} satisfies Omit<ReminderIdInput, 'id'>);
			} else {
				const result = await api<RecordItem & {completed?: RecordItem; nextReminder?: RecordItem}>(
					path + '/' + op, 'POST', { updatedAt: item.updatedAt });
				undo = { path: path + '/undo-' + op, updatedAt: (result.completed ?? result).updatedAt, nextReminderId: result.nextReminder?.id };
			}
			return op === 'complete' ? 'Reminder completed.' : 'Reminder reopened.';
		});
	}

	function submit(event: SubmitEvent & {currentTarget: HTMLFormElement}) {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		const get = (key: string) => String(data.get(key) ?? '').trim();
		const path = selected ? base + '/' + uri(selected.id) : base;
		mutate(async () => {
			if (mode === 'delete') {
				await api(path, 'DELETE');
				return caption(name) + ' deleted.';
			}
			if (mode === 'snooze' || mode === 'append') {
				await api(path + '/' + mode, 'POST', mode === 'append' ? { text: get('text') } satisfies Omit<AppendToNoteInput, 'id'>
					: { until: new Date(get('until')).toISOString() } satisfies Omit<SnoozeReminderInput, 'id'>);
				return mode === 'append' ? 'Note extended.' : 'Reminder snoozed.';
			}
			if (mode === 'quick') {
				const result = await api<{ reminders: RecordItem[] }>('/api/mobile/reminders/quick', 'POST',
					{ text: get('text'), projectSlug: projectSlug || undefined, requestId: crypto.randomUUID() });
				return result.reminders.length === 1 ? 'Reminder added.' : result.reminders.length + ' reminders added.';
			}
			const title = get('title'), body = get('body');
			if (!title && !(note && body)) throw new Error(note ? 'Add a title or text.' : 'Enter a title.');
			if (memory && !body) throw new Error('Add the information Toro should remember.');
			const oldProject = projects.find(p => p.id === selected?.projectId)?.slug;
			const tags = get('tags').split(',').map(t => t.trim()).filter(t => t &&
				(!oldProject || oldProject === projectSlug || t.toLowerCase() !== oldProject.toLowerCase()));
			// Null keeps the item without a project. New tags can still choose one if it had none
			const retagged = selected && !oldProject && tags.join('\n') !== (selected.tags ?? selected.categories ?? []).join('\n');
			const chosen = projectSlug || (retagged ? undefined : null);
			if (reminder) {
				const fields = {
					title, notes: body, recurrence: recurrence || undefined, categories: tags,
					projectSlug: chosen,
					dueAt: get('date') ? new Date(get('date')).toISOString() : null
				} satisfies Omit<UpdateReminderInput, 'id'>;
				// Only the form of a new reminder has a goal
				await api(path, selected ? 'PATCH' : 'POST', selected ? fields
					: { ...fields, goalId: get('goalId') || undefined } satisfies CreateReminderInput);
				return 'Reminder saved.';
			}
			if (note) {
				await api(path, selected ? 'PATCH' : 'POST', {
					title, body, tags, projectSlug: chosen,
					// The form shows only the day. The same day keeps the stored time
					date: get('date') === selected?.date?.slice(0, 10) ? selected.date : get('date') || null
				} satisfies CreateNoteInput & Omit<UpdateNoteInput, 'id'>);
				return 'Note saved.';
			}
			const payload = goal ? {
				description: body, priority: get('priority'), targetDate: get('date') || null,
				...(selected && { status: get('status'), progressNotes: get('progress') })
			} : { content: body, tags, category: get('category'), pinned: data.has('pinned') };
			await api(path, selected ? 'PATCH' : 'POST', {
				...payload, title, projectSlug: goal && selected ? undefined : projectSlug || null
			});
			return caption(name) + ' saved.';
		});
	}
</script>

<div class="stack">
	<div class="between">
		<form class="p-controls p-main" onsubmit={(e) => { e.preventDefault(); void refresh(); }}>
			<Input type="search" aria-label={'Search ' + section} placeholder={'Search ' + section} bind:value={query} />
			<Choice label={memory ? 'Category' : 'Status'} items={statuses} bind:value={status}
				empty={memory ? 'All categories' : goal ? 'All statuses' : undefined} disabled={request.busy}
				change={(v) => { status = v; void refresh(); }} />
			{#if projects.length}
				<Choice label="Project" empty="All projects" items={projectOptions} bind:value={project} disabled={request.busy}
					change={(v) => { project = v; void refresh(); }} />
			{/if}
			{#if note || reminder}
				<Input class="max-w-32" aria-label={note ? 'Tag' : 'Category'} placeholder={note ? 'Tag' : 'Category'} bind:value={tag} />
			{:else if memory}
				<label class="p-check"><input type="checkbox" bind:checked={pinned} disabled={request.busy}
					onchange={(e) => { pinned = e.currentTarget.checked; void refresh(); }} /> Pinned</label>
			{/if}
			<Button variant="outline" type="submit" disabled={request.busy}><Search data-icon="inline-start" /> Find</Button>
		</form>
		<div class="row">
			{#if reminder}<Button variant="outline" disabled={request.busy} onclick={() => { open(); mode = 'quick'; }}><ListPlus data-icon="inline-start" /> Quick add</Button>{/if}
			<Button disabled={request.busy} onclick={() => open()}><Plus data-icon="inline-start" /> New {name}</Button>
		</div>
	</div>

	{#if !mode}
		<Status {request} />
		{#if undo && !request.busy}
			<Button variant="outline" class="self-start" onclick={() => {
				const change = undo;
				if (change) mutate(async () => {
					await api(change.path, 'POST', { updatedAt: change.updatedAt, nextReminderId: change.nextReminderId });
					return 'Change undone.';
				});
			}}><Undo2 data-icon="inline-start" /> Undo</Button>
		{/if}
	{/if}

	{#if rows.length || (!request.busy && !request.error)}
		<div class="panel">
			{#key listKey}
				<Paged items={rows} {limit} empty={'No ' + section + ' match this view.'}>
					{#snippet row(item)}
						{const closed = $derived(item.status === 'done' || item.status === 'cancelled')}
						{const date = $derived(item.dueAt || item.date || item.targetDate)}
						<div class="record between">
							{#if reminder}
								<Button size="icon-sm" variant={closed ? 'secondary' : 'outline'} disabled={request.busy}
									aria-label={(closed ? 'Reopen ' : 'Complete ') + item.title} onclick={() => transition(item)}>
									{#if closed}<Undo2 />{:else}<Check />{/if}
								</Button>
							{/if}
							<button type="button" class="p-entry p-main" disabled={request.busy} onclick={() => open(item)}>
								<strong class={['p-cut', { 'line-through': closed }]}>{item.title || 'Untitled note'}</strong>
								<span class="p-cut p-preview muted">{item.notes || item.body || item.description || item.content || ''}</span>
								<span class="p-meta muted">
									{#if item.pinned}<Pin class="size-3" /> Pinned{/if}
									{#if date}<span>{note ? 'Journal' : 'Due'} {dateLabel(date)}</span>
									{:else if !reminder}Updated {dateLabel(item.updatedAt)}{/if}
									{#if item.recurrence && item.recurrence !== 'none'}{caption(item.recurrence)}{/if}
									{#if item.sourceLabel}{item.sourceLabel}{/if}
									{#if item.priority}{caption(item.priority)} priority{/if}
									{#each (item.tags ?? item.categories ?? []).slice(0, 5) as label, i (i)}
										<span>#{label}</span>
									{/each}
								</span>
							</button>
							{#if item.status || item.category}<Badge variant="secondary">{caption(item.status || item.category || '')}</Badge>{/if}
							{#if reminder && !closed}
								<Button size="sm" variant="ghost" disabled={request.busy} onclick={() => { open(item); mode = 'snooze'; }}>
									<Clock data-icon="inline-start" /> Snooze
								</Button>
							{/if}
						</div>
					{/snippet}
				</Paged>
			{/key}
		</div>
	{/if}
</div>

{#if mode}
	<Modal title={pageTitle} busy={request.busy} close={() => mode = undefined}>
		<form class="stack" onsubmit={submit}>
			<Field.Group class="gap-4">
				{#if mode === 'delete'}
					<p>Delete “{selected?.title || 'Untitled note'}”? {memory ? 'This permanently removes the memory.' : 'You can restore it later.'}</p>
				{:else if mode === 'quick' || mode === 'append'}
					<Field.Field>
						<Field.Label for="p-text">{mode === 'quick' ? 'One reminder per line, up to 30' : 'Additional text'}</Field.Label>
						<Textarea id="p-text" name="text" required rows={5} maxlength={mode === 'quick' ? 12000 : undefined}
							placeholder={mode === 'quick' ? 'Call Alex tomorrow at 9:00 #work' : undefined} />
					</Field.Field>
				{:else if mode === 'snooze'}
					<Field.Field>
						<Field.Label for="p-until">Remind me at</Field.Label>
						<Input id="p-until" type="datetime-local" name="until" required min={asLocalInput(new Date().toISOString())}
							value={asLocalInput(new Date(Math.max(Date.now(), Date.parse(selected?.dueAt || '') || 0) + 3600000).toISOString())} />
					</Field.Field>
				{:else if selected && (memory || selected.status === 'deleted')}
					<h3>{selected.title || 'Untitled note'}</h3>
					<p class="p-copy">{selected.content || selected.body}</p>
					<p class="muted text-sm">{selected.tags?.join(' · ')}</p>
				{:else}
					<Field.Field>
						<Field.Label for="p-title">Title</Field.Label>
						<Input id="p-title" name="title" value={selected?.title ?? ''} required={!note} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="p-body">{memory ? 'What to remember' : note ? 'Note' : goal ? 'Description' : 'Notes'}</Field.Label>
						<Textarea id="p-body" name="body" value={selected?.body || selected?.description || selected?.notes || ''} required={memory} rows={note ? 8 : 4} />
					</Field.Field>
					{#if !memory}
						<Field.Field>
							<Field.Label for="p-date">{note ? 'Journal date' : goal ? 'Target date' : 'Due date and time'}</Field.Label>
							<Input id="p-date" type={reminder ? 'datetime-local' : 'date'} name="date" required={reminder && !!recurrence && recurrence !== 'none'}
								value={reminder ? asLocalInput(selected?.dueAt) : (selected?.targetDate || selected?.date || '').slice(0, 10)} />
						</Field.Field>
					{/if}
					{#if !goal}
						<Field.Field>
							<Field.Label for="p-tags">{reminder ? 'Categories' : 'Tags'}</Field.Label>
							<Input id="p-tags" name="tags" placeholder="Separate with commas" value={(selected?.tags || selected?.categories || []).join(', ')} />
						</Field.Field>
					{/if}
					{#if reminder}
						<div class="row">
							<Choice label="Repeat" items={repeats} bind:value={recurrence} empty={oldRepeat && 'Keep ' + oldRepeat} />
							{#if !selected && goals.length}
								<Choice label="Goal" name="goalId" items={goals.map(g => ({value: g.id, label: g.title}))} empty="No goal" />
							{/if}
						</div>
					{:else if goal}
						<div class="row">
							<Choice label="Priority" name="priority" items={['low', 'medium', 'high']} value={selected?.priority || 'medium'} />
							{#if selected}<Choice label="Status" name="status" items={goalStatuses} value={selected.status} />{/if}
						</div>
						{#if selected}
							<Field.Field>
								<Field.Label for="p-progress">Progress notes</Field.Label>
								<Textarea id="p-progress" name="progress" value={selected.progressNotes} />
							</Field.Field>
						{/if}
					{:else if memory}
						<div class="row">
							<Choice label="Category" name="category" items={memoryTypes} value={status || 'context'} />
							<label class="p-check"><input type="checkbox" name="pinned" checked={pinned} /> Pin memory</label>
						</div>
					{/if}
				{/if}
				{#if projects.length && (mode === 'quick' || (mode === 'edit' && (!selected || ((reminder || note) && selected.status !== 'deleted'))))}
					<Choice label="Project" empty="No project" items={projectOptions} bind:value={projectSlug} />
				{/if}
			</Field.Group>
			<Status {request} progress="Saving…" />
			<div class="between">
				<div class="row">
					{#if selected && mode === 'edit' && !goal && !['deleted', 'cancelled'].includes(selected.status || '')}
						<Button variant="destructive" disabled={request.busy} onclick={() => mode = 'delete'}>Delete</Button>
					{/if}
					{#if selected?.sourceConversationId}
						<Button variant="link" href={href('conversations', selected.sourceConversationId)}>Source</Button>
					{/if}
				</div>
				<div class="row">
					{#if mode === 'edit' && selected?.status === 'deleted'}
						{const path = $derived(base + '/' + uri(selected.id) + '/restore')}
						<Button disabled={request.busy} onclick={() => mutate(async () => { await api(path, 'POST', {} satisfies Omit<NoteIdInput, 'id'>); return 'Note restored.'; })}>Restore note</Button>
					{:else if mode !== 'edit' || !memory || !selected}
						{#if note && selected && mode === 'edit'}<Button variant="outline" onclick={() => mode = 'append'} disabled={request.busy}>Append text</Button>{/if}
						<Button type="submit" variant={mode === 'delete' ? 'destructive' : 'default'} disabled={request.busy}>
							{mode === 'edit' ? 'Save ' + name : mode === 'quick' ? 'Add reminders' : caption(mode)}
						</Button>
					{/if}
				</div>
			</div>
		</form>
	</Modal>
{/if}
