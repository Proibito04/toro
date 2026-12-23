<script lang="ts">
	import { untrack } from 'svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { fieldLabels, type TaskField } from './tasks';
	import { title, visible } from './shared.svelte';
	let { fields, known, busy, send }: {
		fields: TaskField[]; known?: Record<string, unknown>; busy: boolean;
		send: (values: Record<string, string | boolean>) => void;
	} = $props();
	const prefix = $props.id();
	function original(name: string) {
		const value = known?.[name];
		if (name === 'amountCents' && typeof value === 'number') return (value / 100).toFixed(2);
		return Array.isArray(value) ? value.join(', ') : String(value ?? '');
	}
	let draft = $state<Record<string, string>>(untrack(() => Object.fromEntries(fields.map(f => [f.name, original(f.name)]))));
	let changed = $derived(Object.fromEntries(fields.flatMap(f => {
		const value = draft[f.name];
		return !value?.trim() || value === original(f.name) ? [] :
			[[f.name, f.type === 'boolean' ? value === 'true' : value]];
	})));
</script>

<form onsubmit={e => { e.preventDefault(); send(changed); }}>
	<Field.Group>
		{#each fields as f (f.name)}
			{const id = $derived(prefix + f.name)}
			<Field.Field>
				<Field.Label for={id}>{f.name.startsWith('form.') ? visible(f.label) : fieldLabels[f.name] ?? title(f.name)}</Field.Label>
				{#if f.type !== 'text'}
					<Select.Root {id} bind:value={draft[f.name]}>
						<Select.Option value="">Select…</Select.Option>
						{#if f.type === 'boolean'}
							<Select.Option value="true">Yes</Select.Option>
							<Select.Option value="false">No</Select.Option>
						{:else}
							{#each f.options ?? [] as option (option.id)}
								<Select.Option value={option.id}>{visible(option.label)}</Select.Option>
							{/each}
						{/if}
					</Select.Root>
				{:else if f.name === 'message'}
					<Textarea {id} rows={6} autocomplete="off" maxlength={4000} bind:value={draft[f.name]} />
				{:else}
					<Input {id} type={f.name.endsWith('Date') ? 'date' : 'text'} autocomplete="off" maxlength={4000} bind:value={draft[f.name]} />
				{/if}
			</Field.Field>
		{/each}
		<div><Button type="submit" disabled={busy || !Object.keys(changed).length}>{known ? 'Submit corrections' : 'Send answers'}</Button></div>
	</Field.Group>
</form>
