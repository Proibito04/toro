<script lang="ts">
	import type { Snippet } from 'svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	let { title, close, busy = false, children }: {
		title: string; close: () => void; busy?: boolean; children: Snippet
	} = $props();
</script>

<Dialog.Root open onOpenChange={(open) => { if (!open && !busy) close(); }}>
	<Dialog.Content class="personal max-h-[88dvh] overflow-y-auto overscroll-contain sm:max-w-2xl sm:p-6"
		showCloseButton={!busy} escapeKeydownBehavior={busy ? 'ignore' : 'close'}
		interactOutsideBehavior="ignore">
		<Dialog.Header class="pr-8">
			<Dialog.Title>{title}</Dialog.Title>
		</Dialog.Header>
		{@render children()}
	</Dialog.Content>
</Dialog.Root>
