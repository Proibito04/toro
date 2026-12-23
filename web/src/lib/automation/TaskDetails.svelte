<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, MonitorPlay, RefreshCw } from '@lucide/svelte';
	import { api, apiBlob, href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { active, asDate, Request, tasksPath, title, visible } from './shared.svelte';
	import { approvals, type Task, type Effect } from './tasks';
	import Confirm from './Confirm.svelte';
	import Feedback from './Feedback.svelte';
	import TaskFields from './TaskFields.svelte';
	import Values from './Values.svelte';

	let { runId }: { runId: string } = $props();
	const request = new Request();
	let path = $derived(tasksPath + '/' + encodeURIComponent(runId));
	let task = $state.raw<Task>();
	let pending = $derived(task?.pending);
	let sent = $derived(task?.effects.some(e => e.kind !== 'remote_draft' && ['claimed', 'verified', 'uncertain'].includes(e.state)));
	let corrections = $derived(task?.corrections.filter(f => !pending?.fields?.some(asked => asked.name === f.name)) ?? []);
	let references = $state<Record<string, string>>({});
	let now = $state(Date.now());
	let version = 0;
	let polling = false;
	let stale = $state(false);
	let reviewAfter = $state(0);
	const refresh = () => request.run(async () => {
		version++;
		task = await api<Task>(path);
		stale = false;
	});
	async function poll() {
		if (polling || document.hidden || !task || request.busy) return;
		polling = true;
		const seen = version;
		try {
			const latest = await api<Task>(path);
			if (seen !== version) return;
			stale = false;
			if (JSON.stringify(task) !== JSON.stringify(latest)) {
				const prev = pending?.effect;
				if (prev && (prev.hash !== latest.pending?.effect?.hash || prev.id !== latest.pending.effect.id)) {
					request.message = 'The proposal changed. Review it again before confirming.';
					reviewAfter = Date.now() + 1500;
				}
				task = latest;
			}
		} catch {
			if (seen === version) stale = true;
		} finally {
			polling = false;
		}
	}
	onMount(() => {
		void refresh();
		const clock = setInterval(() => now = Date.now(), 1000);
		const timer = setInterval(() => { if (task && active(task.status)) void poll(); }, 3500);
		document.addEventListener('visibilitychange', poll);
		return () => {
			version++;
			clearInterval(timer);
			clearInterval(clock);
			document.removeEventListener('visibilitychange', poll);
		};
	});
	function respond(action: string, input: unknown = {}, endpoint = 'respond') {
		if (!task || stale) return;
		const revision = task.revision;
		void request.run(async () => {
			version++;
			task = await api<Task>(path + '/' + endpoint, 'POST', { revision, action, input });
		});
	}
	function download(id: string) {
		void request.run(async () => {
			const blob = await apiBlob(path + '/documents/' + encodeURIComponent(id));
			const link = document.createElement('a');
			link.href = URL.createObjectURL(blob);
			link.download = 'toro-' + id.replace(/[^\w-]/g, '_') + (blob.type === 'application/pdf' ? '.pdf' : '');
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 60000);
		});
	}
	let blocked = $derived(stale || request.busy);
</script>

