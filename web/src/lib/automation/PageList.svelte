<script lang="ts" generics="T">
	import type { Snippet } from 'svelte';
	import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from '@lucide/svelte';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	let { items, keyOf, row, empty, hint, size = 8, pagination }: {
		items: T[]; keyOf: (item: T) => string | number; row: Snippet<[T]>;
		empty: string; hint?: string; size?: number;
		pagination?: { page: number; total: number; busy: boolean; change: (page: number) => void };
	} = $props();

	let index = $state(0);
	let total = $derived(pagination?.total ?? items.length);
	let pages = $derived(Math.ceil(total / size));
	let page = $derived(pagination ? pagination.page - 1 : Math.max(0, Math.min(index, pages - 1)));
	let rows = $derived(pagination ? items : items.slice(page * size, (page + 1) * size));
	let first = $derived(page === 0 || pagination?.busy);
	let last = $derived(page + 1 === pages || pagination?.busy);
	let top: HTMLDivElement;
	function select(next: number) {
		if (pagination) pagination.change(next + 1);
		else index = next;
		if (top.getBoundingClientRect().top < 0) top.scrollIntoView({ block: 'start' });
	}
</script>

<div class="min-w-0 scroll-mt-24" {@attach node => { top = node; }}>
	{#each rows as item (keyOf(item))}
		{@render row(item)}
	{:else}
		<Empty.Root>
			<Empty.Header>
				<Empty.Title>{empty}</Empty.Title>
				{#if hint}<Empty.Description>{hint}</Empty.Description>{/if}
			</Empty.Header>
		</Empty.Root>
	{/each}
	{#if pages > 1}
		<div class="between mt-3">
			<span class="muted text-sm" aria-live="polite">
				{page * size + 1}–{Math.min((page + 1) * size, total)} of {total}
			</span>
			<div class="row">
				{#if pages > 3}
					<Button size="icon-sm" variant="ghost" aria-label="First page" onclick={() => select(0)} disabled={first}><ChevronsLeft /></Button>
				{/if}
				<Button size="sm" variant="outline" onclick={() => select(page - 1)} disabled={first}>
					<ChevronLeft data-icon="inline-start" /> Previous
				</Button>
				<Button size="sm" variant="outline" onclick={() => select(page + 1)} disabled={last}>
					Next <ChevronRight data-icon="inline-end" />
				</Button>
				{#if pages > 3}
					<Button size="icon-sm" variant="ghost" aria-label="Last page" onclick={() => select(pages - 1)} disabled={last}><ChevronsRight /></Button>
				{/if}
			</div>
		</div>
	{/if}
</div>
