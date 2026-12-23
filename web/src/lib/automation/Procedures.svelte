<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, ArrowRight, BookOpen, MonitorPlay, Plus, RefreshCw } from '@lucide/svelte';
	import { api, go, href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { asDate, automationsPath, owner, Request, title } from './shared.svelte';
	import type { Automation } from './definitions';
	import type { Account, Library } from './procedures';
	import Budget from './Budget.svelte';
	import Confirm from './Confirm.svelte';
	import Feedback from './Feedback.svelte';
	import PageList from './PageList.svelte';
	import SupportProcedure from './SupportProcedure.svelte';
	import Workflow from './Workflow.svelte';

	let { focusId }: { focusId?: string } = $props();
	const request = new Request();
	let library = $state.raw<Library>();
	let configs = $state.raw<Automation[]>([]);
	let selection = $state('latest');
	let workflow = $derived(focusId?.startsWith('wfl_'));
	let support = $derived(focusId?.startsWith('run_'));
	let account = $derived(library?.accounts.find(a => a.automationId === focusId));
	const enabled = (a: Account) => configs.some(c => c.id === a.automationId && c.revision === a.revision && c.enabled && c.mode === 'live');
	const load = async () => {
		[library, configs] = await Promise.all([owner<Library>('list'), api<Automation[]>(automationsPath)]);
	};
	const refresh = () => request.run(load);
	onMount(() => {
		if (!support && !workflow) void refresh();
	});
	function action(a: Account, op: 'check' | 'forget' | 'enable_repair' | 'teach' | 'learn') {
		const args = { automationId: a.automationId, revision: a.revision };
		void request.run(async () => {
			if (op === 'teach' || op === 'learn') {
				const result = await owner<{ runId: string }>('start', { ...args, mode: op, selection });
				go('runs', result.runId);
				return;
			}
			if (op === 'check') {
				const result = await owner<{ status: string }>(op, args);
				request.message = result.status === 'signed_in' ? 'Account verified.' :
					result.status === 'mismatch' ? 'The signed-in account does not match the configuration.' : 'Sign in when you start a run.';
			} else {
				await owner(op, { ...args, confirmed: true });
				request.message = op === 'forget' ? 'Local session removed. Saved procedures remain available.' : 'Automatic repairs re-enabled.';
			}
			await load();
		});
	}
</script>

{#if focusId && support}
	<SupportProcedure runId={focusId} />
{:else if focusId && workflow}
	<Workflow workflowId={focusId} />
{:else}
	<div class="stack">
		<div class="between">
			{#if focusId}
				<Button variant="ghost" href={href('procedures')}><ArrowLeft data-icon="inline-start" /> All procedures</Button>
			{:else}
				<Button href={href('procedures', 'new')}><MonitorPlay data-icon="inline-start" /> Teach Toro</Button>
			{/if}
			<Button variant="outline" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
		</div>
		<Feedback state={request} hint="Use the private Toro address with browser automation and learning enabled." />
		{#if library && account}
			{const current = $derived(account)}
			<section class="panel stack">
				<div class="between">
					<div>
						<h2>{current.name}</h2>
						<p class="a-meta">{current.provider} · {current.maskedAccount} · Revision {current.revision}</p>
					</div>
					<Button href={href('automations', current.automationId)} variant="outline">Configuration</Button>
				</div>
				{#if enabled(current)}
					<p>Sign in on the demo portal first. Start recording in the remote browser, point to controls and click through the steps. You’ll review the document before Toro saves a candidate.</p>
					<Field.Group>
						<Field.Field>
							<Field.Label for="bill-selection">Which bill should Toro find?</Field.Label>
							<Select.Root id="bill-selection" bind:value={selection}>
								<Select.Option value="latest">Latest billing period</Select.Option>
								<Select.Option value="requested">Bill named by the verified source</Select.Option>
							</Select.Root>
						</Field.Field>
					</Field.Group>
					<div class="a-actions">
						<Confirm label="Start demonstration" variant="default" disabled={request.busy}
							description="Start one live run. Any message about the verified bill requires a separate approval."
							confirm={() => action(current, 'teach')} />
						<Confirm label="Learn with assistance" disabled={request.busy}
							description="Let the configured local assistant discover the steps. Any message requires a separate approval."
							confirm={() => action(current, 'learn')} />
					</div>
				{:else}
					<p>Set the bill automation to live mode, review the saved revision and enable it before starting a demonstration.</p>
				{/if}
			</section>
			<section class="panel stack">
				<h2>Portal session</h2>
				<p class="a-meta">Last verified · {asDate(current.verifiedAt)}</p>
				<div class="a-actions">
					<Button variant="outline" disabled={request.busy} onclick={() => action(current, 'check')}>Check session</Button>
					{#if current.suspended}
						<Confirm label="Re-enable repairs" disabled={request.busy} description="Resume automatic repairs for this account after repeated failures."
							confirm={() => action(current, 'enable_repair')} />
					{/if}
					<Confirm label="Forget session" disabled={request.busy} variant="destructive"
						description="Stop unfinished runs on this account and remove local access. Saved procedures stay in place. The portal may retain its own session."
						confirm={() => action(current, 'forget')} />
				</div>
			</section>
			<section class="panel stack">
				<h2>Recent runs</h2>
				<PageList items={current.runs} keyOf={r => r.id} empty="No runs for this account" size={5}>
					{#snippet row(run)}
						<Budget {run} {request} reload={load} />
					{/snippet}
				</PageList>
			</section>
		{:else if library}
			{#if !focusId && library.proposals.length}
				<div class="panel between">
					<h3>Pending task proposals ({library.proposals.length})</h3>
					<Button variant="outline" href={href('tasks')}>Review tasks <ArrowRight data-icon="inline-end" /></Button>
				</div>
			{/if}
			{#if !focusId && library.taskStops.length}
				<section class="panel stack">
					<h2>Tasks awaiting review</h2>
					<PageList items={library.taskStops} keyOf={r => r.id} empty="No stopped tasks" size={4}>
						{#snippet row(run)}
							<Budget {run} task {request} reload={load} />
						{/snippet}
					</PageList>
				</section>
			{/if}
			{#if !focusId && library.workflows.length}
				<section class="panel stack">
					<h2>Learned procedures</h2>
					<PageList items={library.workflows} keyOf={w => w.id} empty="No saved procedures">
						{#snippet row(item)}
							<div class="record a-row">
								<div class="a-icon"><BookOpen /></div>
								<div class="a-info">
									<a href={href('procedures', item.id)}>{title(item.provider)} · {item.maskedAccount}</a>
									<p class="a-meta">{item.active ? 'Version ' + item.active.number : 'Original steps'} · {item.paused ? 'Paused' : 'Enabled'}</p>
								</div>
								{#if item.candidates}<Badge>{item.candidates} to review</Badge>{/if}
								<Button size="sm" variant="outline" href={href('procedures', item.id)}>Versions <ArrowRight data-icon="inline-end" /></Button>
							</div>
						{/snippet}
					</PageList>
				</section>
			{/if}
			<section class="panel stack">
				<div class="between">
					<h2>{focusId ? 'Choose a bill automation' : 'Bill automations'}</h2>
					<Button variant="outline" href={href('automations', 'new-bill')}><Plus data-icon="inline-start" /> New bill</Button>
				</div>
				{#if library.accounts.length}
					<PageList items={library.accounts} keyOf={a => a.automationId} empty="No accounts">
						{#snippet row(a)}
							<div class="record a-row">
								<div class="a-info">
									<a href={href('procedures', a.automationId)}>{a.name}</a>
									<p class="a-meta">{a.provider} · {a.maskedAccount} · {enabled(a) ? 'Ready' : 'Requires activation'}</p>
								</div>
								{#each a.runs.filter(run => run.demo) as run (run.id)}
									<Button size="sm" href={href('runs', run.id)}>Continue teaching</Button>
								{/each}
								<Button size="sm" variant="outline" href={href('procedures', a.automationId)}>Open <ArrowRight data-icon="inline-end" /></Button>
							</div>
						{/snippet}
					</PageList>
				{:else}
					<Empty.Root>
						<Empty.Header>
							<Empty.Media variant="icon"><MonitorPlay /></Empty.Media>
							<Empty.Title>Teach a bill download</Empty.Title>
							<Empty.Description>Enable browser learning and the demo history on your server. Create a live bill automation, then review and enable it to start recording.</Empty.Description>
						</Empty.Header>
						<Empty.Content>
							<Button href={href('automations', 'new-bill')}>Set up bill automation</Button>
						</Empty.Content>
					</Empty.Root>
				{/if}
			</section>
		{/if}
	</div>
{/if}
