<script lang="ts">
	import Automations from './Automations.svelte';
	import Procedures from './Procedures.svelte';
	import Tasks from './Tasks.svelte';

	let { section, focusId }: {
		section: 'tasks' | 'automations' | 'procedures';
		focusId?: string;
	} = $props();
</script>

<div class="automation">
	{#key section + '/' + (focusId ?? '')}
		{#if section === 'tasks'}
			<Tasks {focusId} />
		{:else if section === 'automations'}
			<Automations {focusId} />
		{:else}
			<Procedures {focusId} />
		{/if}
	{/key}
</div>

<style>
	.automation { min-width: 0; overflow-wrap: anywhere; }
	.automation :global(.a-info) { flex: 1 1 12rem; min-width: 0; }
	.automation :global(.a-info > strong), .automation :global(.a-info > a) { font-weight: 650; display: block; }
	.automation :global(.a-info > a:hover) { text-decoration: underline; text-underline-offset: .22em; }
	.automation :global(.a-meta) { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem .8rem; font-size: .82rem; color: var(--muted-foreground); }
	.automation :global(.a-row) { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; }
	.automation :global(.a-icon) { display: grid; place-items: center; width: 2.45rem; height: 2.45rem; border-radius: var(--radius); background: var(--secondary); color: var(--secondary-foreground); }
	.automation :global(.a-icon svg) { width: 1.15rem; height: 1.15rem; }
	.automation :global(.a-filters) { display: flex; align-items: center; flex-wrap: wrap; gap: .65rem; }
	.automation :global(.a-filters > input) { flex: 1 1 13rem; }
	.automation :global([data-slot="native-select-wrapper"]) { max-width: 100%; }
	.automation :global([data-slot="field"] [data-slot="native-select-wrapper"]) { width: 100%; }
	.automation :global(details > summary) { cursor: pointer; font-weight: 600; }
	.automation :global(details[open] > summary) { margin-bottom: .85rem; }
	.automation :global(.a-inset) { border-inline-start: 2px solid var(--border); padding-inline-start: .9rem; }
	.automation :global(.a-actions) { display: flex; flex-flow: row wrap; gap: .5rem; }
	.automation :global(.a-actions [data-slot=button]) { max-width: 100%; white-space: normal; height: auto; min-height: 2.1rem; padding-block: .35rem; }
</style>
