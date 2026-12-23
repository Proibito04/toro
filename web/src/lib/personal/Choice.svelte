<script lang="ts">
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { caption } from './shared.svelte';
	let { label, items, value = $bindable(''), empty, id, name, disabled, required, change }: {
		label: string; items: (string | {value: string; label: string})[]; value?: string;
		empty?: string; id?: string; name?: string; disabled?: boolean; required?: boolean;
		change?: (value: string) => void;
	} = $props();
</script>

<NativeSelect.Root aria-label={label} {name} {id} {disabled} {required}
	bind:value onchange={(event) => change?.(event.currentTarget.value)}>
	{#if empty !== undefined}<NativeSelect.Option value="">{empty}</NativeSelect.Option>{/if}
	{#each items as item (typeof item === 'string' ? item : item.value)}
		<NativeSelect.Option value={typeof item === 'string' ? item : item.value}>
			{typeof item === 'string' ? caption(item) : item.label}
		</NativeSelect.Option>
	{/each}
</NativeSelect.Root>
