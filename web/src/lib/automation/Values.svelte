<script lang="ts">
	import { Download } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { title, visible } from './shared.svelte';

	let { values, download }: {
		values: Record<string, unknown>; download?: (id: string) => void;
	} = $props();
	const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
</script>

{#snippet item(name: string, value: unknown, exact: boolean, currency: string)}
	{#if value === null || value === undefined || value === ''}
		<span class="muted">{value === '' ? '(empty)' : '—'}</span>
	{:else if Array.isArray(value)}
		{#each value as part, index (index)}
			<div>{@render item(name, part, exact, currency)}</div>
		{:else}
			<span class="muted">None</span>
		{/each}
	{:else if object(value)}
		{@render table(value, exact || name === 'campi', currency)}
	{:else if !exact && typeof value === 'number' && /cents$/i.test(name)}
		{(value / 100).toFixed(2)} {visible(currency)}
	{:else if !exact && download && name === 'documento' && typeof value === 'string' && value.startsWith('doc_')}
		<Button size="sm" variant="outline" onclick={() => download?.(value)}>
			<Download data-icon="inline-start" /> Download
		</Button>
	{:else}
		<bdi>{typeof value === 'boolean' ? (value ? 'Yes' : 'No') : visible(String(value))}</bdi>
	{/if}
{/snippet}

{#snippet table(entries: Record<string, unknown>, exact: boolean, currency: string)}
	<dl>
		{#each Object.entries(entries) as [name, value] (name)}
			<div>
				<dt>{visible(exact ? name : title(name))}</dt>
				<dd>{@render item(name, value, exact, String(entries.valuta || entries.currency || currency))}</dd>
			</div>
		{/each}
	</dl>
{/snippet}

{@render table(values, false, 'EUR')}

<style>
	dl { min-width: 0; font-size: .9rem; }
	dl > div { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: .4rem; border-top: 1px solid var(--border); padding-block: .55rem; }
	dt { color: var(--muted-foreground); }
	dd { white-space: pre-wrap; overflow-wrap: anywhere; }
	dd dl > div:first-child { border: none; padding-top: 0; }
	div:has(> dd dl) { grid-template-columns: 1fr; }
	dd dl { margin-inline-start: .8rem; }
</style>
