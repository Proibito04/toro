<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { MonitorPlay, ArrowLeft, CircleDot, MousePointer2, Pause, Play, Square, RefreshCw, X, Check } from '@lucide/svelte';
	import { Button } from '../components/ui/button/index.js';
	import { Badge } from '../components/ui/badge/index.js';
	import { Skeleton } from '../components/ui/skeleton/index.js';
	import * as Alert from '../components/ui/alert/index.js';
	import { api, date, href, humanize, message } from '../api.js';
	import { type Dashboard, supervision } from '../data.svelte.js';
	import RunChecklist from '../automation/builder/RunChecklist.svelte';
	import Screen from './Screen.svelte';
	import type { Demo, Detail, Login, Handoff, Movement, ScreenMode } from './types.js';

	let { data, id, checklist = false }: { data:Dashboard; id:string; /** Whether this run follows a checklist. */ checklist?:boolean } = $props();
	let path = $derived(supervision + '/' + encodeURIComponent(id));
	let taskPath = $derived('/api/browser-tasks/' + encodeURIComponent(id));
	let detail = $state.raw<Detail>();
	let demo = $state.raw<Demo|null>(null);
	let login = $state.raw<Login>();
	let handoff = $state.raw<Handoff>();
	let busy = $state(false);
	let error = $state('');
	let status = $state('');
	let view = $state(true);
	let reviewed = $state('');
	let mode = $derived.by((): ScreenMode | undefined => {
		if (!detail) return;
		if (login) return 'login';
		if (handoff?.screen) return 'task';
		if (detail.control.mine && detail.control.state === 'owner') return 'control';
		if (detail.allowed.includes('watch')) return demo ? 'teach' : 'watch';
	});
	let origin = $derived(login?.origin ?? handoff?.screen?.origin ?? detail?.page?.origin ?? detail?.sessions.at(-1)?.origin ?? '');
	let privateView = $derived(mode === 'login' || mode === 'task');
	let reviewKey = $derived([mode, origin, handoff?.revision].join('/'));
	let visible = $derived(mode && origin && view && (!privateView || reviewed === reviewKey));
	const controls = {
		pause: ['Pause',Pause], resume:['Resume',Play], takeover:['Take control',MousePointer2],
		return:['Return to Toro',Check], retry:['Retry',RefreshCw], cancel:['Cancel run',X]
	} as const;
	const owner = (op:string, input?:object) => api<{demo:Demo|null}>('/api/browser-owner','POST',{op,runId:id,input});
	let request = 0;
	async function refresh() {
		if (busy) return;
		const token = ++request;
		try {
			const run = await api<Detail>(path);
			const need = run.need?.kind;
			const nextLogin = need === 'login' && !run.task
				? (await api<{items:Login[]}>('/accessi/api/requests')).items.find(item => item.runId === id) : undefined;
			const nextTask = run.task && need && ['login','takeover','payment'].includes(need) ? await api<Handoff>(taskPath) : undefined;
			const nextDemo = need === 'teach' ? (await owner('demo')).demo : null;
			if (token !== request) return;
			detail = run;
			login = nextLogin;
			handoff = nextTask;
			demo = nextDemo;
			error = '';
		} catch(e) { if (token === request) error = message(e); }
	}
	$effect(() => { if (data.tick) void untrack(refresh); });
	onMount(() => {
		if (!data.tick) void refresh();
		const check = setInterval(() => { if (!document.hidden && !detail?.result) void refresh(); }, 4000);
		return () => { request++; clearInterval(check); };
	});
	async function act(work: () => Promise<void>) {
		if (busy) return;
		request++;
		busy = true;
		status = '';
		try { await work(); }
		catch(e) { status = message(e); }
		finally { busy = false; void refresh(); void data.refresh(); }
	}
	async function control(action: string) {
		if (!detail || (action === 'cancel' && !confirm('Cancel this run?'))) return;
		const revision = detail.revision;
		await act(async () => {
			await api(path + '/control','POST',{action,revision});
			if (action === 'takeover' || action === 'resume') view = true;
		});
	}
	function returnTask() {
		if (!handoff) return;
		const revision = handoff.revision;
		void act(async () => {
			await api(taskPath + '/respond','POST',{action:'returned',revision,input:{}});
			reviewed = '';
		});
	}
	async function teach(input: Movement | {action:string;ref?:string}) {
		if (!demo || busy) return;
		const revision = demo.revision;
		if (input.action === 'move' || input.action === 'scroll') {
			try { await owner('teach',{...input,revision}); }
			catch(e) { if (demo?.revision === revision && !busy) status = message(e); }
			return;
		}
		if (input.action === 'discard' && !confirm('Discard this demonstration?')) return;
		await act(async () => {
			demo = (await owner('teach',{...input,revision})).demo;
			if (demo?.missed) status = 'That click was not recorded. Choose an available action for the requested item.';
			if (input.action === 'start') view = true;
		});
	}
