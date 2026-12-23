<script lang="ts">
	import './personal/workspace.css';
	import Projects from './dev/Projects.svelte';
	import Codex from './dev/Codex.svelte';
	import T3 from './dev/T3.svelte';
	let {section, focusId}: {section: 'projects' | 'codex' | 't3'; focusId?: string} = $props();
</script>

<div class="personal">
	{#key section + '/' + (focusId || '')}
		{#if section === 'projects'}
			<Projects {focusId} />
		{:else if section === 'codex'}
			<Codex {focusId} />
		{:else}
			<T3 {focusId} />
		{/if}
	{/key}
</div>
