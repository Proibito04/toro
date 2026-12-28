<script lang="ts">
	import { Bell, CalendarDays, Folder, GitBranch, Globe, Mail, MessageCircle, Send, Sparkles, Workflow } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { library } from './builder.svelte.js';
	import { categoryNames, integrationNames } from './labels.js';
	import type { Action } from './types.js';

	let { open = $bindable(), title, current, choose }: {
		open: boolean; title: string; current?: string; choose: (action: Action) => void;
	} = $props();
	const icons: Record<string, typeof Mail> = {
		ai: Sparkles, email: Mail, browser: Globe, files: Folder, whatsapp: MessageCircle, telegram: Send,
		calendar: CalendarDays, reminders: Bell, control: GitBranch
	};
	let query = $state('');
	const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
	/** Names come before descriptions, and the start of a word before its middle: "ai" is not about "email". */
	function rank({ label, description, id, category }: Action, wanted: string[]) {
		const all = [label, id, categoryNames[category], description].join(' ');
		return [words(label), words(all), [all.toLowerCase()]].findIndex((texts, i) =>
			wanted.every(word => texts.some(text => i < 2 ? text.startsWith(word) : text.includes(word))));
	}
	let matches = $derived((library.catalog?.actions ?? []).map(action => ({ action, order: rank(action, words(query)) }))
		.filter(({ order }) => order >= 0).sort((a, b) => a.order - b.order).map(({ action }) => action));
	let categories = $derived([...new Set(matches.map(action => action.category))]);

	function pick(action: Action) {
		open = false;
		query = '';
		choose(action);
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="flex max-h-[85dvh] flex-col sm:max-w-xl">
		<Dialog.Header class="pr-8">
			<Dialog.Title>{title}</Dialog.Title>
			<Dialog.Description>Toro can only run the actions in this list.</Dialog.Description>
		</Dialog.Header>
		<Input type="search" aria-label="Search actions" placeholder="Search actions…" bind:value={query}
			onkeydown={event => { if (event.key === 'Enter' && matches.length) { event.preventDefault(); pick(matches[0]); } }} />
		<div class="list">
			{#each categories as category (category)}
				{const Icon = $derived(icons[category] ?? Workflow)}
				<h3 class="eyebrow"><Icon size={14} aria-hidden="true" />{categoryNames[category] ?? category}</h3>
				{#each matches.filter(action => action.category === category) as action (action.id)}
					<button type="button" aria-current={action.id === current || undefined} onclick={() => pick(action)}>
						<strong>{action.label}{#if action.aiAssisted}<Badge variant="secondary">AI</Badge>{/if}</strong>
						<span class="muted">{action.description}</span>
						{#if !action.available}
							<span class="missing">Not connected: {action.missingIntegrations.map(id => integrationNames[id] ?? id).join(', ')}</span>
						{/if}
					</button>
				{/each}
			{:else}
				<p class="empty">{library.error || 'No action matches. Try another word.'}</p>
			{/each}
		</div>
	</Dialog.Content>
</Dialog.Root>

<style>
	.list { overflow-y: auto; overscroll-behavior: contain; margin-inline: -.5rem; padding-inline: .5rem; min-height: 8rem; }
	h3 { display: flex; align-items: center; gap: .4rem; padding: .9rem .6rem .35rem; }
	button { display: grid; gap: .15rem; width: 100%; padding: .55rem .6rem; border-radius: var(--radius); text-align: left; font-size: .85rem; line-height: 1.4; }
	button:hover, button[aria-current] { background: var(--accent); }
	button:focus-visible { outline-offset: -2px; }
	strong { display: flex; align-items: center; gap: .4rem; font-weight: 600; }
	.missing { color: color-mix(in oklch, var(--ottone) 55%, var(--foreground)); }
</style>
