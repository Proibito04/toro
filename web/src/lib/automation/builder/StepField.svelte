<script lang="ts">
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { label as nameOf, type Source } from './definition.js';
	import { expressionOf, isLong, isReference, readValue, refer, showValue } from './fields.js';
	import InsertResult from './InsertResult.svelte';
	import Issues from './Issues.svelte';
	import { equal } from './merge.js';
	import type { Field as FieldSpec, Issue, Step } from './types.js';

	let { field, action, value, change, sources = [], issues = [], steps, choices, other = false }: {
		field: FieldSpec; /** The id of the action this input belongs to. */ action?: string;
		value: unknown; change: (value: unknown) => void;
		sources?: Source[]; issues?: Issue[]; steps?: Step[];
		/** Known values, such as connected accounts. `other` also allows a typed value. */
		choices?: { value: string; label: string }[]; other?: boolean;
	} = $props();
	const id = $props.id();
	const custom = '\0custom';
	let control = $state<HTMLInputElement | HTMLTextAreaElement | null>(null);
	let label = $derived(nameOf(field.name, action));
	// Keeps what the owner typed, such as a trailing line break, until the value changes elsewhere.
	let typed = $state.raw<{ text: string; value: unknown; error: string }>();
	let current = $derived(typed && equal(typed.value, value) ? typed : { text: showValue(value), value, error: '' });
	let writing = $state(false);
	/** The main input of a step is nearly always one earlier result, so it starts as a list of them. */
	let list = $derived(field.name === 'input' && sources.length ? sources.map(source => ({ value: refer(source.expression), label: source.label })) : choices);
	let free = $derived(field.name === 'input' || other);
	let listed = $derived(!!list?.some(option => option.value === current.text));
	let text = $derived(!list || (free && (writing || (!!current.text && !listed))));
	let parameters = $derived(choices && !other ? sources.filter(source => source.group === 'Parameters') : []);
	let described = $derived([field.description && id + '-help', issues.length && id + '-issues'].filter(Boolean).join(' ') || undefined);
	let invalid = $derived(!!current.error || issues.some(issue => issue.code !== 'missing_required_field') || undefined);

	const optionName = (option: string) => field.type === 'boolean' ? option === 'true' ? 'Yes' : 'No' : nameOf(option);

	function write(next: string) {
		const read = readValue(field.type, next);
		if ('error' in read) typed = { text: next, value, error: read.error };
		else {
			typed = { text: next, value: read.value, error: '' };
			change(read.value);
		}
	}
	function pick(next: string) {
		writing = next === custom;
		if (writing) queueMicrotask(() => control?.focus());
		write(writing ? '' : next);
	}
	function insert(expression: string) {
		const reference = refer(expression);
		// Lists and objects take the whole result. Text can mix it with words.
		if (field.type !== 'string' || !control) return write(reference);
		const { selectionStart, selectionEnd } = control;
		const [from, to] = [selectionStart ?? current.text.length, selectionEnd ?? current.text.length];
		write(current.text.slice(0, from) + reference + current.text.slice(to));
		control.focus();
	}
</script>

<Field.Field class={isLong(field) && text ? 'wide' : undefined}>
	<div class="between head">
		<Field.Label for={id}>{label}</Field.Label>
		{#if text && !choices && field.type !== 'enum' && field.type !== 'boolean'}<InsertResult {sources} {label} {insert} />{/if}
	</div>
	{#if list}
		<Select.Root id={text ? undefined : id} aria-label={text ? label + ' source' : undefined} class="w-full" aria-invalid={invalid} aria-describedby={described}
			bind:value={() => text ? custom : current.text, pick}>
			<Select.Option value="">{field.required ? 'Choose…' : 'Not set'}</Select.Option>
			{#each list as option (option.value)}<Select.Option value={option.value}>{option.label}</Select.Option>{/each}
			{#each parameters as { expression, label } (expression)}<Select.Option value={refer(expression)}>Parameter · {label}</Select.Option>{/each}
			{#if free}<Select.Option value={custom}>{field.name === 'input' ? 'Write a value…' : 'Another value…'}</Select.Option>
			{:else if current.text && !listed && !parameters.some(item => isReference(current.text) && item.expression === expressionOf(current.text))}
				<Select.Option value={current.text}>{current.text} (unknown)</Select.Option>
			{/if}
		</Select.Root>
	{:else if field.type === 'enum' || field.type === 'boolean'}
		{const options = $derived(field.enumValues ?? ['true', 'false'])}
		<Select.Root {id} class="w-full" aria-invalid={invalid} aria-describedby={described} bind:value={() => current.text, write}>
			<Select.Option value="">{field.defaultValue !== undefined ? `Default (${optionName(String(field.defaultValue))})` : field.required ? 'Choose…' : field.type === 'boolean' ? 'No' : 'Not set'}</Select.Option>
			{#each options as option (option)}<Select.Option value={option}>{optionName(option)}</Select.Option>{/each}
			{#if current.text && !options.includes(current.text)}<Select.Option value={current.text}>{current.text}</Select.Option>{/if}
		</Select.Root>
	{/if}
	{#if text && field.type !== 'enum' && field.type !== 'boolean'}
		{#if isLong(field)}
			<Textarea {id} bind:ref={control} rows={field.name === 'instruction' ? 3 : 2} class={['max-h-80', { 'font-mono text-xs md:text-xs': field.type === 'object' }]}
				aria-invalid={invalid} aria-describedby={described} aria-required={field.required} bind:value={() => current.text, write} />
		{:else}
			<Input {id} bind:ref={control} autocomplete="off" inputmode={field.type === 'number' ? 'numeric' : undefined}
				placeholder={field.defaultValue !== undefined ? `Default: ${showValue(field.defaultValue)}` : field.example !== undefined ? `Example: ${showValue(field.example)}` : undefined}
				aria-invalid={invalid} aria-describedby={described} aria-required={field.required} bind:value={() => current.text, write} />
		{/if}
	{/if}
	{#if field.description}
		<Field.Description id={id + '-help'} class="text-xs">{field.description}{field.type === 'array' && text && field.name !== 'input' ? '. One per line.' : ''}</Field.Description>
	{/if}
	{#if current.error}<Field.Error>{current.error}</Field.Error>{/if}
	<Issues id={id + '-issues'} {issues} {steps} />
</Field.Field>

<style>
	.head { min-height: 1.75rem; flex-wrap: nowrap; }
</style>
