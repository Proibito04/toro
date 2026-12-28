<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, ArrowUpRight, CircleCheck, MonitorPlay, Timer, X } from '@lucide/svelte';
	import { Button } from '../components/ui/button/index.js';
	import { Input } from '../components/ui/input/index.js';
	import * as Tabs from '../components/ui/tabs/index.js';
	import { Badge } from '../components/ui/badge/index.js';
	import * as Alert from '../components/ui/alert/index.js';
	import { api, date, href, humanize, message } from '../api.js';
	import type { Dashboard } from '../data.svelte.js';
	import { checklistPath } from '../automation/builder/builder.svelte.js';
	import RunChecklist from '../automation/builder/RunChecklist.svelte';
	import Paged from '../personal/Paged.svelte';
	import Run from './Run.svelte';

	let { data, focusId, compact = false }: { data:Dashboard; focusId?:string; compact?:boolean } = $props();
	let filter = $state('all');
	let query = $state('');
	let error = $state('');
	let items = $derived([
		...data.runs.map(r => ({id:r.id,title:r.goal,active:!r.result,browser:r.browser,step:r.step?.label ?? r.mode,status:r.need?.kind ?? r.result?.outcome ?? r.state,updated:Date.parse(r.updatedAt)})),
		...data.jobs.map(j => ({id:j.id,title:j.title,active:['queued','running'].includes(j.status),browser:false,step:j.phase,status:j.status,updated:j.updatedAt}))
	].sort((a,b) => Number(b.active)-Number(a.active) || b.updated-a.updated));
	let filtered = $derived(items.filter(i => (filter === 'all' || (filter === 'active') === i.active) &&
		(i.title + ' ' + i.status + ' ' + i.id).toLowerCase().includes(query.toLowerCase())));
	let job = $derived(data.jobs.find(j => j.id === focusId));
	/** A checklist can be followed without the private connection that a live browser needs. */
	let checklist = $state(false);
	onMount(() => {
		if (!focusId || job || !data.info?.checklists || data.runs.some(run => run.id === focusId && run.task)) return;
		api(checklistPath(focusId) + '/checklist').then(() => checklist = true, () => {});
	});
	async function cancel() {
		if (!job || !confirm('Cancel this job?')) return;
		try { await api('/api/jobs/' + encodeURIComponent(job.id) + '/cancel','POST',{}); await data.refresh(); }
		catch (e) { error = message(e); }
	}
</script>

{#snippet row(item:typeof items[number])}
	<a class="entry" href={href('runs',item.id)}>
		<span class={["icon", {live:item.active}]}>
			{#if item.browser}<MonitorPlay size={18}/>{:else if item.active}<Timer size={18}/>{:else}<CircleCheck size={18}/>{/if}
		</span>
		<div class="copy">
			<strong class="truncate">{item.title}</strong>
			<p class="muted truncate">{item.step} · {date(item.updated)}</p>
		</div>
		<Badge variant={item.active ? 'secondary' : 'outline'}>{humanize(item.status)}</Badge>
		{#if !compact && item.browser && item.active}<span class="open">Open browser</span>{/if}
		<ArrowUpRight size={16} />
	</a>
{/snippet}

{#if compact}
	{#each items.slice(0,5) as item (item.id)}{@render row(item)}
	{:else}
		<div class="idle">
			<MonitorPlay size={26} />
			<div><strong>No activity yet</strong><p class="muted text-sm">Jobs and browser runs will appear here.</p></div>
		</div>
	{/each}
{:else if job}
	<div class="stack">
		<div><Button variant="ghost" href={href('runs')}><ArrowLeft data-icon="inline-start" />All activity</Button></div>
		<div class="panel stack">
			<div class="between"><h2>{job.title}</h2><Badge variant="secondary">{humanize(job.status)}</Badge></div>
			<p>{job.summary || job.phase}</p>
			{#if job.error || error}<p class="error">{error || job.error}</p>{/if}
			<div class="row">
				{#if job.canCancel}<Button variant="destructive" onclick={cancel}><X data-icon="inline-start" />Cancel job</Button>{/if}
				{#if job.meta?.sessionId}<Button href={href('codex',job.meta.sessionId)}>Open session</Button>{/if}
				{#if job.meta?.conversationId}<Button href={href('conversations',job.meta.conversationId)}>Conversation</Button>{/if}
			</div>
			{#each job.steps as step,i (i)}
				<div class="record"><div class="between"><strong>{step.label}</strong><span>{step.status} · {date(step.startedAt)}</span></div><p>{step.detail ?? ''}</p></div>
			{/each}
		</div>
	</div>
{:else if focusId && data.canView}
	<Run {data} id={focusId} {checklist} />
{:else if focusId && checklist}
	<div class="stack">
		<div><Button variant="ghost" href={href('runs')}><ArrowLeft data-icon="inline-start" />All activity</Button></div>
		<section class="panel"><RunChecklist runId={focusId} /></section>
	</div>
{:else}
	<div class="stack">
		{#if data.liveError}<Alert.Root variant="destructive"><Alert.Description>{data.liveError}</Alert.Description></Alert.Root>{/if}
		{#if data.info?.supervision && !data.canView && data.info.privateOrigin}
			<div class="between notice">Browser runs require private HTTPS.<Button href={data.info.privateOrigin + '/' + href('runs',focusId)}>Open private dashboard</Button></div>
		{:else if focusId && !data.busy}<p class="notice">This job is no longer in recent activity.</p>{/if}
		<section class="panel">
			<div class="between mb-3">
				<Tabs.Root bind:value={filter}>
					<Tabs.List aria-label="Activity filter">
						<Tabs.Trigger value="all">All activity</Tabs.Trigger><Tabs.Trigger value="active">Active</Tabs.Trigger><Tabs.Trigger value="history">History</Tabs.Trigger>
					</Tabs.List>
				</Tabs.Root>
				<Input type="search" bind:value={query} aria-label="Search activity" placeholder="Search activity…" class="max-w-64" />
			</div>
			{#key filter + query}<Paged items={filtered} {row} empty="No matching activity." />{/key}
		</section>
	</div>
{/if}
<style>
	.entry, .idle { display: flex; align-items: center; gap: .85rem; padding: 1rem 0; font-size: .9rem; }
	.entry + .entry { border-top: 1px solid var(--border); }
	.entry:hover strong { text-decoration: underline; text-underline-offset: .2rem; }
	.entry p { font-size: .8rem; margin-top: .18rem; }
	.copy { flex: 1; min-width: 0; }
	.copy strong { display: block; font-weight: 600; }
	.icon { padding: .6rem; border-radius: .65rem; background: var(--muted); color: var(--muted-foreground); }
	.live { background: var(--secondary); color: var(--secondary-foreground); }
	.open { font-size: .82rem; font-weight: 500; }
	.idle { padding: 2rem 0; }
	@media(max-width:620px) { .open,.icon { display:none; } .entry { gap: .4rem; } }
</style>
