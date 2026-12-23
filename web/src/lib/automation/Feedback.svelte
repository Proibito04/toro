<script lang="ts">
	import { AlertCircle, CircleCheck } from '@lucide/svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import type { Request } from './shared.svelte';

	let { state, hint }: { state: Request; hint?: string } = $props();
</script>

{#if state.error}
	<Alert.Root variant="destructive">
		<AlertCircle />
		<Alert.Title>{state.error}</Alert.Title>
		{#if hint && !state.loaded}<Alert.Description>{hint}</Alert.Description>{/if}
	</Alert.Root>
{:else if state.message}
	<Alert.Root>
		<CircleCheck />
		<Alert.Description>{state.message}</Alert.Description>
	</Alert.Root>
{:else if state.busy && !state.loaded}
	<div class="flex flex-col gap-3" role="status" aria-label="Loading">
		<Skeleton class="h-5 w-1/3" />
		<Skeleton class="h-16 w-full" />
		<Skeleton class="h-16 w-full" />
	</div>
{/if}
