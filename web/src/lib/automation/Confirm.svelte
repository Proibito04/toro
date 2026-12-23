<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	let { label, description, confirm, disabled = false, variant = 'outline', children }: {
		label: string; description: string; confirm: () => void; disabled?: boolean;
		variant?: 'default' | 'outline' | 'destructive'; children?: Snippet;
	} = $props();
	let open = $state(false);
</script>

<Dialog.Root bind:open>
	<Button {disabled} {variant} onclick={() => open = true}>{label}</Button>
	<Dialog.Content class="max-h-[90dvh] overflow-y-auto wrap-anywhere">
		<Dialog.Header>
			<Dialog.Title>{label}</Dialog.Title>
			<Dialog.Description>{description}</Dialog.Description>
		</Dialog.Header>
		{@render children?.()}
		<Dialog.Footer>
			<Button variant="outline" onclick={() => open = false}>Cancel</Button>
			<Button variant={variant === 'destructive' ? variant : 'default'} {disabled}
				onclick={() => { open = false; confirm(); }}>{label}</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
