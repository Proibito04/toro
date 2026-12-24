<script lang="ts">
	import { CircleAlert, CircleCheck, CircleSlash } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { visible } from '../shared.svelte.js';
	import { library, type Builder } from './builder.svelte.js';
	import { describeCondition, label, stepNumber, stepTitle } from './definition.js';
	import { showValue } from './fields.js';
	import { describeRule } from './labels.js';
	import type { Review, SimulatedStep } from './types.js';

	let { builder, review }: { builder: Builder; review: Review | undefined } = $props();
	const id = $props.id();
	let steps = $derived(review?.simulation.steps ?? []);
	let invalidSample = $derived(builder.reviewError.startsWith('Sample data'));
	const statuses = { simulated: ['Simulated', CircleCheck], skipped: ['Skipped', CircleSlash], error: ['Failed', CircleAlert] } as const;
	const short = (text: string, limit: number) => visible(text.slice(0, limit)) + (text.length > limit ? '…' : '');

	// Action previews describe what would happen, even when a sample overrides the result.
	function describePreview({ preview }: SimulatedStep) {
		return Object.entries(preview)
			.filter(([key, value]) => !['action', 'simulated', 'instruction', 'fromSample'].includes(key) && value != null && value !== '')
			.slice(0, 8)
			.map(([key, value]) => {
				const name = key === 'textPreview' ? 'Message preview' : label(key);
				const text = typeof value === 'boolean' ? value ? 'Yes' : 'No' : showValue(value);
				return { key, name, text: short(text, 180) };
			});
	}
	function approvalReason(reason: string) {
		return reason.split(', ').map(rule => {
			if (rule === 'step_requires_approval') return 'This step always asks first';
			if (rule === 'action_default_approval') return 'This action requires approval';
			return describeRule(rule.replace(/^policy:/, ''), library.action);
		}).join(' · ');
	}
</script>

{#if review && steps.length}
	<section class="panel stack" aria-labelledby={id}>
		<div class="between">
			<h3 {id}>Simulated run</h3>
			<span class="muted text-sm" role="status">{steps.filter(step => step.status === 'simulated').length} of {steps.length} simulated</span>
		</div>
		<p class="muted text-sm">Nothing was sent, submitted or changed. Steps marked “Live data” can give different results during a real run.</p>
		<ol>
			{#each steps as step, i (step.stepId)}
				{const [status, Icon] = $derived(statuses[step.status])}
				{const source = $derived(review.definition.checklist.find(item => item.id === step.stepId))}
				{const name = $derived(visible(stepTitle(source ?? step, library.action(step.action))))}
				<li data-status={step.status}>
					<span class="icon"><Icon size={18} aria-hidden="true" /></span>
					<div>
						<p class="name"><span class="number">{stepNumber(i)}</span><strong>{name}</strong>
							{#if step.status === 'simulated'}<span class="sr-only">{status}</span>
							{:else}<Badge variant={step.status === 'error' ? 'destructive' : 'outline'}>{status}</Badge>{/if}
							{#if step.aiUsed}<Badge variant="secondary">AI</Badge>{/if}
							{#if step.wouldRequireApproval || review.simulation.review.approvalSteps.includes(step.stepId)}<Badge variant="outline">Needs approval</Badge>{/if}
							{#if step.dependsOnLiveData}<Badge variant="outline">Live data</Badge>{/if}
						</p>
						{#if step.status === 'skipped'}
							{#if step.skippedReason === 'stopped_by_condition'}<p class="muted">An earlier condition stopped the run.</p>
							{:else if source?.when}<p class="muted">The sample did not meet the condition “{short(describeCondition(source.when), 300)}”.</p>
							{:else}<p class="muted">{short(step.skippedReason || 'The sample did not meet this condition.', 300)}</p>{/if}
						{:else if step.status === 'simulated'}
							<div class="facts">
								{#each describePreview(step) as detail (detail.key)}
									<span><span class="muted">{detail.name}</span> <bdi>{detail.text}</bdi></span>
								{/each}
							</div>
							{#if step.output != null}
								{let open = $state(false)}
								<details bind:open>
									<summary>Expected result<span class="sr-only"> for {name}</span>
										{#if Array.isArray(step.output)}{' · ' + step.output.length} {step.output.length === 1 ? 'item' : 'items'}{/if}
										{#if source?.output}&nbsp;· <code>{source.output}</code>{/if}
									</summary>
									{#if open}
										{const result = $derived(showValue(step.output))}
										<pre>{short(result, 2400) || 'Empty text'}</pre>
										{#if result.length > 2400}<p class="muted text-xs">Showing the first 2,400 characters.</p>{/if}
									{/if}
								</details>
							{:else}<p class="muted">No result in this sample.</p>{/if}
						{/if}
						{#if step.approvalReason}<p class="muted text-xs">Approval · {visible(approvalReason(step.approvalReason))}</p>{/if}
						{#each step.issues as issue, j (j)}<p class="bad">{short(issue, 400)}</p>{/each}
					</div>
				</li>
			{/each}
		</ol>
	</section>
{/if}

<!-- Keep sample inputs editable before the first run and after a rejected request. -->
<details class="panel samples" open={invalidSample}>
	<summary>Sample data</summary>
	<div class="stack">
		<p class="muted text-sm" id={id + '-hint'}>Set a step’s result by its ID or result name. Use “trigger” for the incoming email and “previous” for the last run. Samples apply only to simulations and stay out of the saved plan.</p>
		<Textarea aria-label="Sample data as JSON" aria-describedby={id + '-hint'} aria-invalid={invalidSample || undefined}
			class="max-h-80 font-mono text-xs md:text-xs" rows={6} spellcheck={false} autocomplete="off" placeholder={'{\n  "emails": []\n}'} bind:value={builder.sample} />
		<div><Button variant="outline" size="sm" disabled={builder.simulating || builder.publishing || !builder.definition.checklist.length} onclick={builder.simulate}>Simulate with this data</Button></div>
	</div>
</details>

<style>
	ol { display: grid; }
	li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .65rem; padding-block: .75rem; font-size: .88rem; }
	li + li { border-top: 1px solid var(--border); }
	.icon { margin-top: .1rem; color: var(--edera); }
	:global(.dark) .icon { color: var(--salvia); }
	[data-status="skipped"] .icon { color: var(--muted-foreground); }
	[data-status="error"] .icon, .bad { color: var(--destructive); }
	.name { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .5rem; }
	.number { font: 500 .8rem 'DM Mono', monospace; color: var(--muted-foreground); }
	strong { font-weight: 600; }
	.facts { display: flex; flex-wrap: wrap; gap: .2rem .85rem; margin-top: .3rem; font-size: .82rem; white-space: pre-wrap; }
	.facts:empty { display: none; }
	summary { width: fit-content; max-width: 100%; padding-block: .35rem; font-size: .85rem; font-weight: 500; }
	.samples { padding-block: .65rem; }
	.samples summary { font-size: .92rem; }
	.samples .stack { padding-block: .5rem; gap: .7rem; }
	pre { max-height: 16rem; overflow-y: auto; padding: .7rem .8rem; font-size: .75rem; background: var(--muted); border-radius: var(--radius); }
</style>
