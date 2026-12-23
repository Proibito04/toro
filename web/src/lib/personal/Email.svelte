<script lang="ts">
	import { onMount } from 'svelte';
	import { Flag, Mail, MailOpen, Plus, RefreshCw, Search, Settings2 } from '@lucide/svelte';
	import { api, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { attachments, dateLabel, params, RequestState, uri } from './shared.svelte';
	import MailAccounts, { type Account } from './MailAccounts.svelte';
	import Modal from './Modal.svelte';
	import Ask from './Ask.svelte';
	import Choice from './Choice.svelte';
	import Paged from './Paged.svelte';
	import Status from './Status.svelte';

	type Summary = { id: string; accountSlug: string; subject: string; sentAt: string; isRead: boolean;
		isFlagged: boolean; fromName: string; fromAddress: string; to: string; snippet: string; hasDraft?: boolean };
	type Email = Summary & { body: string; quoted: string; canReply: boolean; draftActionId?: string;
		answeredAt?: string; context?: string; history: Pick<Summary, 'id' | 'subject' | 'sentAt'>[] };
	type Inbox = { unread: number; messages: Summary[] };
	let { focusId }: {focusId?: string} = $props();

	const request = new RequestState();
	const base = '/api/mobile/emails';
	const limit = 200;
	let inbox = $state<Inbox>();
	let accounts = $state<Account[]>([]);
	let managing = $state(false);
	let account = $state('');
	let options = $derived(accounts.map(a => ({value: a.slug, label: a.emailAddress})));
	let query = $state('');
	let unread = $state(false);
	let listKey = $state('');
	let selected = $state<Email>();
	let reply = $state('');
	let composing = $state(false);
	let proposal = $state('');
	let files = $state<FileList>();

	async function load() {
		const filters = params({ account, q: query.trim(), unread: unread ? 'true' : '', limit: String(limit) });
		inbox = await api<Inbox>(base + '?' + filters);
		listKey = filters;
	}

	async function reload() {
		accounts = await api<Account[]>('/api/email/accounts');
		if (account && !accounts.some(a => a.slug === account)) account = '';
		await load();
	}

	async function read(id: string) {
		const item = await api<Email>(base + '/' + uri(id));
		reply = '';
		selected = item;
	}

	onMount(() => {
		void request.run(async () => {
			await reload();
			managing = focusId === 'accounts' || !accounts.length;
			if (focusId && focusId !== 'accounts') await read(focusId);
		});
	});

	function refresh() {
		void request.run(load);
	}

	function sync() {
		void request.run(async () => {
			await api('/api/mobile/email/sync', 'POST', {accountSlug: account || undefined, limit: 100});
			await reload();
			request.notice = 'Sync finished.';
		});
	}

	function mark(item: Summary) {
		void request.run(async () => {
			const result = await api<{isRead:boolean; synced:boolean}>(base + '/' + uri(item.id) + '/read', 'POST', {read: !item.isRead});
			item.isRead = result.isRead;
			if (!result.synced) request.notice = 'Updated locally. Toro will retry at the next sync.';
			await load();
		});
	}

	function draft(item: Email, text?: string) {
		void request.run(async () => {
			const result = await api<{actionId:string}>(base + '/' + uri(item.id) + '/draft', 'POST', {text});
			item.draftActionId = result.actionId;
			reply = '';
			await load();
		});
	}

	function compose() {
		composing = true;
		request.error = request.notice = '';
		files = undefined;
	}

	function propose(e: SubmitEvent & {currentTarget: HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		void request.run(async () => {
			const result = await api<{id?:string}>('/api/email/send', 'POST', {
				accountSlug: data.get('accountSlug'), to: data.get('to'), cc: data.get('cc') || undefined,
				subject: data.get('subject'), text: data.get('text'), attachments: await attachments(files),
				confirmed: false
			});
			composing = false;
			files = undefined;
			proposal = result.id || '';
			request.notice = 'Draft saved for approval.';
		});
	}
</script>

<div class="stack">
	<div class="between">
		<div class="row">
			<h2>Inbox</h2>
			{#if inbox}<Badge variant="secondary">{inbox.unread} unread</Badge>{/if}
		</div>
		<div class="row">
			<Button variant="outline" aria-expanded={managing} onclick={() => managing = !managing} disabled={request.busy}>
				<Settings2 data-icon="inline-start" /> Accounts
			</Button>
			<Button variant="outline" onclick={sync} disabled={request.busy || !accounts.length}>
				<RefreshCw data-icon="inline-start" /> {account ? 'Sync account' : 'Sync all'}
			</Button>
			<Button onclick={compose} disabled={request.busy || !accounts.length}><Plus data-icon="inline-start" /> Compose</Button>
		</div>
	</div>
	{#if managing}<MailAccounts {accounts} {reload} />{/if}
	<form class="p-controls" onsubmit={(e) => { e.preventDefault(); refresh(); }}>
		<Input type="search" aria-label="Search mail" placeholder="Search mail" bind:value={query} maxlength={200} />
		<Choice label="Account" items={options} empty="All accounts" bind:value={account} disabled={request.busy}
			change={(v) => { account = v; refresh(); }} />
		<label class="p-check"><input type="checkbox" bind:checked={unread} disabled={request.busy}
			onchange={e => { unread = e.currentTarget.checked; refresh(); }} /> Unread only</label>
		<Button type="submit" variant="outline" disabled={request.busy}><Search data-icon="inline-start" /> Search</Button>
	</form>

	{#if !selected && !composing}
		<Status {request} />
		{#if proposal}<Button variant="outline" href={href('approvals', proposal)} class="self-start">Review draft</Button>{/if}
	{/if}
	{#if inbox}
		<div class="panel">
			{#key listKey}
				<Paged items={inbox.messages} {limit} empty="No mail in this view. Sync an account or adjust the search.">
					{#snippet row(item)}
						<div class="record between">
							<Button size="icon-sm" variant="ghost" disabled={request.busy} onclick={() => mark(item)}
								aria-label={(item.isRead ? 'Mark unread ' : 'Mark read ') + item.subject} title={item.isRead ? 'Mark unread' : 'Mark read'}>
								{#if item.isRead}<MailOpen />{:else}<Mail />{/if}
							</Button>
							<button type="button" class="p-main p-entry" disabled={request.busy} onclick={() => request.run(() => read(item.id))}>
								<span class="p-meta muted">{item.fromName || item.fromAddress} · {item.accountSlug}</span>
								<strong class={['p-cut', { 'font-normal': item.isRead }]}>{item.subject || '(No subject)'}</strong>
								<span class="p-cut p-preview muted">{item.snippet}</span>
							</button>
							<div class="p-meta muted">
								{#if item.isFlagged}<Flag class="size-4" aria-label="Flagged" />{/if}
								{#if item.hasDraft}<Badge variant="secondary">Draft</Badge>{/if}
								<time datetime={item.sentAt}>{dateLabel(item.sentAt)}</time>
							</div>
						</div>
					{/snippet}
				</Paged>
			{/key}
		</div>
	{/if}
</div>

{#if selected}
	{#key selected.id}
		{const mail = $derived(selected)}
		<Modal title={mail.subject || '(No subject)'} busy={request.busy} close={() => selected = undefined}>
			<div class="between">
				<div class="p-main">
					<strong>{mail.fromName} &lt;{mail.fromAddress}&gt;</strong>
					<p class="muted text-sm">To {mail.to} · {dateLabel(mail.sentAt)}</p>
				</div>
				<Button size="sm" variant="outline" disabled={request.busy} onclick={() => mark(mail)}>Mark {mail.isRead ? 'unread' : 'read'}</Button>
			</div>
			<p class="p-copy">{mail.body || 'No plain text available.'}</p>
			{#if mail.quoted}<details><summary>Quoted thread</summary><p class="p-copy muted">{mail.quoted}</p></details>{/if}
			{#if mail.context}<details><summary>Sender context</summary><p class="p-copy muted">{mail.context}</p></details>{/if}
			{#if mail.history.length}
				<details><summary>Earlier messages</summary>
					{#each mail.history as previous (previous.id)}
						<button class="p-entry record" disabled={request.busy} onclick={() => request.run(() => read(previous.id))}>
							<strong>{previous.subject || '(No subject)'}</strong> · {dateLabel(previous.sentAt)}
						</button>
					{/each}
				</details>
			{/if}
			{#if mail.answeredAt}<p class="muted">Answered {dateLabel(mail.answeredAt)}</p>{/if}
			<Status {request} progress="Working…" />
			{#if mail.draftActionId}
				<Button href={href('approvals', mail.draftActionId)}>Review reply</Button>
			{:else if mail.canReply}
				<Field.Field>
					<Field.Label for="mail-reply">Reply for approval</Field.Label>
					<Textarea id="mail-reply" bind:value={reply} maxlength={20000} placeholder="Write your reply or ask Toro to draft it" />
				</Field.Field>
				<div class="row">
					<Button onclick={() => draft(mail, reply.trim() || undefined)} disabled={request.busy}>{reply.trim() ? 'Save reply for review' : 'Draft with Toro'}</Button>
					<Ask kind="email" id={mail.id} />
				</div>
			{/if}
		</Modal>
	{/key}
{:else if composing}
	<Modal title="New email" busy={request.busy} close={() => composing = false}>
		<form class="stack" onsubmit={propose}>
			<Field.Group class="gap-4">
				<Field.Field>
					<Field.Label for="from-account">From</Field.Label>
					<Choice label="From" id="from-account" items={options} name="accountSlug" value={account || accounts[0]?.slug} required />
				</Field.Field>
				{#each ['to', 'cc', 'subject'] as name (name)}
					<Field.Field>
						<Field.Label for={'mail-' + name}>{name === 'cc' ? 'Cc' : name === 'to' ? 'To' : 'Subject'}</Field.Label>
						<Input id={'mail-' + name} {name} type={name === 'subject' ? 'text' : 'email'} multiple={name !== 'subject'} required={name === 'to'} />
					</Field.Field>
				{/each}
				<Field.Field>
					<Field.Label for="mail-body">Message</Field.Label>
					<Textarea id="mail-body" name="text" rows={6} required />
				</Field.Field>
				<Field.Field>
					<Field.Label for="mail-files">Attachments</Field.Label>
					<Input id="mail-files" type="file" multiple bind:files />
					<Field.Description>Up to 10 files and 15 MiB in total.</Field.Description>
				</Field.Field>
			</Field.Group>
			<Status {request} progress="Preparing draft…" />
			<Button type="submit" disabled={request.busy}>Save for approval</Button>
		</form>
	</Modal>
{/if}
