<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, RefreshCw } from '@lucide/svelte';
	import { href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { asDate, Request, title, visible } from './shared.svelte';
	import { command, type Change, type Metrics, type Preview, type Version, type Workflow } from './procedures';
	import Confirm from './Confirm.svelte';
	import Feedback from './Feedback.svelte';
	import PageList from './PageList.svelte';

	let { workflowId }: { workflowId: string } = $props();
	const request = new Request();
	let workflow = $state.raw<Workflow & { versions: Version[] }>();
	let metrics = $state.raw<Metrics>();
	let showMetrics = $state(false);
	let preview = $state.raw<{ versionId: string; result: Preview }>();
	let source = $state('');
	let editing = $state('');
	let candidates = $derived(workflow?.versions.filter(v => ['candidate', 'stale'].includes(v.status)) ?? []);
	let versions = $derived(workflow?.versions.filter(v => !['candidate', 'stale'].includes(v.status)) ?? []);

	async function load() {
		workflow = await command('inspect', { workflowId });
		if (showMetrics) [metrics] = await command<Metrics[]>('metrics', { workflowId });
	}
	const refresh = () => request.run(load);
	onMount(() => { void refresh(); });

	function update(action: string, input: Record<string, unknown> = { workflowId }) {
		void request.run(async () => {
			const result = await command<{ activated?: boolean }>(action, input);
			preview = undefined;
			editing = source = '';
			await load();
			if (result.activated === false) request.error = 'This version is out of date. Review the current version before trying again.';
			else request.message = 'Procedure updated.';
		});
	}
	function inspect(versionId: string) {
		void request.run(async () => {
			preview = { versionId, result: await command('preview', { versionId }) };
		});
	}
	function openEditor(versionId: string) {
		void request.run(async () => {
			const result = await command<{ definition: unknown }>('inspect', { versionId });
			source = JSON.stringify(result.definition, null, 2);
			editing = versionId;
		});
	}
	function propose() {
		try {
			const definition = JSON.parse(source);
			update('propose', { workflowId, definition });
		} catch {
			request.error = 'Enter a valid JSON definition.';
		}
	}
</script>

{#snippet changes(list: Change[])}
	{#each list as c, index (index)}
		<div class="a-inset">
			<p class="a-meta">{title(c.step)} · {title(c.kind)}</p>
			<p>{visible(c.from ?? '—')} → {visible(c.to ?? '—')}</p>
		</div>
	{:else}
		<p class="muted text-sm">No differences from the previous version.</p>
	{/each}
{/snippet}

{#snippet version(v: Version)}
	<div class="stack">
		<div class="a-meta">
			<Badge variant="secondary">{title(v.source)}</Badge>
			<span>{asDate(v.createdAt)}</span>
			<span>{v.validation.passed ? 'Validation passed' : 'Validation failed'}</span>
		</div>
		{@render changes(v.changes)}
		<details>
			<summary>Validation checks</summary>
			{#each v.validation.checks as check (check.name)}
				<p class="text-sm">{title(check.name)} · {check.passed ? 'Passed' : 'Failed'}</p>
			{/each}
		</details>
		{#if v.validation.compatible === false}
			<p class="error">This version fails on the previous portal layout.</p>
		{/if}
		<div class="a-actions">
			<Button variant="outline" disabled={request.busy} onclick={() => inspect(v.id)}>Local preview</Button>
			<Button variant="outline" disabled={request.busy} onclick={() => openEditor(v.id)}>View definition</Button>
		</div>
		{#if preview?.versionId === v.id}
			<div class="a-inset">
				<h3>Preview on saved pages</h3>
				{#each preview.result.steps as step, i (i)}
					<p>{i + 1}. {title(step.action)} · {visible(step.target || 'Bill history')}</p>
				{/each}
				<p>{preview.result.stopped ? 'Stopped · ' + title(preview.result.stopped) : 'Document located'}</p>
			</div>
		{/if}
		{#if editing === v.id}
			<Field.Group>
				<Field.Field>
					<Field.Label for="definition">Procedure definition</Field.Label>
					<Textarea id="definition" rows={10} spellcheck={false} bind:value={source} />
					<Field.Description>Changes create a candidate for validation. Leave out personal data, URLs and credentials.</Field.Description>
				</Field.Field>
				<div class="a-actions">
					<Button onclick={propose} disabled={request.busy}>Propose version</Button>
					<Button variant="outline" onclick={() => editing = source = ''}>Close</Button>
				</div>
			</Field.Group>
		{/if}
		{#if v.status === 'candidate' || v.status === 'stale'}
			{#if v.status === 'stale'}<p>This candidate is out of date. Review the current steps before proposing a new version.</p>{/if}
			{#if v.status === 'candidate' && v.questions.length}<h3>Which bill should this version select?</h3>{/if}
			<div class="a-actions">
				{#if v.status === 'candidate' && v.questions.length}
					<Button variant="outline" disabled={request.busy} onclick={() => update('answer', { versionId: v.id, selection: 'latest' })}>Latest period</Button>
					<Button variant="outline" disabled={request.busy} onclick={() => update('answer', { versionId: v.id, selection: 'requested' })}>Requested bill</Button>
				{:else if v.status === 'candidate' && v.validation.passed}
					<Confirm label={'Activate version ' + v.number} disabled={request.busy} variant="default"
						description={v.validation.compatible === false ? 'Activate this version even though it fails on earlier portal pages?' : 'Use this validated version for future runs on this account.'}
						confirm={() => update('approve', { versionId: v.id, acceptIncompatible: v.validation.compatible === false })}>
						{@render changes(v.changes)}
					</Confirm>
				{/if}
				<Confirm label="Reject candidate" disabled={request.busy} description={'Reject version ' + v.number + ' and keep the current steps.'} variant="destructive"
					confirm={() => update('reject', { versionId: v.id })} />
			</div>
		{/if}
	</div>
{/snippet}

<div class="stack">
	<div class="between">
		<Button variant="ghost" href={href('procedures')}><ArrowLeft data-icon="inline-start" /> All procedures</Button>
		<Button variant="outline" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
	</div>
	<Feedback state={request} />
	{#if workflow}
		{const current = $derived(workflow)}
		<section class="panel stack">
			<div class="between">
				<h2>{title(current.provider)} · {current.maskedAccount}</h2>
				<Badge>{current.paused ? 'Paused' : current.active ? 'Version ' + current.active.number : 'Original steps'}</Badge>
			</div>
			<p class="a-meta">Last success · {asDate(current.lastSuccessAt)}</p>
			<div class="a-actions">
				<Button disabled={request.busy} variant="outline" onclick={() => update(current.paused ? 'resume' : 'pause')}>
					{current.paused ? 'Resume' : 'Pause'}
				</Button>
				<Button disabled={request.busy} variant="outline" onclick={() => update(current.recovery ? 'disable' : 'enable')}>
					{current.recovery ? 'Disable recovery' : 'Enable recovery'}
				</Button>
				<Confirm label={current.autoPromote ? 'Review every change' : 'Allow verified repairs'} disabled={request.busy}
					description={current.autoPromote ? 'Require your approval for all future changes.' : 'Let Toro activate validated control name repairs automatically. Other changes still need review.'}
					confirm={() => update('policy', { workflowId, autoPromote: !current.autoPromote })} />
				{#if current.pending}
					<Confirm label="Cancel learning" description="Clear the pending request for the next run." disabled={request.busy} confirm={() => update('cancel')} />
				{/if}
				{#if current.active}
					<Confirm label="Roll back" variant="destructive" disabled={request.busy}
						description="Restore the previous approved version or the original steps for future runs."
						confirm={() => update('rollback', { workflowId, versionId: current.active?.id })} />
				{/if}
				<Button disabled={request.busy} variant="outline" onclick={() => {
					if (showMetrics) showMetrics = false;
					else void request.run(async () => {
						[metrics] = await command<Metrics[]>('metrics', { workflowId });
						showMetrics = true;
					});
				}}>{showMetrics ? 'Hide metrics' : 'View metrics'}</Button>
			</div>
		</section>
		{#if showMetrics && metrics}
			<section class="panel stack">
				<h2>Verified runs · {metrics.succeeded} of {metrics.runs}</h2>
				{#if metrics.locators.length}
					<details>
						<summary>Controls and alternatives</summary>
						{#each metrics.locators as l, i (i)}
							<p>{title(l.step)} · {visible(l.target)} · {l.succeeded} verified · {l.missed} missed</p>
						{/each}
						{#each metrics.suggestions as s, i (i)}
							<p>For {title(s.step)}, try {visible(s.first)} first.</p>
						{/each}
					</details>
				{/if}
				<PageList items={metrics.recent} keyOf={r => r.runId} empty="No recent runs" size={5}>
					{#snippet row(r)}
						<div class="record a-row">
							<div class="a-info">
								<a href={href('runs', r.runId)}>{title(r.path)} · {r.version ? 'Version ' + r.version : 'Original'} · {title(r.outcome ?? 'in_progress')}</a>
								<p class="a-meta">{r.durationMs} ms · {r.modelCalls ?? '—'} calls · {r.tokens ?? '—'} tokens · {r.interventions} interventions</p>
								<p class="a-meta">Step {r.lastStep ?? '—'} · Alternative {r.alternative ?? '—'}</p>
								{#if r.failure}<p class="muted text-sm">{title(r.failure)} · {title(r.nextAction)}</p>{/if}
							</div>
						</div>
					{/snippet}
				</PageList>
			</section>
		{/if}
		{#if candidates.length}
			<section class="panel stack">
				<h2>Review candidates</h2>
				<PageList items={candidates} keyOf={v => v.id} empty="No candidates" size={3}>
					{#snippet row(v)}
						<div class="record stack"><h3>Version {v.number}</h3>{@render version(v)}</div>
					{/snippet}
				</PageList>
			</section>
		{/if}
		<section class="panel stack">
			<h2>Version history</h2>
			<PageList items={versions} keyOf={v => v.id} empty="No versions yet" size={5}>
				{#snippet row(v)}
					<details class="record">
						<summary>Version {v.number} · {title(v.status)}</summary>
						{@render version(v)}
					</details>
				{/snippet}
			</PageList>
		</section>
	{/if}
</div>
