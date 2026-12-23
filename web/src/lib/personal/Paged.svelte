<script lang="ts" generics="T extends { id: string }">
	import type { Snippet } from 'svelte';
	import { ChevronLeft, ChevronRight } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	let { items, row, empty, size = 10, limit }: {
		items: T[]; row: Snippet<[T]>; empty: string; size?: number; limit?: number
	} = $props();
	let index = $state(0);
	let pages = $derived(Math.ceil(items.length / size));
	let page = $derived(Math.min(index, Math.max(pages - 1, 0)));
	let top: HTMLDivElement;
	function select(next: number) {
		index = next;
		if (top.getBoundingClientRect().top < 0) top.scrollIntoView({ block: 'start' });
	}
</script>

<div bind:this={top} class="records">
	{#each items.slice(page * size, (page + 1) * size) as item (item.id)}
		{@render row(item)}
	{:else}
		<Empty.Root><Empty.Header><Empty.Description>{empty}</Empty.Description></Empty.Header></Empty.Root>
	{/each}
	{#if pages > 1}
		<div class="between footer">
			<span class="muted text-sm" aria-live="polite">
				{page * size + 1}–{Math.min((page + 1) * size, items.length)} of {items.length}{limit && items.length >= limit ? '+' : ''}
			</span>
			<div class="row">
				<Button variant="outline" size="sm" disabled={page === 0} onclick={() => select(page - 1)}><ChevronLeft data-icon="inline-start" /> Previous</Button>
				<Button variant="outline" size="sm" disabled={page + 1 >= pages} onclick={() => select(page + 1)}>Next <ChevronRight data-icon="inline-end" /></Button>
			</div>
		</div>
	{/if}
	{#if limit && items.length >= limit && page + 1 === pages}
		<p class="muted text-sm">Showing the first {limit} results. Refine the filters to see other matches.</p>
	{/if}
</div>

<style>
	.records { min-width: 0; scroll-margin-top: 6rem; }
	.footer { border-top: 1px solid var(--border); padding-top: 1rem; margin-top: .5rem; }
</style>
