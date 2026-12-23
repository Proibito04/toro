<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, RefreshCw } from '@lucide/svelte';
	import { href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { owner, Request, title, visible } from './shared.svelte';
	import Confirm from './Confirm.svelte';
	import Feedback from './Feedback.svelte';
	import PageList from './PageList.svelte';

	type Paths = Record<string, { role: string; name: string }[]>;
	interface Review {
		review: string; origin: string; account: string; saved: boolean;
		active: number | null; paths: Paths;
		versions: { version: number; active: boolean; paths: Paths }[];
	}
	let { runId }: { runId: string } = $props();
	const request = new Request();
	let review = $state.raw<Review>();
	const refresh = () => request.run(async () => { review = await owner<Review>('preview_task', { runId }); });
	onMount(() => { void refresh(); });

	function save(version?: number | null) {
		void request.run(async () => {
			review = await owner<Review>('save_task', { runId, review: review?.review, version, confirmed: true });
			request.message = version === null ? 'Procedure disabled.' : 'Procedure saved and activated.';
		});
	}
</script>

{#snippet paths(steps: Paths)}
	<div class="grid-two">
		{#each Object.entries(steps) as [key, list] (key)}
			<div class="a-inset">
				<h3>{key === 'cases' ? 'Check previous requests' : 'Open an empty form'}</h3>
				<ol class="list-decimal pl-5 text-sm">
					{#each list as step, index (index)}
						<li>{title(step.role)} · {visible(step.name)}</li>
					{/each}
				</ol>
			</div>
		{/each}
	</div>
{/snippet}

<div class="stack">
	<div class="between">
		<Button href={href('tasks', runId)} variant="ghost"><ArrowLeft data-icon="inline-start" /> Back to task</Button>
		<Button variant="outline" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
	</div>
	<Feedback state={request} hint="Only verified support requests with a complete route can be reused." />
	{#if review}
		<section class="panel stack">
			<h2>Support procedure</h2>
			<p class="a-meta">{review.origin} · {visible(review.account)}</p>
			<p>Toro remembers the navigation steps only. Each new submission will still need your approval.</p>
			{@render paths(review.paths)}
			<div class="a-actions">
				{#if !review.saved}
					<Confirm label="Save and activate" variant="default" description="Use these steps for future support requests on this account." disabled={request.busy} confirm={() => save()} />
				{/if}
				{#if review.active}
					<Confirm label="Disable procedure" variant="destructive" description="Stop using these steps for future support requests." disabled={request.busy} confirm={() => save(null)} />
				{/if}
			</div>
		</section>
		{#if review.versions.length}
			<section class="panel stack">
				<h2>Version history</h2>
				<PageList items={review.versions} keyOf={v => v.version} empty="No previous versions">
					{#snippet row(v)}
						<div class="record stack">
							<div class="between">
								<h3>Version {v.version}</h3>
								{#if v.active}
									<Badge>Active</Badge>
								{:else}
									<Confirm label={'Restore version ' + v.version} disabled={request.busy} description="Replace the active steps on this account." confirm={() => save(v.version)} />
								{/if}
							</div>
							{@render paths(v.paths)}
						</div>
					{/snippet}
				</PageList>
			</section>
		{/if}
	{/if}
</div>
