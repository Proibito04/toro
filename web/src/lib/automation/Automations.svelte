<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { ArrowLeft, ArrowRight, CalendarClock, FileText, Mail, MonitorPlay, Pencil, Play, Plus, RefreshCw } from '@lucide/svelte';
	import { api, go, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { active, asDate, automationsPath, Request, title } from './shared.svelte';
	import { handlerNames, statusOf, triggerNames, type Attempt, type Automation, type Inspection, type Run } from './definitions';
	import AutomationBuilder from './builder/AutomationBuilder.svelte';
	import { isDraftId, listDrafts, openBuilder, startBuilder, versionsPath, type Builder } from './builder/builder.svelte';
	import { complete } from './builder/definition';
	import Drafts from './builder/Drafts.svelte';
	import RunChecklist from './builder/RunChecklist.svelte';
	import { describeTrigger } from './builder/schedule';
	import StartAutomation from './builder/StartAutomation.svelte';
	import type { Json, Version, WorkflowTrigger } from './builder/types';
	import WorkflowDetails from './builder/WorkflowDetails.svelte';
	import Confirm from './Confirm.svelte';
	import Editor from './Editor.svelte';
	import Feedback from './Feedback.svelte';
	import PageList from './PageList.svelte';
	import Values from './Values.svelte';

	let { focusId }: { focusId?: string } = $props();
	const request = new Request();
	let items = $state.raw<Automation[]>([]);
	let inspection = $state.raw<Inspection>();
	let config = $derived(inspection?.automation);
	let runs = $state.raw<Run[]>([]);
	let details = $state.raw<{ run: Run; attempts: Attempt[] }>();
	let versions = $state.raw<Version[]>([]);
	let query = $state('');
	let status = $state('');
	let editing = $state(false);
	let creating = $derived(focusId === 'new');
	let starting = $derived(focusId === 'create');
	let drafting = $derived(isDraftId(focusId));
	let builder = $state.raw<Builder>();
	let withAssistant = $state(false);
	let path = $derived(automationsPath + '/' + encodeURIComponent(focusId ?? ''));
	let filtered = $derived(items.filter(item => (!status || statusOf(item) === status) &&
		[item.name, item.handler, item.id, triggerNames[item.trigger.kind]].join(' ').toLowerCase().includes(query.trim().toLowerCase())
	));
	const runPath = (id: string) => automationsPath + '/runs/' + encodeURIComponent(id);
	/** A checklist opens the browser only if the revision this run follows has a browser step. */
	const usesBrowser = (run: Run) => config?.handler === 'workflow'
		? versions.find(version => version.revision === run.revision)?.definition.checklist.some(step => step.action.startsWith('browser.'))
		: config?.handler !== 'heartbeat';

	async function load() {
		if (!focusId) {
			items = await api<Automation[]>(automationsPath);
			return;
		}
		if (drafting) {
			builder = await openBuilder(focusId);
			return;
		}
		[inspection, runs] = await Promise.all([api<Inspection>(path), api<Run[]>(path + '/history')]);
		if (details) details = await api(runPath(details.run.id));
	}
	const refresh = () => request.run(load);
	onMount(() => {
		if (!creating && !starting) void refresh();
	});

	function build(next: Builder, chat = false) {
		withAssistant = chat;
		builder = next;
		window.scrollTo(0, 0);
	}
	/** Continues the draft of this automation if there is one, so two edits do not compete. */
	const editWorkflow = () => request.run(async () => {
		const draft = (await listDrafts()).find(item => item.automationId === focusId);
		if (draft) return go('automations', draft.id);
		const [current] = await api<Version[]>(versionsPath(focusId!));
		build(startBuilder({ automationId: focusId, definition: complete(current.definition as unknown as Json) }));
	});
	async function leave() {
		if (!builder) return;
		if (builder.dirty && !builder.gone && !builder.conflict) await builder.save();
		const { id, automationId } = builder;
		const target = automationId ? href('automations', automationId) : id || drafting ? href('automations') : href('automations', 'create');
		if (location.hash === target) {
			builder = undefined;
			await tick();
			if (!starting) void refresh();
		} else location.hash = target;
	}

	function change(action: 'resume' | 'pause' | 'retire' | 'run' | 'preview') {
		if (!inspection) return;
		const { review } = inspection;
		void request.run(async () => {
			const launch = action === 'run' || action === 'preview';
			const result = await api<Run | Automation>(path + '/' + action, 'POST',
				action === 'run' || action === 'resume' ? review : { revision: review.revision },
				launch ? { 'Idempotency-Key': crypto.randomUUID() } : undefined
			);
			if (launch) details = await api(runPath(result.id));
			await load();
			request.message = launch ? 'Run submitted. Open the run to follow its progress.' : 'Automation updated.';
		});
	}

	function mutateRun(run: Run, action: 'cancel' | 'retry' | 'sent' | 'not_sent') {
		if (!inspection) return;
		const { review, automation } = inspection;
		void request.run(async () => {
			const endpoint = action === 'sent' || action === 'not_sent' ? 'reconcile' : action;
			const body = endpoint === 'reconcile' ? { verified: true, decision: action }
				: action === 'retry' ? { ...review, automationId: automation.id } : {};
			await api(runPath(run.id) + '/' + endpoint, 'POST', body);
			await load();
			request.message = 'Run updated.';
		});
	}
</script>

{#snippet definition(item: Automation, review: Inspection['review'])}
	<Values values={{
		revision: review.revision,
		action: (handlerNames[item.handler] ?? title(item.handler)) + ' · v' + item.version,
		mode: title(review.mode),
		trigger: { ...item.trigger, kind: triggerNames[item.trigger.kind] },
		...(review.next.length && { nextOccurrences: review.next.map(at => asDate(at)) })
	}} />
	{#if review.next.length}<p class="a-meta">Dates shown in your local time zone.</p>{/if}
{/snippet}

{#snippet attempts(run: Run, attempts: Attempt[], item: Automation)}
	<div class="a-inset stack mt-3">
		<div class="between">
			<h3>Revision {run.revision} · {title(run.status)}</h3>
			<Button variant="outline" href={href('runs', run.id)}>Open run <ArrowRight data-icon="inline-end" /></Button>
		</div>
		{#each attempts as attempt (attempt.number)}
			<div>
				<p>Attempt {attempt.number} · {title(attempt.outcome || 'in_progress')}</p>
				<p class="a-meta">{asDate(attempt.startedAt)} – {asDate(attempt.finishedAt)} · {title(attempt.result || '—')}</p>
			</div>
		{:else}
			<p class="muted text-sm">No attempts recorded yet.</p>
		{/each}
		{#if item.handler === 'workflow'}
			<RunChecklist runId={run.id} onChange={refresh} />
		{/if}
		<div class="a-actions">
			{#if item.handler === 'browser_task'}
				<Button href={href('tasks', run.id)}>Task details</Button>
			{/if}
			{#if item.handler !== 'workflow' && active(run.status)}
				<Confirm variant="destructive" label="Cancel run" disabled={request.busy} confirm={() => mutateRun(run, 'cancel')}
					description="Stop this run. Actions that have already started may still complete." />
			{/if}
			{#if ['failed', 'review'].includes(run.status) && !run.preview && item.enabled && !item.retired && run.revision === item.revision && inspection}
				<Confirm label="Retry run" disabled={request.busy} confirm={() => mutateRun(run, 'retry')}
					description="Retry this run using the reviewed configuration.">
					{@render definition(item, inspection.review)}
				</Confirm>
			{/if}
		</div>
		{#if item.handler !== 'workflow' && run.status === 'uncertain'}
			<p>Toro could not confirm the last action. Check the destination yourself, such as the conversation, the calendar or the reminder list. If you have any doubt, leave this run unresolved. Your answer is final and repeats nothing.</p>
			<div class="a-actions">
				<Confirm label="Confirm completed" description="I checked the destination. The message was delivered or the change was made." disabled={request.busy} confirm={() => mutateRun(run, 'sent')} />
				<Confirm label="Confirm not completed" description="I checked the destination. No message was delivered and nothing changed." disabled={request.busy} confirm={() => mutateRun(run, 'not_sent')} />
			</div>
		{/if}
	</div>
{/snippet}

{#if builder}
	<AutomationBuilder {builder} chat={withAssistant} close={leave} />
{:else if starting}
	<StartAutomation open={build} />
{:else if creating || editing}
	<Editor existing={config} cancel={() => {
		if (editing) editing = false;
		else go('automations');
	}} saved={() => { editing = false; void refresh(); }} />
{:else}
	<div class="stack">
		<div class="between">
			{#if focusId}
				<Button variant="ghost" href={href('automations')}><ArrowLeft data-icon="inline-start" /> All automations</Button>
			{:else}
				<Button href={href('automations', 'create')}><Plus data-icon="inline-start" /> New automation</Button>
			{/if}
			<Button variant="outline" disabled={request.busy} onclick={refresh}><RefreshCw data-icon="inline-start" /> Refresh</Button>
		</div>
		<Feedback state={request} hint={drafting ? 'This draft may have been approved or discarded on another device.' : 'Check that automations are enabled on this Toro server.'} />
		{#if config && inspection}
			<section class="panel stack">
				<div class="between">
					<div class="row"><h2>{config.name}</h2><Badge variant="secondary">{statusOf(config)}</Badge></div>
					{#if !config.retired && config.handler !== 'browser_task'}
						<Button variant="outline" disabled={request.busy} onclick={() => { if (config.handler === 'workflow') void editWorkflow(); else editing = true; }}><Pencil data-icon="inline-start" /> Edit</Button>
					{/if}
				</div>
				{#if config.handler === 'workflow'}
					<WorkflowDetails automation={config} edit={build} bind:versions />
					{#if inspection.review.next.length && config.enabled}<p class="a-meta">Next run · {asDate(inspection.review.next[0])}, your local time</p>{/if}
				{:else}{@render definition(config, inspection.review)}{/if}
				{#if inspection.warning}
					<Alert.Root><Alert.Title>Activation unavailable</Alert.Title><Alert.Description>{inspection.warning}</Alert.Description></Alert.Root>
				{/if}
				{#if !config.retired}
					<div class="a-actions">
						{#if !config.enabled}
							<Confirm label="Enable automation" variant="default" disabled={!!inspection.warning || request.busy} confirm={() => change('resume')}
								description="Activate this revision with the trigger and mode shown below.">
								{@render definition(config, inspection.review)}
							</Confirm>
						{:else if config.handler !== 'browser_task' && config.mode === 'live'}
							<Confirm label="Run now" variant="default" disabled={request.busy} confirm={() => change('run')}
								description="Start one live run with the following settings.">
								{@render definition(config, inspection.review)}
							</Confirm>
						{/if}
						{#if config.handler !== 'browser_task'}
							<Button variant="outline" disabled={request.busy} onclick={() => change('preview')}><Play data-icon="inline-start" /> Preview</Button>
						{:else if config.enabled}
							<Button href={href('tasks', 'new')}>New task</Button>
						{/if}
						{#if config.enabled}
							<Button variant="outline" disabled={request.busy} onclick={() => change('pause')}>Pause</Button>
						{/if}
						<Confirm label="Retire" variant="destructive" disabled={request.busy} confirm={() => change('retire')}
							description="Retire this automation permanently. You can still inspect its run history." />
					</div>
				{/if}
			</section>
			{#if config.handler === 'workflow'}<Drafts automationId={config.id} />{/if}
			<section class="panel stack">
				<div class="between">
					<h2>Run history</h2>
					{#if runs.length === 20}<span class="a-meta">Latest 20 runs</span>{/if}
				</div>
				<PageList items={runs} keyOf={r => r.id} empty="No runs yet" hint="Start a preview to test this configuration.">
					{#snippet row(run)}
						<div class="record">
							<div class="a-row">
								<div class="a-info">
									<strong>{run.preview ? 'Preview' : 'Live'} · {asDate(run.createdAt)}</strong>
									<span class="a-meta">{run.id} · {title(run.result || run.step || 'queued')}</span>
								</div>
								<Badge variant="secondary">{title(run.status)}</Badge>
								{#if active(run.status) && !run.preview && usesBrowser(run)}
									<Button href={href('runs', run.id)} variant="outline" size="sm"><MonitorPlay data-icon="inline-start" /> Browser</Button>
								{/if}
								<Button variant="outline" size="sm" disabled={request.busy} aria-expanded={details?.run.id === run.id}
									onclick={() => request.run(async () => {
										details = details?.run.id === run.id ? undefined : await api(runPath(run.id));
									})}>{details?.run.id === run.id ? 'Hide' : 'Details'}</Button>
							</div>
							{#if details?.run.id === run.id && config}
								{@render attempts(details.run, details.attempts, config)}
							{/if}
						</div>
					{/snippet}
				</PageList>
			</section>
		{:else if !focusId && request.loaded}
			<Drafts />
			<section class="panel stack">
				<div class="a-filters">
					<Input type="search" bind:value={query} aria-label="Search automations" placeholder="Search automations…" />
					<Select.Root aria-label="Filter by status" bind:value={status}>
						<Select.Option value="">All statuses</Select.Option>
						{#each ['Enabled', 'Paused', 'Retired'] as option (option)}
							<Select.Option value={option}>{option}</Select.Option>
						{/each}
					</Select.Root>
				</div>
				{#key query + '/' + status}
					<PageList items={filtered} keyOf={a => a.id} empty={items.length ? 'No matching automations' : 'No automations yet'}
						hint={items.length ? 'Try another search or filter.' : 'Describe an outcome to the assistant, build a checklist yourself, or start from an example.'}>
						{#snippet row(item)}
							<div class="record a-row">
								<div class="a-icon">
									{#if item.trigger.kind === 'cron'}<CalendarClock />{:else if item.trigger.account}<Mail />{:else}<FileText />{/if}
								</div>
								<div class="a-info">
									<a href={href('automations', item.id)}>{item.name}</a>
									<p class="a-meta">{handlerNames[item.handler] ?? title(item.handler)} · {item.handler === 'workflow' ? describeTrigger(item.trigger as WorkflowTrigger) : triggerNames[item.trigger.kind]} · {title(item.mode)}</p>
									{#if item.enabled && item.nextAt}<p class="a-meta">Next run · {asDate(item.nextAt)}</p>{/if}
								</div>
								<Badge variant={item.enabled ? 'default' : 'secondary'}>{statusOf(item)}</Badge>
								<Button aria-label={'Inspect ' + item.name} href={href('automations', item.id)} variant="ghost" size="icon-sm"><ArrowRight /></Button>
							</div>
						{/snippet}
					</PageList>
				{/key}
			</section>
		{/if}
	</div>
{/if}
