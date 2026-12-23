<script lang="ts">
	import { ExternalLink } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { api } from '#lib/api.js';
	import { RequestState } from './shared.svelte';
	import Status from './Status.svelte';
	let { kind, id }: {kind: 'alert' | 'email'; id: string} = $props();
	const request = new RequestState();
	let link = $state('');
	function prepare() {
		void request.run(async () => {
			const result = await api<{url: string}>('/api/mobile/chatgpt-requests', 'POST', { kind, id });
			const url = new URL(result.url);
			if (url.origin !== 'https://chatgpt.com') throw new Error('Invalid ChatGPT link.');
			link = url.href;
		});
	}
</script>

{#if link}
	<Button href={link} target="_blank" rel="noopener noreferrer" variant="outline">
		Open ChatGPT <ExternalLink data-icon="inline-end" />
	</Button>
{:else}
	<Button onclick={prepare} variant="outline" disabled={request.busy}>Prepare ChatGPT link</Button>
	<Status {request} progress="Preparing link…" />
{/if}
