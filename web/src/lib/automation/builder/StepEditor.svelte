<script lang="ts">
	import { untrack } from 'svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { title } from '../shared.svelte.js';
	import ActionPicker from './ActionPicker.svelte';
	import { library, type Builder, type PlacedIssue } from './builder.svelte.js';
	import ConditionEditor from './ConditionEditor.svelte';
	import { available, changeAction, label, readInput, renameResult, replaceStep, resultFields, resultName, validName, withKey, writeInput } from './definition.js';
	import { showValue } from './fields.js';
	import Issues from './Issues.svelte';
	import { channelOf, errorNames } from './labels.js';
	import StepField from './StepField.svelte';
	import type { Action, Condition, Field as FieldSpec, Step } from './types.js';

	let { builder, index, issues }: { builder: Builder; index: number; issues: PlacedIssue[] } = $props();
	const id = $props.id();
	let steps = $derived(builder.definition.checklist);
	let step = $derived(steps[index]);
	let action = $derived(library.action(step.action));
	let sources = $derived(available(builder.definition, index, library.action));
	let picking = $state(false);
	let naming = $state<string>();
	let more = $state(false);

	// The condition of a check has its own form.
	let fields = $derived(action?.inputFields.filter(({ name }) => name === 'instruction' ? action.aiAssisted : name !== 'condition') ?? []);
	const used = (field: FieldSpec) => field.required || field.name === 'input' || readInput(step, field.name, action) !== undefined || issuesOf(field.name).length > 0 ||
		(field.name === 'account' && action?.category === 'email') || (field.name === 'text' && action?.category !== 'files') || field.name === 'expectedRoute' ||
		// A caption belongs to a document, so both show up together.
		(field.name === 'attachment' && step.caption !== undefined);
	/** Inputs this step needs or already uses. Chosen when it opens, so no field moves away while it is being filled in. */
	let main = $derived.by(() => {
		const all = fields;
		return untrack(() => all.filter(used));
	});
	let extra = $derived(fields.filter(field => !main.includes(field)));
	const own = new Set(['id', 'action', 'title', 'instruction', 'output', 'when', 'requireApproval', 'onError', 'maxRetries', 'input', 'inputs']);
	/** Inputs this action does not know. The server refuses them, so the owner must be able to see and remove them. */
	let unknown = $derived(action ? Object.keys(step).filter(key => !own.has(key) && !action.inputFields.some(field => field.name === key)) : []);
	const under = (field = '') => ['onError', 'maxRetries'].includes(field) || extra.some(({ name }) => name === field);
	/** Problems without a visible input of their own. */
	let general = $derived(issues.filter(({ place: { field } }) => !field || (under(field) ? !more
		: !['instruction', 'title', 'output', 'when', 'condition'].includes(field) && !main.some(({ name }) => name === field))));
	const issuesOf = (name: string) => issues.filter(issue => issue.place.field === name);
	let simulated = $derived(builder.simulated(step.id));
	let ran = $derived(builder.ran(step.id));
	let result = $derived(resultFields(action));

	const edit = (next: Step) => builder.change(definition => replaceStep(definition, index, next));
	const set = (key: string, value: unknown) => edit(withKey(step, key, value));

	function choicesOf({ name }: FieldSpec): { value: string; label: string }[] | undefined {
		const { capabilities } = library;
		if (!capabilities || !action) return;
		if (name === 'account' && action.category === 'email') {
			return capabilities.emailAccounts.map(({ slug, displayName }) => ({ value: slug, label: displayName && displayName !== slug ? `${displayName} (${slug})` : slug }));
		}
		if (name === 'siteId') return capabilities.sites.map(site => ({ value: site.siteId, label: site.available ? site.siteId : site.siteId + ' (unavailable)' }));
		if (name === 'route' || name === 'expectedRoute') {
			const siteId = step.siteId ?? steps.find(item => item.action === 'browser.open')?.siteId;
			return capabilities.sites.find(site => site.siteId === siteId)?.routes?.map(route => ({ value: route, label: label(route) }));
		}
		if (name === 'recipient' && channelOf(step, action) === 'telegram') return [{ value: 'owner', label: 'Me' }];
	}
	function rename() {
		const next = naming?.trim();
		naming = undefined;
		if (next !== undefined && next !== (step.output ?? '') && (!next || validName(next))) builder.change(definition => renameResult(definition, index, next));
	}
	function pick(next: Action) {
		if (next.id !== step.action) edit(changeAction(step, next));
	}
</script>

