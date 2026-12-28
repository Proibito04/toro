<script lang="ts">
	import { onMount } from 'svelte';
	import { BellPlus, Search, Sparkles } from '@lucide/svelte';
	import type { CreateReminderInput } from '../../../../src/contracts/reminder.js';
	import { api, href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import Choice from './Choice.svelte';
	import Paged from './Paged.svelte';
	import Modal from './Modal.svelte';
	import Status from './Status.svelte';
	import { caption, dateLabel, params, RequestState, uri } from './shared.svelte';

	type Conversation = { id: string; title: string; updatedAt: string; source: string; summary?: string; conversationId?: string };
	type Message = { id: string; senderName?: string; role: string; content: string; sentAt: string };
	type Hit = Message & { conversationId: string; messageId: string; conversationTitle: string; source: string };
	type Context = { conversationId: string; title: string; context: string | null; updatedAt?: string; newMessages: number;
		excluded?: boolean; platform: string; chatType: string };

	let { focusId }: {focusId?: string} = $props();
	const request = new RequestState();
	const base = '/api/conversations';
	const limit = 500;
	const sources = ['api', 'whatsapp', 'email', 'telegram_user', 'telegram_bot', 'mcp', 'codex'];
	const label = (source: string) => ({api: 'API', mcp: 'MCP', whatsapp: 'WhatsApp'}[source] || caption(source));
	let source = $state('');
	let search = $state('');
	let filter = $state('title');
	let listKey = $state('');
	let entries = $state<Conversation[]>([]);
	let selected = $state<Context>();
	let messages = $state<Message[]>([]);
	let context = $state('');
	let reminder = $state<Message>();
	let reminderTitle = $state('');
	let exclude = $state(false);
	let canManage = $derived(selected && ['telegram', 'whatsapp', 'email'].includes(selected.platform.toLowerCase()));

	async function load() {
		const q = search.trim();
		const filters = params({ source, limit: String(limit) });
		if (q && filter === 'messages') {
			const results = await api<Hit[]>(base + '/search?' + filters + '&q=' + uri(q));
			entries = results.map(hit => ({
				id: hit.messageId, title: hit.conversationTitle, updatedAt: hit.sentAt, summary: hit.content,
				source: hit.source, conversationId: hit.conversationId
			}));
		} else {
			const rows = await api<Conversation[]>(base + '?' + filters);
			entries = rows.filter(item => !q || [item.title, item.summary].some(t => t?.toLowerCase().includes(q.toLowerCase())));
		}
		listKey = filters + filter + q;
	}

	function refresh() { void request.run(load); }

	async function read(id: string) {
		const path = base + '/' + uri(id);
		const data = await api<Context>(path + '/context?refresh=false');
		messages = data.excluded ? [] : (await api<Message[]>(path + '/messages?limit=200')).reverse();
		selected = data;
		context = data.context || '';
		exclude = false;
		reminder = undefined;
	}

	onMount(() => {
		void request.run(async () => {
			await load();
			if (focusId) await read(focusId);
		});
	});

	function save(chat: Context, generate = false) {
		void request.run(async () => {
			const result = await api<Context>(base + '/' + uri(chat.conversationId) + '/context', 'PATCH',
				generate ? { force: true, syncLatest: false } : { context, mode: 'replace' });
			selected = result;
			context = result.context || '';
			await load();
			request.notice = 'Context updated.';
		});
	}

	function tracking(chat: Context, action: 'mute' | 'exclude') {
		void request.run(async () => {
			await api('/api/mobile/conversations/' + uri(chat.conversationId) + '/' + action, 'POST',
				action === 'exclude' ? {confirm: true} : {});
			selected = undefined;
			await load();
			request.notice = action === 'mute' ? 'Chat muted. Manage muted conversations in Alerts.' : 'Chat excluded.';
		});
	}

	function addReminder() {
		if (!reminder) return;
		const sourceMessageId = reminder.id;
		void request.run(async () => {
			await api('/api/reminders', 'POST', { sourceMessageId, title: reminderTitle.trim() } satisfies CreateReminderInput);
			reminder = undefined;
			request.notice = 'Reminder added.';
		});
	}
</script>

<div class="stack">
	<form class="p-controls" onsubmit={(e) => { e.preventDefault(); refresh(); }}>
		<Input type="search" aria-label="Search conversations" bind:value={search}
			placeholder={filter === 'title' ? 'Search names and summaries' : 'Find a message'} />
		<Choice label="Search in" items={[{value:'title', label:'Conversations'}, 'messages']} bind:value={filter} />
		<Choice label="Source" items={sources.map(value => ({value, label:label(value)}))} empty="All sources"
			bind:value={source} disabled={request.busy} change={v => { source = v; refresh(); }} />
		<Button type="submit" variant="outline" disabled={request.busy}><Search data-icon="inline-start" /> Search</Button>
	</form>

	{#if !selected}<Status {request} />{/if}
	{#if entries.length || (!request.busy && !request.error)}
		<div class="panel">
			{#key listKey}
				<Paged items={entries} {limit} empty="No conversations match this view.">
					{#snippet row(item)}
						<button class="record between w-full text-left" disabled={request.busy} onclick={() => request.run(() => read(item.conversationId || item.id))}>
							<span class="p-main">
								<strong class="p-cut">{item.title || 'Untitled conversation'}</strong>
								<span class="p-cut p-preview muted">{item.summary || 'No saved context'}</span>
							</span>
							<span class="p-meta muted"><Badge variant="outline">{label(item.source)}</Badge>{dateLabel(item.updatedAt)}</span>
						</button>
					{/snippet}
				</Paged>
			{/key}
		</div>
	{/if}
</div>

{#if selected}
	{const chat = $derived(selected)}
	<Modal title={chat.title || 'Conversation'} close={() => selected = undefined} busy={request.busy}>
		<Status {request} progress="Updating…" />
		{#if chat.excluded}
			<p>This conversation is excluded from tracking.</p>
			<Button href={href('alerts', 'excluded')}>Manage exclusions</Button>
		{:else if exclude}
			<p>Excluding this conversation permanently deletes its saved messages and context. You can enable tracking again in Alerts.</p>
			<div class="row">
				<Button variant="destructive" disabled={request.busy} onclick={() => tracking(chat, 'exclude')}>Delete history and exclude</Button>
				<Button variant="outline" disabled={request.busy} onclick={() => exclude = false}>Cancel</Button>
			</div>
		{:else if reminder}
			<p class="p-copy muted">{reminder.content}</p>
			<Field.Field>
				<Field.Label for="follow-up">Reminder title</Field.Label>
				<Input id="follow-up" bind:value={reminderTitle} required />
			</Field.Field>
			<div class="row">
				<Button onclick={addReminder} disabled={request.busy || !reminderTitle.trim()}>Add reminder</Button>
				<Button variant="outline" disabled={request.busy} onclick={() => reminder = undefined}>Cancel</Button>
			</div>
		{:else}
			<div class="between">
				<p class="muted text-sm">{label(chat.platform)} · {chat.chatType} · {chat.newMessages} new messages</p>
				{#if canManage}
					<div class="row">
						<Button variant="outline" size="sm" disabled={request.busy} onclick={() => tracking(chat, 'mute')}>Mute</Button>
						<Button variant="outline" size="sm" disabled={request.busy} onclick={() => exclude = true}>Exclude</Button>
					</div>
				{/if}
			</div>
			<Field.Field>
				<Field.Label for="context">Saved context</Field.Label>
				<Textarea id="context" rows={4} bind:value={context} />
			</Field.Field>
			<div class="row">
				<Button disabled={request.busy || context === (chat.context || '')} onclick={() => save(chat)}>Save context</Button>
				{#if canManage && chat.platform.toLowerCase() !== 'email'}
					<Button variant="outline" onclick={() => save(chat, true)} disabled={request.busy || context !== (chat.context || '')}>
						<Sparkles data-icon="inline-start" /> Refresh from saved messages
					</Button>
				{/if}
			</div>
			<h3>Recent messages</h3>
			<Paged items={messages} limit={200} size={8} empty="No saved messages.">
				{#snippet row(message)}
					<div class="record">
						<div class="between">
							<div class="p-meta muted"><strong>{message.senderName || caption(message.role)}</strong> {dateLabel(message.sentAt)}</div>
							{#if canManage && message.role === 'member'}
								<Button size="sm" variant="ghost" disabled={request.busy} onclick={() => {
									reminder = message;
									reminderTitle = message.content.slice(0, 100);
								}}><BellPlus data-icon="inline-start" /> Remind me</Button>
							{/if}
						</div>
						<p class="p-copy">{message.content}</p>
					</div>
				{/snippet}
			</Paged>
		{/if}
	</Modal>
{/if}
