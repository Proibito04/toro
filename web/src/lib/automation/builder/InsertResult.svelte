<script lang="ts">
	import * as Select from '#lib/components/ui/native-select/index.js';
	import type { Source } from './definition.js';

	let { sources, label, insert }: { sources: Source[]; label: string; insert: (expression: string) => void } = $props();
	let groups = $derived([...new Set(sources.map(source => source.group))]);
</script>

{#if sources.length}
	<Select.Root size="sm" class="max-w-44" aria-label={'Insert a result into ' + label} value="" onchange={event => {
		const { value } = event.currentTarget;
		event.currentTarget.value = '';
		if (value) insert(value);
	}}>
		<Select.Option value="">Insert result…</Select.Option>
		{#each groups as group (group)}
			<Select.OptGroup label={group}>
				{#each sources.filter(source => source.group === group) as source (source.expression)}
					<Select.Option value={source.expression}>{source.label}</Select.Option>
				{/each}
			</Select.OptGroup>
		{/each}
	</Select.Root>
{/if}