{#snippet field(spec: FieldSpec)}
	<StepField field={spec} action={step.action} value={readInput(step, spec.name, action)} {steps} issues={issuesOf(spec.name)}
		change={value => edit(writeInput(step, spec.name, value, action))}
		sources={sources} choices={choicesOf(spec)} other={spec.name === 'recipient'} />
{/snippet}

<div class="stack body">
	<Issues issues={general} {steps} />
	<div class="fields">
		<Field.Field>
			<Field.Label for={id + '-title'}>Step name</Field.Label>
			<Input id={id + '-title'} maxlength={160} autocomplete="off" placeholder={action?.label} bind:value={() => step.title ?? '', value => set('title', value)} />
			<Issues issues={issuesOf('title')} />
		</Field.Field>
		<Field.Field>
			<Field.Label id={id + '-action-label'} for={id + '-action'}>Action</Field.Label>
			<Button id={id + '-action'} variant="outline" class="justify-between" aria-haspopup="dialog" aria-labelledby={`${id}-action-label ${id}-action`} onclick={() => picking = true}>
				<span class="truncate">{action?.label ?? step.action}</span>
				<span class="muted">{#if action?.aiAssisted}<Badge variant="secondary">AI</Badge>{/if} Change</span>
			</Button>
			<Field.Description class="text-xs">{action?.description ?? 'This server does not support this action. Choose another one.'}</Field.Description>
		</Field.Field>
		{#each main as spec (spec.name)}{@render field(spec)}{/each}
		{#if action && !action.aiAssisted && step.instruction !== undefined && !action.inputFields.some(item => item.name === 'instruction')}
			<StepField field={{ name: 'instruction', type: 'string', description: 'A note for you. This action does not read it.' }} value={step.instruction}
				change={value => set('instruction', value)} issues={issuesOf('instruction')} />
		{/if}
	</div>

	{#if step.action === 'control.condition'}
		<ConditionEditor legend="Condition to check" when={step.condition as Condition | undefined} change={value => set('condition', value)} {sources} />
		<Issues issues={issuesOf('condition')} {steps} />
	{/if}
	<ConditionEditor legend="Run this step" always="Always" when={step.when} change={value => set('when', value)} {sources} />
	<Issues issues={issuesOf('when')} {steps} />

	<div class="fields">
		<Field.Field>
			<Field.Label for={id + '-approval'}>Approval before this step</Field.Label>
			<Select.Root id={id + '-approval'} class="w-full" bind:value={() => step.requireApproval ? 'always' : '', value => set('requireApproval', value ? true : undefined)}>
				<Select.Option value="">Follow the approval rules</Select.Option>
				<Select.Option value="always">Always ask me first</Select.Option>
			</Select.Root>
			{#if action?.permissions.includes('send_external')}
				<Field.Description class="text-xs">Messages to other people always wait for your approval.</Field.Description>
			{/if}
		</Field.Field>
		<Field.Field>
			<Field.Label for={id + '-output'}>Result name</Field.Label>
			<Input id={id + '-output'} autocomplete="off" spellcheck={false} maxlength={64} placeholder={step.id} aria-invalid={(naming !== undefined && !!naming && !validName(naming.trim())) || undefined}
				bind:value={() => naming ?? step.output ?? '', value => naming = value} onblur={rename}
				onkeydown={event => { if (event.key === 'Enter') rename(); else if (event.key === 'Escape') naming = undefined; }} />
			<Field.Description class="text-xs">
				{#if naming && !validName(naming.trim())}Start with a letter. Use only letters, numbers, hyphens and underscores.
				{:else}Later steps use it as <code>{`{{${resultName(step)}}}`}</code>{#if result.length}, with {result.slice(0, 5).join(', ')}{/if}. References follow a new name.{/if}
			</Field.Description>
			<Issues issues={issuesOf('output')} {steps} />
		</Field.Field>
	</div>

	<details bind:open={more}>
		<summary>More options{#if !more && issues.some(({ place }) => under(place.field))}<span class="flag">Needs attention</span>{/if}</summary>
		{#if more}
			<div class="fields">
				{#each extra as spec (spec.name)}{@render field(spec)}{/each}
				<Field.Field>
					<Field.Label for={id + '-error'}>If this step fails</Field.Label>
					<Select.Root id={id + '-error'} class="w-full" bind:value={() => step.onError ?? 'inherit', value => set('onError', value === 'inherit' ? undefined : value)}>
						<Select.Option value="inherit">Follow the automation setting</Select.Option>
						{#each Object.entries(errorNames) as [value, name] (value)}<Select.Option {value}>{name}</Select.Option>{/each}
					</Select.Root>
					<Issues issues={issuesOf('onError')} />
				</Field.Field>
				<StepField field={{ name: 'maxRetries', type: 'number', description: 'Attempts after a temporary failure, from 0 to 10. Messages are never sent twice.' }} value={step.maxRetries}
					change={value => set('maxRetries', value)} issues={issuesOf('maxRetries')} />
			</div>
		{/if}
	</details>
	{#if unknown.length}
		<div class="notice row">
			<span>This action does not use: {unknown.join(', ')}.</span>
			<Button variant="outline" size="sm" onclick={() => edit(unknown.reduce((next, key) => withKey(next, key, undefined), step))}>Remove unused inputs</Button>
		</div>
	{/if}
	{#if simulated && simulated.status !== 'skipped'}
		<details>
			<summary>Expected result from the simulation</summary>
			<pre class="notice">{showValue(simulated.output) || 'No result'}</pre>
		</details>
	{/if}
	{#if ran}
		<p class="muted latest">Last run: {title(ran.status).toLowerCase()}{#if ran.durationMs !== null}, {(ran.durationMs / 1000).toFixed(1)} s{/if}{#if ran.result}<br />{ran.result}{/if}</p>
	{/if}
</div>
<ActionPicker bind:open={picking} title="Change action" current={step.action} choose={pick} />

<style>
	.body { padding: 1rem; border-top: 1px solid var(--border); gap: 1.15rem; }
	.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: 1.1rem 1rem; align-items: start; }
	.fields > :global(.wide) { grid-column: 1 / -1; }
	details { font-size: .9rem; }
	summary { width: fit-content; }
	.flag { margin-left: .6rem; font-size: .78rem; font-weight: 500; color: var(--destructive); }
	pre { max-height: 16rem; overflow-y: auto; font-size: .75rem; }
	.latest { font-size: .82rem; }
	.notice { padding: .7rem .8rem; font-size: .82rem; }
</style>
