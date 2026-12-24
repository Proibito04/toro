<script lang="ts">
	import { CircleCheck, FlaskConical, TriangleAlert } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { visible } from '../shared.svelte.js';
	import AutomationPreview from './AutomationPreview.svelte';
	import { library, type Builder } from './builder.svelte.js';
	import Changes from './Changes.svelte';
	import { stepNumber, stepTitle } from './definition.js';
	import Issues from './Issues.svelte';
	import { categoryNames, dataNames, integrationNames } from './labels.js';
	import ProblemList from './ProblemList.svelte';
	import { describeTrigger } from './schedule.js';

	let { builder }: { builder: Builder } = $props();
	const id = $props.id();
	let review = $derived(builder.review);
	let summary = $derived(review?.simulation.review);
	// With a schema error the server may return the incomplete, unparsed draft.
	let plan = $derived(review?.simulation.validation.valid ? review.definition : review?.simulation.validation.definition);
	let steps = $derived(plan?.checklist ?? []);
	let disabled = $derived(builder.simulating || builder.publishing || !builder.definition.checklist.length);
	let missing = $derived([...new Set([
		...(summary?.missingCapabilities ?? []), ...(review?.simulation.validation.missingCapabilities ?? [])
	])]);
	let recipients = $derived(summary?.recipients.map(({ channel, recipient, requiresApproval }) => ({
		channel: categoryNames[channel] ?? channel, requiresApproval,
		recipient: channel === 'telegram' && recipient === 'owner' ? 'Me (owner)' : recipient || 'Recipient unavailable'
	})) ?? []);
	const nameOf = (stepId: string) => {
		const index = steps.findIndex(step => step.id === stepId);
		return index < 0 ? stepId : `${stepNumber(index)} ${stepTitle(steps[index], library.action(steps[index].action))}`;
	};
	function occurrence(at: string, timeZone?: string) {
		try {
			return new Intl.DateTimeFormat('en-GB', {
				timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
				hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
			}).format(new Date(at));
		} catch {
			// A browser may not know a time zone supported by the scheduler.
			return at;
		}
	}
	function siteName(id: string) {
		const site = library.capabilities?.sites.find(site => site.siteId === id);
		return site?.origin ? `${id} · ${site.origin}` : id;
	}
</script>