</script>

<div class="stack">
	<div class="between">
		<Button variant="ghost" href={href('runs')}><ArrowLeft data-icon="inline-start" />All activity</Button>
		<Button variant="outline" onclick={refresh}><RefreshCw data-icon="inline-start" />Refresh</Button>
	</div>
	{#if error}<Alert.Root variant="destructive"><Alert.Description>{error}</Alert.Description></Alert.Root>{/if}
	{#if detail}
		<div class="between">
			<div class="stack gap-1">
				<div class="row"><h2>{detail.goal}</h2><Badge variant="secondary">{humanize(detail.need?.kind ?? detail.result?.outcome ?? detail.state)}</Badge></div>
				<p class="text-sm muted">{detail.summary}</p>
			</div>
			<div class="row">
				{#each Object.entries(controls) as [action, [label, Icon]] (action)}
					<!-- The checklist has its own pause and cancel, which stop between steps. -->
					{#if detail.allowed.includes(action) && !(checklist && (action === 'pause' || action === 'cancel'))}
						<Button variant={action === 'cancel' ? 'destructive' : 'outline'} size="sm" disabled={busy} onclick={() => control(action)}>
							<Icon data-icon="inline-start" />{label}
						</Button>
					{/if}
				{/each}
			</div>
		</div>
		{#if status}<Alert.Root variant="destructive"><Alert.Description>{status}</Alert.Description></Alert.Root>{/if}
		{#if privateView && !visible}
			<section class="panel stack">
				<h2>{login ? 'Sign in to the portal' : handoff?.pending?.question}</h2>
				<p>{login?.maskedAccount ?? ''} <code>{origin}</code></p>
				<p class="muted text-sm">Check this address before taking control. Only open this page on a private screen.</p>
				<div class="row">
					<Button onclick={() => { reviewed = reviewKey; view = true; }}><MonitorPlay data-icon="inline-start" />Open browser</Button>
					{#if login}<Button variant="destructive" disabled={busy} onclick={() => {
						if (confirm('Cancel this portal sign-in and send the run to review?')) void act(() => api('/accessi/api/requests/' + encodeURIComponent(id) + '/cancel','POST',{confirmed:true}));
					}}>Cancel sign-in</Button>{/if}
				</div>
			</section>
		{:else if handoff && !handoff.screen && handoff.pending?.actions.includes('returned')}
			<div class="between notice">
				The previous browser session ended. Ask Toro to check the site and continue.
				<Button disabled={busy} onclick={returnTask}>Check site again</Button>
			</div>
		{:else if mode && !visible}
			<div><Button onclick={() => view = true}><MonitorPlay data-icon="inline-start" />Open browser</Button></div>
		{:else if !mode && detail.browser && !detail.result}
			<div class="notice">{detail.need?.label || detail.control.label || 'The browser will appear here when the run has a page available.'}</div>
		{/if}
		<div class={["body", {split:visible}]}>
			{#if visible && mode}
				{#key mode + origin}
					<Screen {id} {origin} {mode} revision={handoff?.revision ?? detail.revision} recording={demo?.phase === 'recording' && !busy}
						{teach} {refresh} close={() => { view = false; reviewed = ''; }} />
				{/key}
			{/if}
			<div class="stack">
				{#if demo}
					<section class="panel stack">
						<div class="between">
							<h2>Teach Toro</h2><Badge variant="secondary"><CircleDot />{humanize(demo.phase)}</Badge>
						</div>
						<p class="muted text-sm">
							{#if demo.phase === 'review'}Check the steps before downloading. You can review the new procedure after validation.
							{:else if demo.phase === 'recording'}Click the site controls to show Toro how to complete the step. Select its download, then review the steps.
							{:else}Start recording to teach by clicking in the remote browser. Toro saves verified actions without storing keyboard input or video.{/if}
						</p>
						{#if demo.steps.length || demo.selected}
							<ol class="list-decimal pl-5 text-sm">
								{#each demo.steps as step,i (i)}<li>{step}</li>{/each}
								{#if demo.selected}<li>Download · {demo.selected.name}</li>{/if}
							</ol>
						{/if}
						<div class="row">
							{#if ['ready','paused'].includes(demo.phase)}
								<Button disabled={busy} onclick={() => teach({action:'start'})}><Play data-icon="inline-start" />{demo.phase === 'paused' ? 'Resume recording' : 'Start recording'}</Button>
							{:else if demo.phase === 'recording'}
								<Button disabled={busy} variant="outline" onclick={() => teach({action:'pause'})}><Pause data-icon="inline-start" />Pause recording</Button>
							{/if}
							{#if demo.phase === 'review'}
								<Button disabled={busy} onclick={() => teach({action:'confirm'})}>Confirm download</Button>
							{:else if demo.selected}
								<Button disabled={busy} onclick={() => teach({action:'stop'})}><Square data-icon="inline-start" />Review steps</Button>
							{/if}
							<Button disabled={busy} variant="outline" onclick={() => teach({action:'return'})}>Return to Toro</Button>
							<Button disabled={busy} variant="destructive" onclick={() => teach({action:'discard'})}>Discard</Button>
						</div>
						{#if demo.choices.length}
							<details><summary>Available actions ({demo.choices.length})</summary>
								<div class="row mt-3">{#each demo.choices as c (c.ref)}
									<Button disabled={busy} variant="secondary" onclick={() => teach({action:'select',ref:c.ref})}>{c.name}</Button>
								{/each}</div>
							</details>
						{/if}
					</section>
				{:else if visible && privateView}
					<div class="panel stack">
						<h2>{login ? 'Portal sign-in' : handoff?.pending?.question}</h2>
						<p class="muted text-sm">Click the page to type. Press Escape to return to the dashboard. {login ? 'Toro will check the account and continue automatically.' : 'Return control once you are finished.'}</p>
						{#if handoff}
							<Button disabled={busy} onclick={returnTask}>Return to Toro</Button>
						{/if}
					</div>
				{/if}
				<div class="panel stack">
					<h2>Run details</h2>
					<div class="facts">
						<span>Started</span><strong>{date(detail.createdAt)}</strong>
						<span>Current step</span><strong>{detail.step?.label ?? '—'}</strong>
						<span>Attempts</span><strong>{detail.attempts}</strong>
						<span>Mode</span><strong>{humanize(detail.mode)}</strong>
						{#if detail.browser}<span>Browser</span><strong>{humanize(detail.health.browser)}</strong>{/if}
					</div>
					{#if detail.activity.reason}<p class="text-sm">{detail.activity.reason}</p>{/if}
					{#if detail.activity.advice && !demo}<p class="text-sm muted">{detail.activity.advice}</p>{/if}
					<div class="row">
						{#if detail.task}
							<Button href={href('tasks',id)} variant="outline">Review task</Button>
						{:else}
							<Button href={href('automations',detail.automationId)} variant="outline">Automation</Button>
							{#if data.info?.learning}<Button href={href('procedures',detail.automationId)} variant="outline">Procedures</Button>{/if}
							{#if detail.need?.kind === 'approval'}<Button href={href('approvals')}>Approvals</Button>{/if}
						{/if}
					</div>
					{#if detail.budget && detail.budget !== 'unknown'}
						<details><summary>Usage</summary>
							{#each detail.budget.items as item (item.label)}<p class="between text-sm">{item.label}<code>{item.used ?? '—'} / {item.limit ?? '—'}</code></p>{/each}
						</details>
					{/if}
					{#if detail.sessions.length}
						<details><summary>Browser sessions</summary>
							{#each detail.sessions as session (session.id)}
								<div class="record text-sm"><strong>{session.origin}</strong> · {session.phase}
									{#each session.tabs as tab (tab.id)}<p>{tab.label ?? tab.origin ?? 'Tab'} {tab.acting ? ' · Active' : ''}</p>{/each}
								</div>
							{/each}
						</details>
					{/if}
				</div>
			</div>
		</div>
		{#if checklist}<section class="panel"><RunChecklist runId={id} onChange={refresh} /></section>{/if}
		<div class="panel">
			<h2>Timeline</h2>
			{#each [...detail.timeline].reverse() as entry (entry.seq)}
				<div class="record between text-sm"><div>{entry.text} <span class="muted">· {entry.actor} {entry.outcome ?? ''}</span></div><code>{date(entry.at)}</code></div>
			{:else}<p class="empty">No events yet</p>{/each}
		</div>
	{:else if !error}<Skeleton class="h-52" />{/if}
</div>
<style>
	.body { display: grid; align-items: start; gap: 1rem; }
	.split { grid-template-columns: minmax(0, 1.15fr) minmax(17rem, 1fr); }
	.facts { display: grid; grid-template-columns: auto 1fr; gap: .45rem 1rem; font-size: .88rem; }
	.facts strong { text-align: right; font-weight: 500; }
	.facts span { color: var(--muted-foreground); }
	summary { font-size: .9rem; font-weight: 500; }
	@media(max-width: 760px) { .split { grid-template-columns: minmax(0,1fr); } }
</style>
