<script lang="ts">
	import { Plus, X } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { isObject, operators, simpleCondition, unary, type Source } from './definition.js';
	import { readOperand, showOperand } from './fields.js';
	import { equal } from './merge.js';
	import type { Condition, SimpleCondition } from './types.js';

	let { when, change, sources, legend, always }: {
		when: Condition | undefined; change: (when: Condition | undefined) => void; sources: Source[]; legend: string;
		/** The label for "no condition". Without it a condition is required. */
		always?: string;
	} = $props();
	type Rules = { join: 'and' | 'or'; items: SimpleCondition[] };

	function read(when: Condition | undefined): Rules | undefined {
		if (when === undefined) return { join: 'and', items: [] };
		const one = simpleCondition(when);
		if (one) return { join: 'and', items: [one] };
		if (typeof when === 'string') return;
		const join = 'and' in when ? 'and' : 'or';
		const items = ('and' in when ? when.and : 'or' in when ? when.or : [undefined]).map(simpleCondition);
		if (items.every(item => item !== undefined)) return { join, items };
	}
	let rules = $derived(read(when));
	/** Text of a condition the form cannot show, while it is being typed. */
	let typed = $state.raw<{ text: string; when: Condition | undefined }>();
	let text = $derived(typed && equal(typed.when, when) ? typed.text : typeof when === 'string' ? when : JSON.stringify(when, null, 2));
	let groups = $derived([...new Set(sources.map(source => source.group))]);

	function write({ join, items }: Rules) {
		change(items.length > 1 ? join === 'and' ? { and: items } : { or: items } : items[0]);
	}
	const update = (i: number, next: SimpleCondition) => rules && write({ ...rules, items: rules.items.with(i, next) });
	const add = () => rules && write({ ...rules, items: [...rules.items, { field: sources[0]?.expression ?? 'trigger', op: 'not_empty' }] });
	function compare(item: SimpleCondition, op: string): SimpleCondition {
		const { value, ...rest } = item;
		return unary.has(op) ? { ...rest, op } : { ...rest, op, value: value ?? '' };
	}
	function writeText(next: string) {
		let value: Condition | undefined = next.trim() || undefined;
		try {
			const parsed: unknown = JSON.parse(next);
			if (isObject(parsed)) value = parsed as Condition;
		} catch { /* An expression such as "count > 3" is not JSON. The server checks it. */ }
		typed = { text: next, when: value };
		change(value);
	}
</script>

<fieldset>
	<legend>{legend}</legend>
	{#if always !== undefined}
		<Select.Root aria-label={legend} bind:value={() => when === undefined ? '' : 'if', mode => { if (mode) add(); else change(undefined); }}>
			<Select.Option value="">{always}</Select.Option>
			<Select.Option value="if" disabled={!sources.length && when === undefined}>Only if…</Select.Option>
		</Select.Root>
	{/if}
	{#if rules}
		{#each rules.items as item, i (i)}
			{#if i}
				<Select.Root size="sm" class="w-20" aria-label="How to combine the conditions" bind:value={() => rules.join, join => write({ ...rules, join })}>
					<Select.Option value="and">and</Select.Option><Select.Option value="or">or</Select.Option>
				</Select.Root>
			{/if}
			<div class="rule" role="group" aria-label={'Condition ' + (i + 1)}>
				<Select.Root class="grow" aria-label="Value to check" bind:value={() => item.field, field => update(i, { ...item, field })}>
					{#if !sources.some(source => source.expression === item.field)}<Select.Option value={item.field}>{item.field}</Select.Option>{/if}
					{#each groups as group (group)}
						<Select.OptGroup label={group}>
							{#each sources.filter(source => source.group === group) as source (source.expression)}
								<Select.Option value={source.expression}>{source.label}</Select.Option>
							{/each}
						</Select.OptGroup>
					{/each}
				</Select.Root>
				<Select.Root aria-label="Comparison" bind:value={() => item.op, op => update(i, compare(item, op))}>
					{#each Object.entries(operators) as [op, name] (op)}<Select.Option value={op}>{name}</Select.Option>{/each}
				</Select.Root>
				{#if !unary.has(item.op)}
					<Input class="h-8 w-36 grow" aria-label="Compare with" autocomplete="off"
						bind:value={() => showOperand(item.value), next => update(i, { ...item, value: readOperand(next) })} />
				{/if}
				<Button variant="ghost" size="icon-sm" aria-label={'Remove condition ' + (i + 1)} onclick={() => write({ ...rules, items: rules.items.toSpliced(i, 1) })}><X /></Button>
			</div>
		{/each}
		{#if (rules.items.length || always === undefined) && sources.length}
			<div><Button variant="ghost" size="sm" onclick={add}><Plus data-icon="inline-start" />Add condition</Button></div>
		{/if}
	{:else}
		<Textarea aria-label="Condition expression" class="font-mono text-xs md:text-xs" rows={3} bind:value={() => text, writeText} />
		<p class="muted">Combine comparisons with “and”, “or” and “not”.</p>
	{/if}
</fieldset>

<style>
	fieldset { display: flex; flex-direction: column; align-items: start; gap: .5rem; min-width: 0; width: 100%; }
	legend { font-size: .875rem; font-weight: 500; margin-bottom: .5rem; }
	.rule { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; width: 100%; }
	.rule > :global(*) { max-width: 100%; }
	p { font-size: .8rem; }
</style>