{#snippet proposal(effect: Effect)}
	<div>
		<Values values={{ site: effect.origin, account: effect.account, ...(effect.reference && { reference: effect.reference }) }} />
		<Values values={effect.payload} />
	</div>
{/snippet}

<div class="stack">
	<div class="between">
		<Button variant="ghost" href={href('tasks')}><ArrowLeft data-icon="inline-start" /> All tasks</Button>
		<Button variant="outline" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
	</div>
	<Feedback state={request} />
	{#if stale}<p role="alert" class="error">Unable to refresh this task. Check the connection before making a decision.</p>{/if}
	{#if task}
		<section class="panel stack">
			<div class="between">
				<div class="row"><Badge>{title(task.kind)}</Badge><Badge variant="secondary">{title(task.status)}</Badge></div>
				<span class="a-meta">{task.runId} · Revision {task.revision}</span>
			</div>
			<h2>{visible(task.goal)}</h2>
			<p>{visible(task.summary)}</p>
			<div class="a-actions">
				<Button href={href('runs', runId)}><MonitorPlay data-icon="inline-start" />{active(task.status) ? 'Open browser' : 'Run details'}</Button>
				{#if task.kind === 'support' && task.status === 'succeeded' && task.workflow.available && task.workflow.steps > 0}
					<Button href={href('procedures', runId)} variant="outline">Review reusable steps</Button>
				{/if}
				{#if task.result?.startsWith('navigation_')}
					<Button href={href('procedures')} variant="outline">Review limits</Button>
				{/if}
			</div>
		</section>
		{#key (pending?.fields?.length ? JSON.stringify(pending.fields) : task.revision) + '/' + (pending?.effect?.id ?? '') + '/' + (pending?.effect?.hash ?? '')}
			{#if pending}
				{const effect = $derived(pending.effect)}
				<section class="panel stack">
					<p class="eyebrow">{title(pending.kind)}</p>
					<h2>{visible(pending.question)}</h2>
					{#if effect}
						<h3>{title(effect.kind)}</h3>
						{@render proposal(effect)}
					{/if}
					{#if pending.fields?.length && pending.actions.includes('answer')}
						<TaskFields fields={pending.fields} busy={blocked} send={values => respond('answer', { values })} />
					{/if}
					{#each pending.options ?? [] as option (option.id)}
						<div class="a-inset stack">
							<h3>{visible(option.label)}</h3>
							{#if option.details}
								{const requested = $derived(option.details.richiesti)}
								{const found = $derived(option.details.trovati)}
								{#if requested && found && typeof requested === 'object' && typeof found === 'object'}
									{const differences = $derived(Object.keys(requested).filter(name => Object.hasOwn(found, name) && JSON.stringify(Reflect.get(requested, name)) !== JSON.stringify(Reflect.get(found, name))))}
									{#if differences.length}<p class="error">Different values for {differences.map(visible).join(', ')}</p>{/if}
								{/if}
								<Values values={option.details} />
							{/if}
							{#if pending.actions.includes('choose')}
								<div><Button variant="outline" aria-label={'Choose ' + visible(option.label)} disabled={blocked} onclick={() => respond('choose', { option: option.id })}>Choose</Button></div>
							{/if}
						</div>
					{/each}
					{#if task.screen}
						<div class="between">
							<span>{task.screen.origin}</span>
							<Button href={href('runs', runId)}>Continue on site</Button>
						</div>
					{:else if pending.actions.includes('returned')}
						<p class="muted text-sm">This browser session ended. Toro can check the site and reopen the handoff if needed.</p>
						<div><Button disabled={blocked} onclick={() => respond('returned')}>Check site again</Button></div>
					{/if}
					{#if effect && pending.actions.includes('approve')}
						{const expired = $derived(now >= Date.parse(effect.expiresAt))}
						<p class="a-meta">{expired ? 'Proposal expired. Refresh to check for a new one.' : 'Valid until ' + asDate(effect.expiresAt)}</p>
						<div class="a-actions">
							<Confirm label={approvals[effect.kind][0]} description={approvals[effect.kind][1]} disabled={blocked || expired || reviewAfter > now} variant="default"
								confirm={() => respond('approve', { effectId: effect.id, hash: effect.hash }, 'decision')}>
								{@render proposal(effect)}
							</Confirm>
						</div>
					{/if}
					<div class="a-actions">
						{#if pending.actions.includes('accept_review')}
							<Confirm label="Confirm review" description="Continue with the details you’ve checked." disabled={blocked} variant="default"
								confirm={() => respond('accept_review', { checkpoint: pending?.checkpoint }, 'decision')} />
						{/if}
						{#if pending.actions.includes('keep_draft')}
							<Button variant="outline" disabled={blocked} onclick={() => respond('keep_draft')}>Keep draft</Button>
						{/if}
						{#if pending.actions.includes('reject')}
							<Confirm variant="destructive" label="Stop request" disabled={blocked} confirm={() => respond('reject')}
								description={sent ? 'Stopping here leaves existing actions on the site in place.' : 'Reject this request and stop further work.'} />
						{/if}
					</div>
				</section>
			{/if}
			{#if task.outcome}
				<section class="panel stack"><h2>Outcome</h2><Values values={task.outcome} {download} /></section>
			{/if}
			{#each task.effects.filter(e => e.id !== pending?.effect?.id) as effect (effect.id)}
				<details class="panel" open={effect.state === 'uncertain'}>
					<summary>{title(effect.kind)} · {title(effect.state)}</summary>
					{@render proposal(effect)}
					{#if task.status === 'uncertain' && effect.state === 'uncertain'}
						<Field.Group>
							<Field.Field>
								<Field.Label for={effect.id}>Receipt from the site</Field.Label>
								<Input id={effect.id} autocomplete="off" maxlength={80} placeholder="AB-1234" bind:value={references[effect.id]} />
								<Field.Description>Leave this unresolved if you cannot verify a matching receipt. Toro will keep the request stopped.</Field.Description>
							</Field.Field>
							<div><Confirm label="Record receipt" description="Confirm you checked the site, account and receipt independently."
								disabled={blocked || !/^[A-Z]{2,5}-\d{3,10}(?:[-/]\d{1,10})*$/.test(references[effect.id]?.trim() ?? '')}
								confirm={() => respond('record_receipt', { effectId: effect.id, hash: effect.hash, checked: true, reference: references[effect.id].trim() }, 'receipt')}>
								<strong>{references[effect.id]}</strong>
							</Confirm></div>
						</Field.Group>
					{/if}
				</details>
			{/each}
			{#if task.facts.length}
				<section class="panel stack">
					<h2>Request details</h2>
					{#each task.facts as fact (fact.name)}
						<div>
							<Values values={{ [fact.name]: fact.value }} />
							<p class="a-meta">Source · {title(fact.source)}</p>
						</div>
					{/each}
				</section>
			{/if}
			{#if active(task.status) && !sent && corrections.length}
				<details class="panel">
					<summary>Correct request details</summary>
					<p class="muted text-sm mb-4">Only changed fields will be sent. Corrections invalidate previous proposals.</p>
					<TaskFields fields={corrections} known={Object.fromEntries(task.facts.map(fact => [fact.name, fact.value]))}
						busy={blocked} send={values => respond('answer', { values })} />
				</details>
			{/if}
		{/key}
		{#if task.reviews.length}
			<section class="panel stack">
				<h2>Review history</h2>
				{#each task.reviews as review, index (index)}
					<div>
						<h3>{title(review.checkpoint)}</h3>
						<p class="a-meta">{title(review.outcome)} · {review.source}</p>
						{#if review.note}<p>{visible(review.note)}</p>{/if}
					</div>
				{/each}
			</section>
		{/if}
	{/if}
</div>
