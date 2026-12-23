<script lang="ts">
	import { onMount } from 'svelte';
	import { BellPlus, Clock, RefreshCw, SlidersHorizontal } from '@lucide/svelte';
	import { api, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Modal from './Modal.svelte';
	import Paged from './Paged.svelte';
	import Ask from './Ask.svelte';
	import Status from './Status.svelte';
	import { caption, dateLabel, RequestState, uri } from './shared.svelte';

	type Entry = {
		id: string; messageId: string | null; title: string; summary: string; priority: string; platform: string;
		conversationId: string; context?: string; snoozedUntil?: string; updatedAt: string; draftActionId?: string;
		messages: {id:string; senderName?:string; content:string; sentAt:string}[];
	};
	type Chat = { id: string; title: string; source: string; mutedUntil?: string };
	type Board = { waiting: Entry[]; snoozed: Entry[]; muted: Chat[]; excluded: Chat[]; quietHours: string; quietNow: boolean };
	type Rules = { rules: string; isCustom: boolean };
	let { focusId }: {focusId?: string} = $props();

	const request = new RequestState();
	const base = '/api/mobile/alerts';
	const rulesPath = '/api/mobile/rules';
	const queues = ['waiting', 'snoozed'] as const;
	const filters = ['muted', 'excluded'] as const;
	const tabs = [...queues, ...filters];
	let tab = $state('waiting');
	let board = $state<Board>();
	let selected = $state<Entry>();
	let rules = $state<Rules>();
	let reply = $state('');

	async function load() { board = await api<Board>(base); }
	async function open(id: string) {
		reply = '';
		selected = await api<Entry>(base + '/' + uri(id));
	}

	onMount(() => {
		void request.run(async () => {
			await load();
			if (focusId && tabs.some(t => t === focusId)) tab = focusId;
			else if (focusId) await open(focusId);
		});
	});

	function act(item: Entry, op: 'dismiss' | 'snooze' | 'unsnooze' | 'reminder' | 'draft' | 'reply' | 'mute') {
		void request.run(async () => {
			const result = await api<{actionId?: string; ok?:boolean}>(base + '/' + uri(item.id) + '/' + op, 'POST', {
				messageId: item.messageId, minutes: op === 'snooze' ? 60 : undefined, text: op === 'reply' ? reply.trim() : undefined
			});
			if (result.ok === false) throw new Error('This alert has changed. Refresh and try again.');
			if (result.actionId) {
				item.draftActionId = result.actionId;
				request.notice = 'Reply saved for approval.';
			} else {
				selected = undefined;
				request.notice = { dismiss: 'Alert dismissed.', snooze: 'Snoozed for one hour.', unsnooze: 'Snooze cancelled.',
					reminder: 'Moved to reminders.', mute: 'Conversation muted.', draft: '', reply: '' }[op];
			}
			await load();
		});
	}

	function restore(from: 'muted' | 'excluded', id: string) {
		void request.run(async () => {
			await api('/api/mobile/' + from + '/' + uri(id) + (from === 'muted' ? '/unmute' : '/include'), 'POST', {});
			await load();
			request.notice = from === 'muted' ? 'Conversation unmuted.' : 'Tracking enabled for future messages.';
		});
	}

	function saveRules(value: string | null) {
		void request.run(async () => {
			rules = await api<Rules>(rulesPath, 'POST', {rules: value});
			request.notice = value === null ? 'Default rules restored.' : 'Rules saved.';
		});
	}
</script>

<div class="stack">
	<div class="between">
		<div class="p-meta muted">
			{#if board}
				{#if board.quietNow}<Badge variant="secondary">Quiet hours active</Badge>{/if}
				Quiet hours {board.quietHours || 'off'}
			{/if}
		</div>
		<div class="row">
			<Button variant="outline" disabled={request.busy} onclick={() => request.run(async () => { rules = await api<Rules>(rulesPath); })}>
				<SlidersHorizontal data-icon="inline-start" /> Importance rules
			</Button>
			<Button variant="outline" disabled={request.busy} onclick={() => request.run(load)}><RefreshCw data-icon="inline-start" /> Refresh</Button>
		</div>
	</div>
	{#if !rules && !selected}<Status {request} />{/if}
	{#if board}
		{const current = $derived(board)}
		<Tabs.Root bind:value={tab} class="min-w-0 flex-col gap-4">
			<div class="overflow-x-auto">
				<Tabs.List aria-label="Alert queues">
					{#each tabs as key (key)}
						<Tabs.Trigger value={key}>{caption(key)} · {current[key].length}</Tabs.Trigger>
					{/each}
				</Tabs.List>
			</div>
			{#each queues as key (key)}
				<Tabs.Content value={key} class="panel">
					<Paged items={current[key]} empty={'No ' + key + ' alerts.'}>
						{#snippet row(item)}
							<div class="record between">
								<button class="p-entry p-main" disabled={request.busy} onclick={() => request.run(() => open(item.id))}>
									<strong>{item.title}</strong>
									<span class="p-cut p-preview">{item.summary || item.messages.at(-1)?.content}</span>
									<span class="p-meta muted">
										{item.platform} · {item.snoozedUntil ? 'Until ' + dateLabel(item.snoozedUntil) : dateLabel(item.updatedAt)}
										{#if item.draftActionId}<Badge variant="secondary">Draft</Badge>{/if}
									</span>
								</button>
								<Badge variant={item.priority === 'urgent' ? 'destructive' : 'outline'}>{caption(item.priority)}</Badge>
								<Button variant="outline" size="sm" disabled={request.busy} onclick={() => act(item, key === 'waiting' ? 'snooze' : 'unsnooze')}>
									<Clock data-icon="inline-start" /> {key === 'waiting' ? 'Snooze 1h' : 'Unsnooze'}
								</Button>
							</div>
						{/snippet}
					</Paged>
				</Tabs.Content>
			{/each}
			{#each filters as key (key)}
				<Tabs.Content value={key} class="panel">
					<Paged items={current[key]} empty={'No ' + key + ' conversations.'}>
						{#snippet row(chat)}
							<div class="record between">
								<div class="p-main">
									<strong>{chat.title}</strong>
									<p class="p-meta muted">{caption(chat.source)} {chat.mutedUntil ? ' · Until ' + dateLabel(chat.mutedUntil) : ''}</p>
								</div>
								<Button variant="outline" disabled={request.busy} onclick={() => restore(key, chat.id)}>
									{key === 'muted' ? 'Unmute' : 'Resume tracking'}
								</Button>
							</div>
						{/snippet}
					</Paged>
				</Tabs.Content>
			{/each}
		</Tabs.Root>
	{/if}
</div>

{#if selected}
	{const item = $derived(selected)}
	<Modal title={item.title} close={() => selected = undefined} busy={request.busy}>
		<p>{item.summary}</p>
		{#if item.context}<details><summary>Context</summary><p class="p-copy muted">{item.context}</p></details>{/if}
		{#each item.messages as message (message.id)}
			<div class="p-message">
				<p class="p-meta muted">{message.senderName || item.title} · {dateLabel(message.sentAt)}</p>
				<p class="p-copy">{message.content}</p>
			</div>
		{/each}
		<Status {request} progress="Updating…" />
		{#if item.draftActionId}
			<Button href={href('approvals', item.draftActionId)}>Review reply</Button>
		{:else}
			<Field.Field>
				<Field.Label for="alert-reply">Reply for approval</Field.Label>
				<Textarea id="alert-reply" bind:value={reply} maxlength={4000} placeholder="Write a reply or ask Toro to draft it" />
			</Field.Field>
			<div class="row">
				<Button disabled={request.busy} onclick={() => act(item, reply.trim() ? 'reply' : 'draft')}>
					{reply.trim() ? 'Save reply for review' : 'Draft with Toro'}
				</Button>
				<Ask kind="alert" id={item.id} />
			</div>
		{/if}
		<div class="row">
			<Button size="sm" variant="outline" href={href('conversations', item.conversationId)}>Open conversation</Button>
			<Button size="sm" variant="outline" disabled={request.busy} onclick={() => act(item, 'reminder')}>
				<BellPlus data-icon="inline-start" /> Move to reminders
			</Button>
			<Button size="sm" variant="outline" disabled={request.busy} onclick={() => act(item, 'mute')}>Mute</Button>
			<Button size="sm" variant="ghost" disabled={request.busy} onclick={() => act(item, 'dismiss')}>Dismiss</Button>
		</div>
	</Modal>
{:else if rules}
	<Modal title="Importance rules" close={() => rules = undefined} busy={request.busy}>
		<Field.Field>
			<Field.Label for="rules">Which messages should trigger alerts?</Field.Label>
			<Textarea id="rules" bind:value={rules.rules} maxlength={4000} rows={8} />
		</Field.Field>
		<Status {request} progress="Saving…" />
		<div class="between">
			<Button variant="outline" disabled={request.busy || !rules.isCustom} onclick={() => saveRules(null)}>Restore defaults</Button>
			<Button disabled={request.busy || !rules.rules.trim()} onclick={() => saveRules(rules!.rules.trim())}>Save rules</Button>
		</div>
	</Modal>
{/if}
