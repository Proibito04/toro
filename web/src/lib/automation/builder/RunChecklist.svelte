<script lang="ts">
	import { untrack } from 'svelte';
	import { Check, CircleAlert, Clock3, Download, Minus, Pause, Play, RotateCw, SquareArrowOutUpRight } from '@lucide/svelte';
	import { api, apiBlob, href, message } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Confirm from '../Confirm.svelte';
	import { active, title, visible } from '../shared.svelte.js';
	import { checklistPath, library } from './builder.svelte.js';
	import type { RunApproval, RunProgress } from './types.js';

	let { runId, onChange }: { runId: string; onChange?: () => unknown } = $props();
	let detail = $state.raw<RunProgress>();
	let answer = $state('');
	let busy = $state(false);
	let error = $state('');
	let offline = $state('');
	let completed = $derived(detail?.steps.filter(s => ['succeeded', 'skipped'].includes(s.status)).length ?? 0);
	let browser = $derived(detail?.steps.some(s => s.action.startsWith('browser.')));
	const field = $props.id();
	const duration = (ms: number) => ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s';
	const waiting = (status: string) => status.startsWith('waiting_for_') || status === 'uncertain';
	const stepName = (id: string) => {
		const step = detail?.steps.find(s => s.stepId === id);
		return step?.title || library.action(step?.action ?? '')?.label || title(id);
	};

	// Invalidate outstanding reads when a decision starts or a different run opens.
	// Keep polling during confirmation so a decision elsewhere closes the stale dialog.
	let sequence = 0;
	let timer: ReturnType<typeof setTimeout>;
	async function refresh(id: string) {
		clearTimeout(timer);
		const ticket = ++sequence;
		try {
			const next = await api<RunProgress>(checklistPath(id) + '/checklist');
			if (ticket !== sequence || id !== runId) return;
			const before = detail;
			if (before?.input?.id !== next.input?.id) answer = '';
			detail = next;
			offline = '';
			if (before && before.run.status !== next.run.status) onChange?.();
		} catch (cause) {
			if (ticket !== sequence) return;
			offline = message(cause);
		}
		if (offline || !detail || active(detail.run.status) || detail.run.status === 'uncertain') {
			timer = setTimeout(() => refresh(id), offline ? 5000 : 1500);
		}
	}

	$effect(() => {
		const id = runId;
		untrack(() => {
			detail = undefined;
			busy = false;
			error = offline = answer = '';
			void refresh(id);
		});
		return () => { ++sequence; clearTimeout(timer); };
	});

	async function decide(operation: string, payload: object = {}) {
		if (busy || offline) return;
		const id = runId;
		const ticket = ++sequence;
		clearTimeout(timer);
		busy = true;
		error = '';
		try {
			await api(checklistPath(id) + '/' + operation, 'POST', payload);
		} catch (cause) {
			if (ticket === sequence) error = message(cause);
		} finally {
			if (ticket === sequence) {
				await refresh(id);
				if (id === runId) busy = false;
			}
		}
	}

	async function download(approval: RunApproval) {
		const path = checklistPath(runId) + '/attachment/' + encodeURIComponent(approval.id) + '/' + encodeURIComponent(approval.version);
		error = '';
		try {
			const file = await apiBlob(path);
			if (detail?.approval?.version !== approval.version) return;
			const link = document.createElement('a');
			link.href = URL.createObjectURL(file);
			link.download = approval.attachmentName!;
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
		} catch (cause) {
			error = message(cause);
		}
	}
</script>

