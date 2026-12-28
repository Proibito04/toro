<script lang="ts">
	import { X } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { library, type Builder } from './builder.svelte.js';
	import Issues from './Issues.svelte';
	import { ambiguityNames, categoryNames, describeRule, errorNames, noticeNames, ruleNames } from './labels.js';
	import type { Notifications, Policy } from './types.js';

	let { builder }: { builder: Builder } = $props();
	const id = $props.id();
	let policy = $derived(builder.definition.policy);
	let notifications = $derived(builder.definition.notifications);
	let actions = $derived(library.catalog?.actions ?? []);
	let categories = $derived([...new Set(actions.map(action => action.category))]);
	const has = (rule: string) => policy.requireApproval.includes(rule) || (rule === 'all' && policy.requireApproval.includes('*'));
	let others = $derived(policy.requireApproval.filter(rule => rule !== '*' && !(rule in ruleNames)));
	const issuesOf = (area: string, approvals: boolean) => builder.issues.filter(({ place }) => place.area === area && (place.field === 'requireApproval') === approvals);

	const set = (next: Partial<Policy>) => builder.change(definition => ({ ...definition, policy: { ...definition.policy, ...next } }));
	const notify = (next: Partial<Notifications>) => builder.change(definition => ({ ...definition, notifications: { ...definition.notifications, ...next } }));
	function rule(name: string, on: boolean) {
		const rest = policy.requireApproval.filter(item => item !== name && !(name === 'all' && item === '*'));
		set({ requireApproval: on ? [...rest, name] : rest });
	}
</script>

<details class="section">
	<summary>Permissions and approvals</summary>
	<div class="stack">
		<fieldset>
			<legend>Ask for my approval before</legend>
			{#each Object.entries(ruleNames) as [name, text] (name)}
				<label><input type="checkbox" checked={has(name)} onchange={event => rule(name, event.currentTarget.checked)} />{text}</label>
			{/each}
			{#each others as name (name)}
				<div class="row other">
					<span>{describeRule(name, library.action)}</span>
					<Button variant="ghost" size="icon-xs" aria-label={'Remove the approval rule for ' + describeRule(name, library.action)} onclick={() => rule(name, false)}><X /></Button>
				</div>
			{/each}
			<Select.Root size="sm" class="max-w-full" aria-label="Add an approval rule for an action" value="" onchange={event => {
				const { value } = event.currentTarget;
				event.currentTarget.value = '';
				if (value) rule(value, true);
			}}>
				<Select.Option value="">Add an action…</Select.Option>
				{#each categories as category (category)}
					<Select.OptGroup label={categoryNames[category] ?? category}>
						{#each actions.filter(action => action.category === category && !has(action.id)) as action (action.id)}<Select.Option value={action.id}>{action.label}</Select.Option>{/each}
					</Select.OptGroup>
				{/each}
			</Select.Root>
		</fieldset>
		<p class="muted text-sm">WhatsApp messages always wait for your approval. A single step can also ask first: open the step and change its approval setting.</p>
		<Issues issues={issuesOf('policy', true)} />
	</div>
</details>
<details class="section">
	<summary>Error handling and notifications</summary>
	<div class="stack">
		<div class="fields">
			<Field.Field>
				<Field.Label for={id + '-error'}>If a step fails</Field.Label>
				<Select.Root id={id + '-error'} class="w-full" bind:value={() => policy.onError, onError => set({ onError })}>
					{#each Object.entries(errorNames) as [value, name] (value)}<Select.Option {value}>{name}</Select.Option>{/each}
				</Select.Root>
			</Field.Field>
			<Field.Field>
				<Field.Label for={id + '-unclear'}>If a choice is unclear</Field.Label>
				<Select.Root id={id + '-unclear'} class="w-full" bind:value={() => policy.onAmbiguity, onAmbiguity => set({ onAmbiguity })}>
					{#each Object.entries(ambiguityNames) as [value, name] (value)}<Select.Option {value}>{name}</Select.Option>{/each}
				</Select.Root>
			</Field.Field>
			<Field.Field>
				<Field.Label for={id + '-retries'}>Automatic retries</Field.Label>
				<Select.Root id={id + '-retries'} class="w-full" bind:value={() => String(policy.maxRetries), maxRetries => set({ maxRetries: Number(maxRetries) })}>
					{#each { length: 11 }, i}<Select.Option value={String(i)}>{i || 'None'}</Select.Option>{/each}
				</Select.Root>
				<Field.Description class="text-xs">For temporary failures, such as a lost connection.</Field.Description>
			</Field.Field>
		</div>
		<label><input type="checkbox" checked={policy.preventDuplicates} onchange={event => set({ preventDuplicates: event.currentTarget.checked })} />Never send the same message or make the same change twice</label>
		<fieldset>
			<legend>Notify me</legend>
			{#each Object.entries(noticeNames) as [name, text] (name)}
				<label><input type="checkbox" checked={notifications[name as keyof Notifications]} onchange={event => notify({ [name]: event.currentTarget.checked })} />{text}</label>
			{/each}
		</fieldset>
		<Issues issues={[...issuesOf('policy', false), ...issuesOf('notifications', false)]} />
	</div>
</details>

<style>
	fieldset { display: grid; gap: .55rem; justify-items: start; min-width: 0; }
	legend { font-size: .875rem; font-weight: 500; margin-bottom: .55rem; }
	label { display: flex; align-items: baseline; gap: .55rem; font-size: .9rem; cursor: pointer; }
	label input { flex-shrink: 0; width: 1rem; height: 1rem; translate: 0 .15rem; }
	.other { font-size: .9rem; padding-left: 1.55rem; }
	.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: 1rem; align-items: start; }
</style>
