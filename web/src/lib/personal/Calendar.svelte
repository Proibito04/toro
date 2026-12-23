<script lang="ts">
	import { onMount } from 'svelte';
	import { ChevronLeft, ChevronRight, Plus, Search, Trash2 } from '@lucide/svelte';
	import { href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { RequestState, asLocalInput, dateLabel } from './shared.svelte';
	import { tool } from './tools';
	import Status from './Status.svelte';
	import Choice from './Choice.svelte';
	import Modal from './Modal.svelte';
	import Paged from './Paged.svelte';

	type Calendar = { name: string; isDefaultEventCalendar: boolean };
	type EventItem = {
		id: string; title: string; start: string; end: string; allDay?: boolean; recurring?: boolean;
		location?: string; description?: string; rrule?: string; status?: string;
	};
	let { focusId }: {focusId?: string} = $props();
	const request = new RequestState();
	const limit = 500;
	const today = asLocalInput(new Date().toISOString()).slice(0, 10);
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const inputDate = (iso: string) => iso.length === 10 ? iso : asLocalInput(iso);
	const dayOf = (date: Date) => asLocalInput(date.toISOString()).slice(0, 10);
	const monthOf = (date: Date, delta = 0) => new Date(date.getFullYear(), date.getMonth() + delta, 1);
	let month = $state(monthOf(new Date()));
	let selectedDay = $state('');
	let search = $state('');
	let applied = $state('');
	let calendar = $state('');
	let rows = $state<EventItem[]>([]);
	let editing = $state(false);
	let event = $state<EventItem>();
	let allDay = $state(false);
	let moveSeries = $state(false);
	let start = $state('');
	let end = $state('');
	let approvalId = $state('');
	let heading = $derived(month.toLocaleString('en-GB', {month:'long', year:'numeric'}));
	// The calendar returns an exclusive end. Compare local dates so DST does not shift a day.
	let occurrences = $derived(rows.map((item, index) => {
		const first = inputDate(item.start).slice(0, 10);
		const endMs = new Date(item.allDay ? item.end + 'T00:00' : item.end).getTime();
		const last = item.start === item.end ? first : dayOf(new Date(endMs - 1));
		return {id: String(index), item, first, last};
	}));
	let days = $derived(Array.from({length: new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()}, (_, i) => {
		const date = dayOf(new Date(month.getFullYear(), month.getMonth(), i + 1));
		return { date, count: occurrences.filter(o => o.first <= date && o.last >= date).length };
	}));
	let agenda = $derived(occurrences.filter(o => !selectedDay || (o.first <= selectedDay && o.last >= selectedDay)));

	async function load(target = month, day = selectedDay, query = search.trim()) {
		if (!calendar) {
			const choices = await tool<Calendar[]>('list_calendars');
			calendar = choices.find(c => c.isDefaultEventCalendar)?.name || '';
		}
		const results = await tool<EventItem[]>('list_calendar_events', {
			from: target.toISOString(), to: monthOf(target, 1).toISOString(), query: query || undefined, limit
		});
		rows = results;
		month = target;
		selectedDay = day;
		applied = query;
	}

	function open(item?: EventItem) {
		request.error = request.notice = '';
		event = item;
		allDay = Boolean(item?.allDay);
		moveSeries = false;
		const date = selectedDay || (today.startsWith(dayOf(month).slice(0, 7)) ? today : dayOf(month));
		start = item ? inputDate(item.start) : date + 'T09:00';
		end = item ? inputDate(item.end) : '';
		editing = true;
	}

	onMount(() => {
		void request.run(async () => {
			await load();
			if (focusId === 'new') open();
			else if (focusId) {
				const match = rows.find(item => item.id === focusId);
				if (match) open(match);
			}
		});
	});

	function toggleAllDay() {
		allDay = !allDay;
		start = start.slice(0, 10) + (allDay || !start ? '' : 'T09:00');
		end = '';
	}

	function save(e: SubmitEvent & {currentTarget: HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		const get = (name: string) => String(data.get(name) ?? '').trim();
		void request.run(async () => {
			const existing = event;
			const title = get('title');
			if (!title) throw new Error('Enter an event title.');
			const changes: Record<string, string> = {};
			if (existing) changes.event_id = existing.id;
			if (title !== existing?.title) changes.title = title;
			if (get('location') !== (existing?.location ?? '')) changes.location = get('location');
			if (data.has('description') && get('description') !== (existing?.description ?? '').trim()) changes.description = get('description');
			if (get('recurrence')) changes.recurrence = get('recurrence');
			if (!existing?.recurring || moveSeries) {
				const iso = (value: string) => allDay ? value : new Date(value).toISOString();
				if (!start || (end && end <= start)) throw new Error('The end must be after the start.');
				if (!existing || moveSeries || start !== inputDate(existing.start)) changes.start = iso(start);
				if (end && (!existing || moveSeries || end !== inputDate(existing.end))) changes.end = iso(end);
			}
			const saved = await tool<EventItem>(existing ? 'update_calendar_event' : 'create_calendar_event', changes);
			editing = false;
			const day = inputDate(saved.start).slice(0, 10);
			const jump = !existing || changes.start;
			if (jump) search = '';
			await load(jump ? monthOf(new Date(day + 'T12:00')) : month, jump ? day : selectedDay);
			request.notice = existing ? 'Event updated.' : 'Event created.';
		});
	}

	function proposeDelete(item: EventItem) {
		void request.run(async () => {
			const result = await tool<{actionId: string}>('delete_calendar_event', { event_id: item.id });
			approvalId = result.actionId;
			editing = false;
			request.notice = 'Deletion requested. Review it in Approvals before the event is removed.';
		});
	}
</script>

<div class="stack">
	<form class="p-controls" onsubmit={e => {e.preventDefault(); void request.run(() => load());}}>
		<Input type="search" aria-label="Search events" placeholder="Search events in this month" bind:value={search} />
		<Button type="submit" variant="outline" disabled={request.busy}><Search />Search</Button>
		<Button onclick={() => open()} disabled={request.busy}><Plus />New event</Button>
	</form>
	{#if !editing}<Status {request} />{/if}
	{#if approvalId}<div><Button variant="outline" href={href('approvals', approvalId)}>Review deletion</Button></div>{/if}
	<div class="agenda-layout">
		<section class="panel stack">
			<div class="between">
				<Button size="icon-sm" variant="outline" aria-label="Previous month" disabled={request.busy} onclick={() => request.run(() => load(monthOf(month, -1), ''))}><ChevronLeft /></Button>
				<h2>{heading}</h2>
				<Button size="icon-sm" variant="outline" aria-label="Next month" disabled={request.busy} onclick={() => request.run(() => load(monthOf(month, 1), ''))}><ChevronRight /></Button>
			</div>
			<div class="month-grid">
				{#each ['Mo','Tu','We','Th','Fr','Sa','Su'] as label (label)}<span class="muted text-xs">{label}</span>{/each}
				{#each days as day, index (day.date)}
					<button class={['day', {today:day.date === today}]} type="button" disabled={request.busy}
						style:grid-column={index === 0 ? (month.getDay() + 6) % 7 + 1 : undefined}
						aria-label={dateLabel(day.date) + ', ' + day.count + ' events'} aria-pressed={selectedDay === day.date}
						onclick={() => selectedDay = selectedDay === day.date ? '' : day.date}>
						{index + 1}{#if day.count}<span></span>{/if}
					</button>
				{/each}
			</div>
			<div class="between">
				<Button variant="outline" size="sm" disabled={request.busy} onclick={() => request.run(() => load(monthOf(new Date()), today))}>Today</Button>
				<Button variant="ghost" size="sm" disabled={!selectedDay || request.busy} onclick={() => selectedDay = ''}>Whole month</Button>
			</div>
			<p class="muted text-sm">{calendar || 'Calendar'} · {zone}</p>
		</section>
		<section class="panel stack">
			<div class="between"><h2>{selectedDay ? dateLabel(selectedDay) : 'Month agenda'}</h2><Badge variant="secondary">{agenda.length}{rows.length >= limit ? '+' : ''} events</Badge></div>
			{#if applied}<p class="muted text-sm">Matches for “{applied}”</p>{/if}
			{#if rows.length >= limit}<p class="muted text-sm">Showing the first 500 events this month. Search to narrow the results.</p>{/if}
			{#key heading + selectedDay + applied}
				<Paged items={agenda} empty="No events in this view.">
					{#snippet row(entry)}
						{const item = $derived(entry.item)}
						<button class="p-entry record w-full" type="button" disabled={request.busy} onclick={() => open(item)}>
							<div class="row"><strong>{item.title}</strong>{#if item.recurring}<Badge variant="outline">Repeats</Badge>{/if}{#if item.status}<Badge variant="outline">{item.status}</Badge>{/if}</div>
							<span class="p-meta muted">{dateLabel(item.start)}{item.allDay
								? (entry.last !== entry.first ? ' – ' + dateLabel(entry.last) : '') + ' · All day'
								: ' – ' + dateLabel(item.end)}</span>
							{#if item.location}<span class="p-meta">{item.location}</span>{/if}
						</button>
					{/snippet}
				</Paged>
			{/key}
		</section>
	</div>
</div>

{#if editing}
	<Modal title={event ? 'Edit event' : 'New event'} busy={request.busy} close={() => editing = false}>
		<form class="stack" onsubmit={save}>
			<Field.Group class="gap-4">
				<Field.Field><Field.Label for="event-title">Title</Field.Label><Input id="event-title" name="title" value={event?.title || ''} required /></Field.Field>
				{#if event?.recurring}
					<p class="notice">Changes and deletion apply to the entire series. {event.rrule}</p>
					<label class="p-check"><input type="checkbox" bind:checked={moveSeries} />Set a new first date for the series</label>
				{/if}
				{#if !event?.recurring || moveSeries}
					<label class="p-check"><input type="checkbox" checked={allDay} onchange={toggleAllDay} />All day</label>
					<div class="p-form-grid">
						<Field.Field><Field.Label for="event-start">Start</Field.Label><Input id="event-start" type={allDay ? 'date' : 'datetime-local'} bind:value={start} required /></Field.Field>
						<Field.Field><Field.Label for="event-end">{allDay ? 'First day after event' : 'End'}</Field.Label><Input id="event-end" type={allDay ? 'date' : 'datetime-local'} bind:value={end} /></Field.Field>
					</div>
					<p class="muted text-sm">{zone} · {event ? 'Leave the end blank to keep the duration when moving the event.' : 'Without an end, events last one hour or one full day.'}</p>
				{/if}
				<Field.Field><Field.Label for="event-recurrence">Repeat</Field.Label>
					<Choice label="Repeat" id="event-recurrence" name="recurrence" empty={event?.recurring ? 'Keep current rule' : 'Does not repeat'}
						items={event?.recurring ? [{value:'none',label:'Stop repeating'},'daily','weekly','monthly'] : ['daily','weekly','monthly']} />
				</Field.Field>
				<Field.Field><Field.Label for="event-location">Location</Field.Label><Input id="event-location" name="location" value={event?.location || ''} /></Field.Field>
				<Field.Field><Field.Label for="event-description">Description</Field.Label>
					<Textarea id="event-description" name="description" rows={3} value={event?.description || ''} disabled={event?.description?.length === 500} />
					{#if event?.description?.length === 500}<Field.Description>Preview only. Edit the full description in your calendar app.</Field.Description>{/if}
				</Field.Field>
			</Field.Group>
			<Status {request} progress="Saving…" />
			<div class="between">
				{#if event}<Button variant="outline" disabled={request.busy} onclick={() => event && proposeDelete(event)}><Trash2 />Request deletion</Button>{/if}
				<Button type="submit" disabled={request.busy}>{event ? 'Save changes' : 'Create event'}</Button>
			</div>
		</form>
	</Modal>
{/if}

<style>
	.agenda-layout { display: grid; align-items: start; gap: 1rem; grid-template-columns: minmax(17rem, .9fr) minmax(0, 1.65fr); }
	.month-grid { display: grid; grid-template-columns: repeat(7, minmax(0,1fr)); gap: .25rem; text-align: center; }
	.day { display: grid; place-items: center; height: 2.45rem; position: relative; font-size: .88rem; cursor: pointer; border-radius: .55rem; }
	.day.today { box-shadow: inset 0 0 0 1px var(--primary); }
	.day:hover { background: var(--muted); }
	.day[aria-pressed=true] { color: var(--primary-foreground); background: var(--primary); }
	.day span { position: absolute; bottom: .17rem; width: .3rem; height: .3rem; border-radius: 100%; background: currentColor; }
	@media (max-width: 62rem) { .agenda-layout { grid-template-columns: minmax(0, 1fr); } }
</style>
