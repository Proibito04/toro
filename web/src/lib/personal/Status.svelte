<script lang="ts">
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { CircleAlert, Check } from '@lucide/svelte';
	import type { RequestState } from './shared.svelte';
	let { request, progress = 'Loading…' }: { request: RequestState; progress?: string } = $props();
</script>

{#if request.busy}
	<p class="row muted text-sm" role="status"><Spinner /> {progress}</p>
{:else if request.error}
	<Alert.Root variant="destructive"><CircleAlert /><Alert.Description>{request.error}</Alert.Description></Alert.Root>
{:else if request.notice}
	<Alert.Root><Check /><Alert.Description>{request.notice}</Alert.Description></Alert.Root>
{/if}