{#snippet list(title: string, items: string[], none: string)}
	<div>
		<dt>{title}</dt>
		{#each items.slice(0, 5) as item, i (i)}<dd><bdi>{visible(item)}</bdi></dd>{:else}<dd class="muted">{none}</dd>{/each}
		{#if items.length > 5}
			{let open = $state(false)}
			<dd>
				<details bind:open>
					<summary>Show {items.length - 5} more<span class="sr-only"> in {title}</span></summary>
					{#if open}
						{#each items.slice(5) as item, i (i)}<p><bdi>{visible(item)}</bdi></p>{/each}
					{/if}
				</details>
			</dd>
		{/if}
	</div>
{/snippet}

<div class="stack">
	{#if builder.reviewError}<p class="error" role="alert">{visible(builder.reviewError)}</p>{/if}
	{#if review && summary}
		{const { validation } = $derived(review.simulation)}
		{const warnings = $derived(validation.issues.filter(issue => issue.severity === 'warning'))}
		{#if !builder.reviewCurrent}
			<div class="notice between" role="status">
				<span>The draft changed after this simulation. Simulate again to review the current draft.</span>
				<Button variant="outline" size="sm" {disabled} onclick={builder.simulate}>Simulate again</Button>
			</div>
		{/if}
		<section class="panel stack" aria-labelledby={id}>
			<div class="between">
				<div class="row">
					{#if builder.ready}<CircleCheck size={20} class="text-primary" aria-hidden="true" />
					{:else}<TriangleAlert size={20} class="text-destructive" aria-hidden="true" />{/if}
					<h3 {id}>{!builder.reviewCurrent ? 'Previous simulation' : builder.ready ? 'What you are approving' : 'Not ready for approval'}</h3>
				</div>
				<Badge variant="outline">Draft revision {review.revision}</Badge>
			</div>
			{#if builder.ready}
				<p class="text-sm">Approving this plan {review.previous ? 'replaces the active version' : 'enables the first version'}.
					{#if summary.approvalSteps.length}Steps listed under “Approval during runs” still need your permission each time they run.{/if}</p>
			{:else if builder.reviewCurrent}
				<p class="text-sm">Fix these problems, then simulate again. Nothing can be enabled before that.</p>
				{const errors = $derived(validation.issues.filter(issue => issue.severity === 'error'))}
				{#if errors.length}<ProblemList {builder} issues={errors} />{/if}
				{#each review.simulation.steps.filter(step => step.status === 'error') as step (step.stepId)}
					<p class="text-sm">Step {visible(nameOf(step.stepId))} could not be simulated.</p>
				{/each}
			{/if}
			{#if warnings.length}<Issues issues={warnings} {steps} />{/if}
			{#if missing.length}
				<p class="error">Unavailable integrations · {missing.map(item => integrationNames[item] ?? item).join(', ')}</p>
			{/if}
			{#if plan}
				<dl>
					<div>
						<dt>When it runs</dt>
						<dd>{visible(describeTrigger(plan.trigger))}</dd>
						{#if plan.trigger.kind === 'cron'}
							<dd class="muted">{plan.trigger.misfire === 'skip' ? 'Skip missed runs.' : 'Run once if Toro missed a scheduled run.'}</dd>
						{/if}
					</div>
					{#if plan.trigger.kind === 'cron'}
						<div>
							<dt>Next scheduled runs</dt>
							{#each review.next as at (at)}
								<dd><time datetime={at}>{occurrence(at, plan.trigger.timezone)}</time></dd>
							{:else}<dd class="muted">Unavailable until the schedule is valid</dd>{/each}
						</div>
					{/if}
					{@render list('Accounts', summary.accounts, 'None')}
					{@render list('Websites', summary.sites.map(siteName), 'None')}
					{@render list('Data Toro reads', summary.dataAccessed.map(item => dataNames[item] ?? item), 'None')}
					{@render list('Expected files and folders', summary.expectedFiles, 'None')}
					<div>
						<dt>Recipients</dt>
						{#each recipients as { channel, recipient, requiresApproval }, i (i)}
							<dd class="row">
								<span>{channel} · <bdi>{visible(recipient)}</bdi></span>
								<Badge variant={requiresApproval ? 'secondary' : 'outline'}>{requiresApproval ? 'Needs approval' : 'Sends without asking'}</Badge>
							</dd>
						{:else}<dd class="muted">Sends no messages</dd>{/each}
					</div>
					<div>
						<dt>AI decisions</dt>
						{#each summary.aiDecisions as { stepId, instruction }, i (i)}
							<dd>
								{const name = $derived(visible(nameOf(stepId)))}
								{#if instruction}
									<details>
										<summary>{name}<span class="sr-only"> · AI instructions</span></summary>
										<p class="muted whitespace-pre-wrap">{visible(instruction)}</p>
									</details>
								{:else}{name}{/if}
							</dd>
						{:else}<dd class="muted">None</dd>{/each}
					</div>
					{@render list('Approval during runs', summary.approvalSteps.map(nameOf), 'No steps need separate approval')}
				</dl>
			{:else}
				<p class="muted text-sm">The schedule and permissions will appear once Toro can read the entire draft.</p>
			{/if}
		</section>
		{#if review.previous && plan}
			<section class="panel stack versions" aria-labelledby={id + '-changes'}>
				<h3 id={id + '-changes'}>Changes from {builder.baseRevision ? 'version ' + builder.baseRevision : 'the active version'}</h3>
				{#if builder.changes.length}
					{const versions = $derived([...steps, ...review.previous.checklist])}
					<Changes changes={builder.changes.slice(0, 5)} steps={versions} />
					{#if builder.changes.length > 5}
						{let open = $state(false)}
						<details bind:open>
							<summary>Show remaining changes ({builder.changes.length - 5})</summary>
							{#if open}<Changes changes={builder.changes.slice(5)} steps={versions} />{/if}
						</details>
					{/if}
				{:else}<p class="muted text-sm">This draft matches the active version.</p>{/if}
			</section>
		{/if}
	{:else}
		<section class="panel start">
			<FlaskConical size={26} aria-hidden="true" />
			<h3>See what this automation would do</h3>
			<p class="muted">A simulation uses sample data. It sends no messages, submits no forms and changes no accounts or files. You can review the results before enabling the plan.</p>
			<Button {disabled} onclick={builder.simulate}>{builder.simulating ? 'Simulating…' : 'Simulate'}</Button>
			{#if !builder.definition.checklist.length}<p class="muted text-sm">Add at least one step first.</p>{/if}
		</section>
	{/if}
	<AutomationPreview {builder} {review} />
</div>

<style>
	dl { display: grid; font-size: .88rem; }
	dl > div { display: grid; grid-template-columns: minmax(8rem, 12rem) minmax(0, 1fr); gap: .25rem 1rem; padding-block: .65rem; border-top: 1px solid var(--border); }
	dt { color: var(--muted-foreground); }
	dd { grid-column: 2; overflow-wrap: anywhere; }
	summary { font-size: .88rem; font-weight: 500; padding-block: .2rem; }
	details[open] > summary { margin-bottom: .35rem; }
	:global(.dark) .versions :global(ins) { color: var(--salvia); }
	.start { display: grid; justify-items: center; gap: .7rem; padding-block: 2.6rem; text-align: center; font-size: .9rem; }
	.start p { max-width: 30rem; }
	@container builder-main (max-width: 34rem) {
		dl > div { grid-template-columns: minmax(0, 1fr); }
		dt { font-weight: 600; }
		dd { grid-column: 1; }
	}
</style>
