<script lang="ts">
	import { Activity as Pulse, ArrowRight, ArrowUpRight, CalendarCheck, Check, CheckCheck, Circle, FolderGit2, MousePointer2, NotebookPen, Plus, Workflow } from '@lucide/svelte';
	import type { ReminderIdInput } from '../../../src/contracts/reminder.js';
	import { api, date, href, message } from './api.js';
	import type { Dashboard } from './data.svelte.js';
	import { Button } from './components/ui/button/index.js';
	import * as Card from './components/ui/card/index.js';
	import Activity from './live/Activity.svelte';
	let { data }: { data:Dashboard } = $props();
	let pending = $state('');
	const today = new Date().toLocaleDateString('en-GB',{weekday:'long',day:'numeric',month:'long'});
	let counters = $derived([
		{ label:'Active runs', page:'runs', count:data.active.length + data.jobs.filter(j => ['queued','running'].includes(j.status)).length, icon:Pulse },
		{ label:'Pending approvals', page:'approvals', count:data.decisions.length, icon:CheckCheck },
		{ label:'Open reminders', page:'reminders', count:data.reminders.length, icon:CalendarCheck },
		{ label:'Projects', page:'projects', count:data.info?.projects ?? 0, icon:FolderGit2 }
	]);
	async function complete(id:string) {
		if (pending) return;
		pending = id;
		try { await api('/api/reminders/' + encodeURIComponent(id) + '/complete','POST',{} satisfies Omit<ReminderIdInput, 'id'>); await data.refresh(); }
		catch(e) { data.error = message(e); }
		finally { pending = ''; }
	}
</script>

<div class="overview">
	<div class="stats">
		{#each counters as item (item.page)}
			<a href={href(item.page)}>
				<Card.Root>
					<Card.Header>
						<Card.Description>{item.label}</Card.Description>
						<Card.Action><item.icon size={18}/></Card.Action>
					</Card.Header>
					<Card.Content>
						<strong>{item.count}{item.page === 'reminders' && item.count >= 100 ? '+' : ''}</strong>
					</Card.Content>
				</Card.Root>
			</a>
		{/each}
	</div>
	<div class="columns">
		<div class="stack">
			<section class="panel">
				<div class="between"><h2>Recent activity</h2><Button size="sm" variant="ghost" href={href('runs')}>View all <ArrowRight data-icon="inline-end" /></Button></div>
				<Activity {data} compact />
			</section>
			<section class="panel">
				<div class="between"><h2>Needs your attention</h2><Button size="sm" variant="ghost" href={href('approvals')}>Approvals <ArrowRight data-icon="inline-end" /></Button></div>
				{#each data.pending.slice(0,3) as run (run.id)}
					<a class="record between" href={href(run.task && !run.browser ? 'tasks':'runs',run.id)}>
						<div><strong>{run.goal}</strong><p class="muted text-sm">{run.need?.label}</p></div><ArrowUpRight size={17} />
					</a>
				{/each}
				{#each data.decisions.slice(0,3) as d (d.id)}
					<a class="record decision" href={href('approvals',d.id)}><span class="truncate">{d.previewText}</span><ArrowUpRight size={17} /></a>
				{/each}
				{#if !data.pending.length && !data.decisions.length}<p class="row muted text-sm py-5"><Check size={16} />You're all caught up.</p>{/if}
			</section>
		</div>
		<div class="stack">
			<section class="panel agenda">
				<div class="between">
					<div class="eyebrow">{today}</div>
					<Button href={href('reminders','new')} aria-label="New reminder" size="icon-sm" variant="outline"><Plus /></Button>
				</div>
				<h2>Coming up</h2>
				{#each data.reminders.slice(0,5) as r (r.id)}
					<div class="record reminder">
						<button disabled={!!pending} aria-label={'Complete ' + r.title} onclick={() => complete(r.id)}><Circle size={16} /></button>
						<a href={href('reminders',r.id)}><strong>{r.title}</strong><p class="muted text-xs">{r.dueAt ? date(r.dueAt) : 'No date'}</p></a>
					</div>
				{:else}<p class="muted text-sm py-5">Your reminder list is clear.</p>{/each}
				<Button href={href('reminders')} variant="outline" class="mt-2 w-full">All reminders <ArrowRight data-icon="inline-end" /></Button>
			</section>
			<section class="quick">
				<h2>Quick actions</h2>
				<a href={href('notes','new')}><NotebookPen size={17}/>Write a note<ArrowUpRight size={15}/></a>
				{#if data.info?.learning}<a href={href('procedures','new')}><MousePointer2 size={17}/>Teach a procedure<ArrowUpRight size={15}/></a>{/if}
				{#if data.info?.automations}<a href={href('automations','create')}><Workflow size={17}/>Create automation<ArrowUpRight size={15}/></a>
				{:else}<a href={href('projects','new')}><FolderGit2 size={17}/>Add a project<ArrowUpRight size={15}/></a>{/if}
			</section>
		</div>
	</div>
</div>
<style>
	.overview { display: grid; gap: 1.5rem; }
	.stats { display: grid; gap: 1rem; grid-template-columns: repeat(4, minmax(0,1fr)); }
	.stats a { border-radius: .8rem; transition: translate .15s; }
	.stats a:hover { translate: 0 -2px; }
	.stats :global([data-slot=card]) { height: 100%; justify-content: space-between; --card-spacing: 1.25rem; gap: .8rem; }
	.stats :global([data-slot=card-action]) { color: var(--muted-foreground); }
	.stats strong { font: 400 2.15rem/1 'DM Mono'; letter-spacing: -.06em; }
	.columns { display: grid; gap: 1.25rem; grid-template-columns: minmax(0, 1.7fr) minmax(17rem, 1fr); align-items: start; }
	.agenda h2 { margin: .4rem 0 .65rem; }
	.reminder,.decision { display: flex; align-items: baseline; gap: .65rem; font-size: .88rem; }
	.reminder button { color: var(--muted-foreground); align-self: flex-start; margin-top: .15rem; }
	.reminder button:hover { color: var(--primary); }
	.reminder a:hover strong, .decision:hover { text-decoration: underline; }
	.reminder p { margin-top: .3rem; }
	.decision { justify-content: space-between; align-items: center; }
	.quick { background: var(--bosco); color: var(--carta); border-radius: .85rem; padding: 1.4rem; }
	.quick h2 { margin-bottom: .6rem; }
	.quick a { display: flex; align-items: center; gap: .75rem; padding: .8rem 0; font-size: .9rem; }
	.quick a + a { border-top: 1px solid var(--sidebar-border); }
	.quick a:hover,.quick a :global(svg) { color: var(--salvia); }
	.quick a :global(svg:last-child) { margin-left: auto; }
	@media(max-width:1150px) { .stats { gap: .75rem; } .stats :global([data-slot=card]) { --card-spacing: .9rem; } }
	@media(max-width:800px), (min-width:991px) and (max-width:1070px) { .stats { grid-template-columns: repeat(2, minmax(0,1fr)); } }
	@media(max-width:750px) { .columns { grid-template-columns: minmax(0,1fr); } .overview { gap: 1rem; } }
</style>
