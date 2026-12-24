<script lang="ts">
	import { onMount } from 'svelte';
	import { History, RotateCcw } from '@lucide/svelte';
	import { api, message } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import type { Automation } from '../definitions.js';
	import { library, startBuilder, versionsPath, type Builder } from './builder.svelte.js';
	import Changes from './Changes.svelte';
	import { complete, describeCondition, stepNumber, stepTitle } from './definition.js';
	import { ambiguityNames, describeRule, describeStep, errorNames } from './labels.js';
	import { diff } from './merge.js';
	import { describeTrigger } from './schedule.js';
	import type { Definition, Json, Version } from './types.js';

	let { automation, edit, versions = $bindable([]) }: {
		automation: Automation; edit: (builder: Builder) => void; versions?: Version[];
	} = $props();
	let error = $state('');
	let compared = $state<number>();
	let current = $derived(versions[0]);
	let definition = $derived(current && complete(current.definition as unknown as Json));
	let earlier = $derived(versions.slice(1));

	$effect(() => {
		const path = versionsPath(automation.id);
		// A new revision means there is a new version to list.
		void automation.revision;
		let stale = false;
		api<Version[]>(path).then(items => { if (!stale) { versions = items; error = ''; } }, problem => { if (!stale) error = message(problem); });
		return () => { stale = true; };
	});
	onMount(() => { void library.load(); });

	const changesFrom = (older: Definition) => definition ? diff(definition, complete(older as unknown as Json)) : [];
	function restore({ definition }: Version) {
		const builder = startBuilder({ automationId: automation.id, definition: complete(definition as unknown as Json) });
		void builder.save();
		edit(builder);
	}
</script>

{#if error}<p class="error" role="alert">{error}</p>{/if}
{#if definition}
	<div class="plan stack">
		{#if definition.description}<p>{definition.description}</p>{/if}
		<p><strong>{describeTrigger(definition.trigger)}</strong></p>
		<ol>
			{#each definition.checklist as step, i (step.id)}
				{const action = $derived(library.action(step.action))}
				<li>
					<span class="number">{stepNumber(i)}</span>
					<div>
						<strong>{stepTitle(step, action)}</strong>{#if action?.aiAssisted}<Badge variant="secondary">AI</Badge>{/if}
						<p class="muted">{describeStep(step, action).join(' · ')}{#if step.when !== undefined}{describeStep(step, action).length ? ' · ' : ''}Only if {describeCondition(step.when)}{/if}</p>
					</div>
				</li>
			{/each}
		</ol>
		<p class="muted text-sm">
			Asks for approval: {definition.policy.requireApproval.map(rule => describeRule(rule, library.action).toLowerCase()).join(', ') || 'only WhatsApp messages and steps marked for approval'}.
			If a step fails: {(errorNames[definition.policy.onError] ?? definition.policy.onError).toLowerCase()}. If a choice is unclear: {(ambiguityNames[definition.policy.onAmbiguity] ?? definition.policy.onAmbiguity).toLowerCase()}.
		</p>
	</div>
	{#if earlier.length}
		<details>
			<summary><History size={15} aria-hidden="true" /> Earlier versions ({earlier.length})</summary>
			{#each earlier as version (version.revision)}
				{const open = $derived(compared === version.revision)}
				<div class="record">
					<div class="between">
						<span>Version {version.revision}{#if version.definition.name !== definition.name}{' · ' + version.definition.name}{/if}</span>
						<div class="row">
							<Button variant="outline" size="sm" aria-expanded={open} aria-label={`Compare version ${version.revision}`} onclick={() => compared = open ? undefined : version.revision}>{open ? 'Hide' : 'Compare'}</Button>
							{#if !automation.retired}<Button variant="outline" size="sm" aria-label={`Restore version ${version.revision}`} onclick={() => restore(version)}><RotateCcw data-icon="inline-start" />Restore</Button>{/if}
						</div>
					</div>
					{#if open}
						{const changes = $derived(changesFrom(version.definition))}
						<div class="compare">
							<p class="muted text-sm">{changes.length ? 'Restoring this version would make these changes:' : 'This version matches the current one.'}</p>
							{#if changes.length}<Changes {changes} steps={[...version.definition.checklist, ...definition.checklist]} />{/if}
						</div>
					{/if}
				</div>
			{/each}
			<p class="muted text-sm">A restored version opens as a draft. Simulate and approve it before it replaces the active one.</p>
		</details>
	{/if}
{/if}

<style>
	.plan { gap: .85rem; font-size: .92rem; }
	ol { display: grid; gap: .7rem; padding: .3rem 0; }
	li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .75rem; }
	li strong { margin-right: .45rem; font-weight: 600; }
	li p { font-size: .84rem; }
	.number { font: 500 .8rem/1.6 'DM Mono', monospace; color: var(--muted-foreground); }
	summary { font-size: .92rem; }
	summary :global(svg) { display: inline; vertical-align: -.15em; }
	.compare { display: grid; gap: .6rem; padding-top: .8rem; }
</style>
