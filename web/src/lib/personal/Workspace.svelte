<script lang="ts">
	import './workspace.css';
	import Planner from './Planner.svelte';
	import Chat from './Chat.svelte';
	import Email from './Email.svelte';
	import Conversations from './Conversations.svelte';
	import Alerts from './Alerts.svelte';
	import Calendar from './Calendar.svelte';
	import Contacts from './Contacts.svelte';
	import type { PlannerSection } from './shared.svelte';
	let { section, focusId }: {
		section: PlannerSection | 'chat' | 'email' | 'conversations' | 'alerts' | 'calendar' | 'contacts';
		focusId?: string;
	} = $props();
</script>

<div class="personal">
	{#key section + '/' + (focusId ?? '')}
		{#if section === 'chat'}
			<Chat {focusId} />
		{:else if section === 'email'}
			<Email {focusId} />
		{:else if section === 'conversations'}
			<Conversations {focusId} />
		{:else if section === 'calendar'}
			<Calendar {focusId} />
		{:else if section === 'contacts'}
			<Contacts {focusId} />
		{:else if section === 'alerts'}
			<Alerts {focusId} />
		{:else}
			<Planner {section} {focusId} />
		{/if}
	{/key}
</div>
