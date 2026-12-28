<script lang="ts">
	import { library } from './builder.svelte.js';
	import { describeChange } from './labels.js';
	import type { Change } from './merge.js';
	import type { Step } from './types.js';

	let { changes, steps, owners }: {
		changes: Change[]; steps: Step[];
		/** Whose values these are, for a choice between two edits. Otherwise the list shows before and after. */
		owners?: [string, string];
	} = $props();
	const short = (text: string) => text.length > 280 ? text.slice(0, 280) + '…' : text;
</script>

<ul>
	{#each changes as change, i (i)}
		{const { what, before, after } = $derived(describeChange(change, id => steps.find(step => step.id === id), library.action))}
		<li>
			<strong>{what}</strong>
			{#if owners}
				{#each [before, after] as value, side (side)}<span class="value"><span class="muted">{owners[side]}:</span> {value === undefined ? 'Removed' : short(value)}</span>{/each}
			{:else}
				{#if before !== undefined}<del><span class="sr-only">Before: </span>{short(before)}</del>{/if}
				{#if after !== undefined}<ins><span class="sr-only">After: </span>{short(after)}</ins>{/if}
			{/if}
		</li>
	{/each}
</ul>

<style>
	ul { display: grid; gap: .6rem; font-size: .85rem; }
	li { display: grid; gap: .15rem; padding-left: .7rem; border-left: 2px solid var(--border); overflow-wrap: anywhere; }
	strong { font-weight: 600; }
	del, ins, .value { white-space: pre-wrap; text-decoration: none; }
	del { color: var(--muted-foreground); text-decoration: line-through; text-decoration-thickness: 1px; }
	ins { color: color-mix(in oklch, var(--edera) 75%, var(--foreground)); }
</style>
