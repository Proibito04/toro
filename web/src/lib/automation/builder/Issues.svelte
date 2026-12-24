<script lang="ts">
	import { TriangleAlert } from '@lucide/svelte';
	import { library } from './builder.svelte.js';
	import { explain } from './definition.js';
	import type { Issue, Step } from './types.js';

	let { issues, steps, id }: { issues: Issue[]; steps?: Step[]; id?: string } = $props();
</script>

{#if issues.length}
	<ul {id}>
		{#each issues as issue, i (i)}
			{const { text, hint } = $derived(explain(issue, steps, library.action))}
			<li class={issue.code === 'missing_required_field' ? 'needed' : issue.severity}>
				<TriangleAlert size={15} aria-hidden="true" /><span>{text} {hint}</span>
			</li>
		{/each}
	</ul>
{/if}

<style>
	ul { display: grid; gap: .3rem; font-size: .82rem; line-height: 1.4; overflow-wrap: anywhere; }
	li { display: flex; gap: .4rem; color: var(--destructive); }
	li :global(svg) { margin-top: .12rem; }
	.needed, .warning { color: color-mix(in oklch, var(--ottone) 55%, var(--foreground)); }
</style>
