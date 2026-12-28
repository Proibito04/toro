<script lang="ts">
	import { tick } from 'svelte';
	import { library, type Builder } from './builder.svelte.js';
	import { explain, placeOf, stepKey, stepNumber, stepTitle, type Place } from './definition.js';
	import type { Issue } from './types.js';

	let { builder, issues }: { builder: Builder; issues: Issue[] } = $props();
	let steps = $derived(builder.definition.checklist);
	const areas: Record<Place['area'], string> = {
		step: '', trigger: 'When to run', name: 'Name', policy: 'Approvals and errors', notifications: 'Notifications', general: ''
	};
	let items = $derived(issues.map(issue => {
		const place = placeOf(issue, steps);
		const step = place.step === undefined ? undefined : steps[place.step];
		const { text, hint } = explain(issue, steps, library.action);
		return { place, text: [text, hint].filter(Boolean).join(' '), where: step ? `${stepNumber(place.step!)} ${stepTitle(step, library.action(step.action))}` : areas[place.area] };
	}));

	/** Opens the step or section and moves there, so nobody has to search for a problem. */
	async function show({ area, step }: Place) {
		builder.view = 'edit';
		if (step !== undefined) builder.openStep = stepKey(steps, step);
		await tick();
		const key = step === undefined ? undefined : stepKey(steps, step);
		const target = key ? document.querySelector(`[data-step="${CSS.escape(key)}"]`) : document.querySelector(`[data-area="${area === 'notifications' ? 'policy' : area}"]`);
		target?.querySelectorAll('details').forEach(section => { if (area === 'policy' || area === 'notifications') section.open = true; });
		target?.scrollIntoView({ block: 'start' });
		target?.querySelector<HTMLElement>(key ? '[data-control=open]' : 'input, select, button')?.focus({ preventScroll: true });
	}
</script>

<ul>
	{#each items as { place, text, where }, i (i)}
		<li>
			{#if where}<button type="button" onclick={() => show(place)}>{where}</button>{/if}
			<span>{text}</span>
		</li>
	{/each}
</ul>

<style>
	ul { display: grid; gap: .55rem; font-size: .88rem; }
	li { display: grid; gap: .1rem; padding-left: .7rem; border-left: 2px solid var(--destructive); overflow-wrap: anywhere; }
	button { justify-self: start; text-align: left; font-weight: 600; text-decoration: underline; text-underline-offset: .2em; text-decoration-thickness: 1px; }
</style>