{#snippet proposal(item: RunApproval)}
	<div class="proposal">
		{#if item.channel === 'whatsapp' || item.channel === 'telegram'}
			<strong>{item.channel === 'whatsapp' ? 'WhatsApp' : 'Telegram'} · <bdi>{visible(item.recipient ?? '')}</bdi></strong>
			{#if item.caption || item.text}<p class="whitespace-pre-wrap">{visible(item.caption || item.text || '')}</p>{/if}
		{:else}
			<p class="whitespace-pre-wrap">{visible(item.previewText)}</p>
		{/if}
		{#if item.attachmentName}
			<p><bdi>{visible(item.attachmentName)}</bdi> · {item.sizeBytes?.toLocaleString('en-GB')} bytes</p>
			<small class="font-mono">SHA-256 {item.attachmentSha256}</small>
			<Button variant="outline" size="sm" disabled={busy || !!offline} onclick={() => download(item)}>
				<Download /> Download for review
			</Button>
		{/if}
	</div>
{/snippet}

<section aria-label="Run checklist" class="checklist">
	{#if offline}
		<p role="alert">Could not refresh the checklist. {offline} Retrying…</p>
	{:else if !detail}
		<p role="status">Loading checklist…</p>
	{/if}
	{#if error}<p role="alert">{error}</p>{/if}
	{#if detail}
		{const { run, input, approval, paused, steps } = $derived(detail)}
		{const locked = $derived(busy || !!offline)}
		<header>
			<strong>Run checklist</strong>
			<small aria-live="polite">{completed} of {steps.length} complete · {paused ? run.status === 'review' ? 'Paused' : 'Pausing' : title(run.status)}</small>
			<Button variant="ghost" size="icon-sm" aria-label="Refresh checklist" disabled={busy} onclick={() => refresh(runId)}><RotateCw /></Button>
		</header>
		<progress aria-label="Steps completed" value={completed} max={steps.length || 1}></progress>
		<ol>
			{#each steps as step, index (step.stepId)}
				<li class={{ current: step.status === 'running' || waiting(step.status) }}>
					<span class={['marker', { done: step.status === 'succeeded' }]} aria-hidden="true">
						{#if step.status === 'succeeded'}<Check />
						{:else if step.status === 'skipped'}<Minus />
						{:else if step.status === 'running'}<Clock3 />
						{:else if waiting(step.status) || step.status === 'failed'}<CircleAlert />
						{:else}{index + 1}{/if}
					</span>
					<div>
						<strong>{stepName(step.stepId)}</strong>
						{#if step.aiUsed}<Badge variant="secondary">AI</Badge>{/if}
						<small>{title(step.status)}{step.durationMs !== null ? ' · ' + duration(step.durationMs) : ''}</small>
						{#if step.result}<p>{visible(step.result)}</p>{/if}
						{#if step.error}<p class="text-destructive">{title(step.error)}</p>{/if}
					</div>
				</li>
			{/each}
		</ol>
		{#if input}
			{#key input.id}
				<div class="intervention">
					<small>Resume at {stepName(input.stepId)}</small>
					<strong>{visible(input.question)}</strong>
					{#if input.options?.length}
						<div class="buttons">
							{#each input.options as option, i (i)}
								<Button class="h-auto min-h-9 max-w-full whitespace-normal wrap-anywhere" variant="outline" disabled={locked}
									onclick={() => decide('answer', { id: input.id, answer: option })}>{visible(option)}</Button>
							{/each}
						</div>
					{:else}
						<label for={field}>Your answer</label>
						<Textarea id={field} bind:value={answer} maxlength={4000} disabled={locked} />
						<Button disabled={locked || !answer.trim()} onclick={() => decide('answer', { id: input.id, answer })}>Submit answer</Button>
					{/if}
				</div>
			{/key}
		{:else if approval}
			{#key approval.version}
				{const permission = $derived(approval.actionType === 'workflow_step')}
				{const decision = $derived({ id: approval.id, version: approval.version })}
				<div class="intervention">
					<strong>Review {stepName(approval.stepId)}</strong>
					{@render proposal(approval)}
					<div class="buttons">
						<Confirm label={permission ? 'Authorize step' : 'Approve and send'} variant="default" disabled={locked}
							description={permission ? 'Queue this step to run with the reviewed inputs.' : 'Send exactly the following to the listed recipient.'}
							confirm={() => decide('approve', decision)}>
							{@render proposal(approval)}
						</Confirm>
						<Confirm label="Reject" variant="destructive" description="Stop the run without executing this action." disabled={locked}
							confirm={() => decide('reject', decision)} />
					</div>
				</div>
			{/key}
		{:else if run.status === 'uncertain'}
			<div class="intervention">
				<strong>Check the destination before deciding</strong>
				<p>If the outcome is unclear, leave it open. Recording a result ends the run and skips any remaining steps.</p>
				<div class="buttons">
					<Confirm label="Confirm completed" description="I verified that the action completed." disabled={locked}
						confirm={() => decide('reconcile', { verified: true, decision: 'sent' })} />
					<Confirm label="Confirm incomplete" description="I verified that the action did not take place." disabled={locked}
						confirm={() => decide('reconcile', { verified: true, decision: 'not_sent' })} />
				</div>
			</div>
		{:else if run.status === 'waiting_for_login'}
			<p>Sign in on the approved site to resume this step.</p>
		{:else if run.status === 'review' && !paused}
			<p>{title(run.result ?? 'Review required')}</p>
		{/if}
		{#if active(run.status)}
			<div class="buttons">
				{#if paused && run.status === 'review'}
					<Button disabled={locked} onclick={() => decide('resume')}><Play /> Resume run</Button>
				{:else if run.status === 'queued' || run.status === 'running'}
					<Button variant="outline" disabled={locked || paused} onclick={() => decide('pause')}><Pause /> {paused ? 'Pausing after this step' : 'Pause run'}</Button>
				{/if}
				{#if browser && !run.preview}
					<Button variant="outline" href={href('runs', runId)}><SquareArrowOutUpRight /> Open browser</Button>
				{/if}
				<Confirm variant="destructive" label="Cancel run" disabled={locked} confirm={() => decide('cancel')}
					description="Stop this run. An action already in progress may still complete." />
			</div>
		{/if}
	{/if}
</section>

<style>
	.checklist, .proposal, .intervention { display: grid; min-width: 0; gap: .6rem; font-size: .88rem; overflow-wrap: anywhere; }
	.checklist { margin-top: .9rem; border-top: 1px solid var(--border); padding-top: 1rem; }
	header, .buttons { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
	header strong { margin-right: auto; }
	small { color: var(--muted-foreground); font-size: .8rem; }
	progress { width: 100%; height: .32rem; accent-color: var(--primary); }
	li { display: flex; gap: .75rem; align-items: start; padding: .6rem; border-radius: var(--radius); }
	li > div { min-width: 0; }
	li small { display: block; }
	li p { margin-top: .2rem; white-space: pre-wrap; }
	.current, .intervention { background: var(--muted); }
	.intervention { padding: .9rem; border-radius: var(--radius); align-items: start; }
	.marker { display: grid; place-items: center; flex: none; width: 1.5rem; height: 1.5rem; border: 1px solid var(--border); border-radius: 50%; font: .78rem 'DM Mono', monospace; }
	.marker :global(svg) { width: 1rem; }
	.done { background: var(--secondary); color: var(--secondary-foreground); border-color: transparent; }
	.current .marker { color: var(--primary); border-color: currentColor; }
	[role="alert"] { color: var(--destructive); }
	.proposal { justify-items: start; }
</style>
