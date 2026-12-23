<script lang="ts">
	import { href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { owner, title, type Request } from './shared.svelte';
	import type { Limits, ProcedureRun, Usage } from './procedures';
	import Confirm from './Confirm.svelte';

	let { run, task = false, request, reload }: {
		run: ProcedureRun; task?: boolean; request: Request; reload: () => Promise<void>;
	} = $props();

	function extra(usage: Usage) {
		const stop = usage.stop;
		const increments: Limits = { models: 5, tools: 10, activeMs: 60000, tokens: 10000 };
		if (!stop || !Object.hasOwn(increments, stop)) return;
		const value = increments[stop as keyof Limits];
		const addition = { models: 0, tools: 0, activeMs: 0, tokens: 0, [stop]: value };
		const label = stop === 'activeMs' ? '60 seconds' : value + ' ' + (stop === 'models' ? 'model calls' : stop);
		return {
			label,
			extend: () => request.run(async () => {
				await owner('extend', { runId: run.id, expectedCount: usage.extensions.length, addition });
				await reload();
				request.message = 'Additional allowance applied. Toro is retrying this run.';
			})
		};
	}
	let usage = $derived(run.usage);
	let extension = $derived(usage && run.status === 'review' && extra(usage));
</script>

<div class="record stack">
	<div class="a-row">
		<div class="a-info">
			<strong>{title(run.result || run.step || run.status)}</strong>
			<p class="a-meta">{run.id} · {title(run.status)}</p>
		</div>
		{#if run.demo}<Badge>Teaching · {title(run.demo.phase)}</Badge>{/if}
		{#if task}<Button size="sm" variant="outline" href={href('tasks', run.id)}>Task</Button>{/if}
		<Button size="sm" variant={run.demo ? 'default' : 'outline'} href={href('runs', run.id)}>{run.demo ? 'Continue teaching' : 'Open run'}</Button>
	</div>
	{#if usage}
		<div class="a-meta">
			<span>{title(usage.mode)}</span>
			<span>Model calls {usage.models}/{usage.limits.models}</span>
			<span>Tools {usage.tools}/{usage.limits.tools}</span>
			<span>Active {Math.round(usage.activeMs / 1000)}/{usage.limits.activeMs / 1000}s</span>
			<span>Tokens {usage.tokens ?? '—'}/{usage.limits.tokens}</span>
		</div>
		{#if usage.extensions.length}
			<details>
				<summary>Extensions ({usage.extensions.length})</summary>
				{#each usage.extensions as extra, index (index)}
					<p class="a-meta">+{extra.models} model calls · +{extra.tools} tools · +{extra.activeMs / 1000}s · +{extra.tokens} tokens</p>
				{/each}
			</details>
		{/if}
		{#if usage.stop}
			<div class="a-row">
				<strong>Stopped · {title(usage.stop)}</strong>
				{#if extension}
					<Confirm label={'Add ' + extension.label} description="Extend the allowance and retry this run. Actions still require approval."
						confirm={extension.extend} disabled={request.busy} />
				{/if}
			</div>
		{/if}
	{/if}
</div>
