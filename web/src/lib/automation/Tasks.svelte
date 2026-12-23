<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, ArrowRight, Bus, Headset, MonitorPlay, Plus, ReceiptText, RefreshCw } from '@lucide/svelte';
	import { api, go, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { active, asDate, owner, Request, tasksPath, title, visible } from './shared.svelte';
	import type { TaskSummary } from './tasks';
	import Feedback from './Feedback.svelte';
	import PageList from './PageList.svelte';
	import TaskDetails from './TaskDetails.svelte';

	let { focusId }: { focusId?: string } = $props();
	const request = new Request();
	const templates = {
		travel: { icon: Bus, name: 'Plan a trip', goal: 'Book a FlixBus ticket to Amsterdam for the dates of the hostel reservation in my email.' },
		support: { icon: Headset, name: 'Contact support', goal: 'Open a support ticket with Luce Demo about invoice FX-4587 being charged twice.' },
		invoice: { icon: ReceiptText, name: 'Prepare an invoice', goal: 'Prepare an invoice for Rudy for “Design services”, €560 total.' }
	};
	type Proposal = { id: string; goal: string };
	type Results = { items: (TaskSummary & { createdAt: string })[]; page: number; total: number };
	const size = 8;
	let result = $state.raw<Results>();
	let lookup = $state.raw(new Request());
	let filtering: ReturnType<typeof setTimeout>;
	let proposals = $state.raw<Proposal[]>([]);
	let goal = $state('');
	let query = $state('');
	let status = $state('all');
	const attention = (t: TaskSummary) => ['review', 'uncertain'].includes(t.status) || (t.pending && t.pending.kind !== 'browser');
	function find(page: number) {
		const current = lookup = new Request();
		current.loaded = !!result;
		void current.run(async () => {
			const rows = await api<Results>(tasksPath + '/page', 'POST', { page, size, search: query.trim(), status });
			if (lookup === current) result = rows;
		});
	}
	function filter() {
		clearTimeout(filtering);
		filtering = setTimeout(() => find(1), 200);
	}
	function refresh() {
		if (!focusId && !lookup.busy) find(result?.page ?? 1);
		void request.run(async () => {
			proposals = (await owner<{ proposals: Proposal[] }>('list')).proposals;
		});
	}

	async function start(id: string) {
		const result = await owner<{ runId: string }>('accept_task', { id });
		go('tasks', result.runId);
	}
	const create = () => request.run(async () => {
		const result = await api<{ data: Proposal }>('/api/tools/propose_browser_task', 'POST', { goal: goal.trim() });
		go('tasks', 'review-' + result.data.id);
	});

	onMount(() => {
		if (focusId && !focusId.startsWith('review-')) return;
		refresh();
		const timer = setInterval(() => {
			if (!document.hidden && request.loaded && !request.error) refresh();
		}, 12000);
		return () => { clearInterval(timer); clearTimeout(filtering); };
	});
</script>

{#if focusId === 'new'}
	<div class="stack">
		<div><Button variant="ghost" href={href('tasks')}><ArrowLeft data-icon="inline-start" /> All tasks</Button></div>
		<section class="panel stack">
			<h2>New browser task</h2>
			<p class="muted text-sm">Choose an example to edit or describe a trip, support request or invoice in English or Italian. The installed sites use demo data.</p>
			<div class="templates">
				{#each Object.values(templates) as template (template.name)}
					{const Icon = $derived(template.icon)}
					<Button variant="outline" size="lg" onclick={() => goal = template.goal}>
						<Icon data-icon="inline-start" />{template.name}
					</Button>
				{/each}
			</div>
			<form onsubmit={e => { e.preventDefault(); void create(); }}>
				<Field.Group>
					<Field.Field>
						<Field.Label for="task-goal">What should Toro do?</Field.Label>
						<Textarea id="task-goal" rows={5} bind:value={goal} placeholder="Prepare an invoice for Rudy…" required minlength={8} maxlength={1024} />
						<Field.Description>Leave out passwords, verification codes and URLs. You’ll review the proposal before the browser starts.</Field.Description>
					</Field.Field>
					<Feedback state={request} />
					<div><Button type="submit" disabled={request.busy || goal.trim().length < 8}>Review task <ArrowRight data-icon="inline-end" /></Button></div>
				</Field.Group>
			</form>
		</section>
	</div>
{:else if focusId && !focusId.startsWith('review-')}
	<TaskDetails runId={focusId} />
{:else}
	<div class="stack">
		<div class="between">
			<div class="row">
				{#if focusId}<Button variant="ghost" href={href('tasks')}><ArrowLeft data-icon="inline-start" /> All tasks</Button>{/if}
				<Button variant="outline" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
			</div>
			<Button href={href('tasks', 'new')}><Plus data-icon="inline-start" /> New task</Button>
		</div>
		<Feedback state={request} hint="Browser tasks need a private connection and the browser, supervision and tasks features enabled on the server." />
		{#if request.loaded && (proposals.length || focusId)}
			<section class="panel stack">
				<h2>Review before starting</h2>
				<p class="muted text-sm">Toro will prepare the request on the demo site. Each booking, payment or submission still needs your decision.</p>
				<PageList items={proposals.filter(p => !focusId || focusId === 'review-' + p.id)} keyOf={p => p.id}
					empty="This proposal is no longer pending." hint="Check your recent tasks before starting another.">
					{#snippet row(p)}
						<div class="record a-row">
							<strong class="a-info">{visible(p.goal)}</strong>
							<div class="a-actions">
								<Button variant="destructive" disabled={request.busy} onclick={() => request.run(async () => {
									await owner('reject_task', { id: p.id });
									proposals = proposals.filter(item => item.id !== p.id);
									if (focusId) go('tasks');
								})}>Discard</Button>
								<Button disabled={request.busy} onclick={() => request.run(() => start(p.id))}>Start task</Button>
							</div>
						</div>
					{/snippet}
				</PageList>
			</section>
		{/if}
		{#if !focusId}
			<section class="panel stack">
				<div class="a-filters">
					<Input type="search" aria-label="Search tasks" placeholder="Search goal, type or ID…" maxlength={1024} bind:value={query} oninput={filter} />
					<Select.Root aria-label="Filter by status" bind:value={status} onchange={filter}>
						<Select.Option value="all">All statuses</Select.Option>
						<Select.Option value="waiting">Needs attention</Select.Option>
						<Select.Option value="active">In progress</Select.Option>
						<Select.Option value="closed">Closed</Select.Option>
					</Select.Root>
				</div>
				<Feedback state={lookup} />
				{#if result}
					{const filtered = $derived(query.trim() || status !== 'all')}
					<PageList items={result.items} keyOf={t => t.runId} {size}
						pagination={{ page: result.page, total: result.total, change: find, busy: lookup.busy }}
						empty={filtered ? 'No matching tasks' : 'No browser tasks yet'}
						hint={filtered ? 'Try another search or filter.' : 'Create a trip, invoice or support request to follow its progress here.'}>
						{#snippet row(t)}
							{const Icon = $derived(templates[t.kind].icon)}
							<div class="record a-row">
								<div class="a-icon"><Icon /></div>
								<div class="a-info">
									<div class="a-meta">{title(t.kind)} · {asDate(t.createdAt)}</div>
									<a href={href('tasks', t.runId)}>{visible(t.goal)}</a>
									<p class="muted text-sm">{visible(t.pending?.question || t.summary)}</p>
								</div>
								<Badge variant={attention(t) ? 'default' : 'secondary'}>{title(t.pending?.kind || t.status)}</Badge>
								{#if active(t.status)}
									<Button size="sm" variant="outline" href={href('runs', t.runId)}><MonitorPlay data-icon="inline-start" /> Browser</Button>
								{/if}
								<Button size="icon-sm" variant="ghost" href={href('tasks', t.runId)} aria-label="Open task"><ArrowRight /></Button>
							</div>
						{/snippet}
					</PageList>
				{/if}
			</section>
		{/if}
	</div>
{/if}

<style>
	.templates { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: .75rem; }
</style>
