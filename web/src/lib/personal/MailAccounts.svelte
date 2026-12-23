<script lang="ts" module>
	export interface Account {
		id: string; slug: string; emailAddress: string; displayName: string; lastSyncAt?: string;
		listening: boolean; imapHost: string; imapPort: number; imapSecure: boolean;
		smtpHost: string; smtpPort: number; smtpSecure: boolean; username: string; smtpUsername?: string;
	}
</script>

<script lang="ts">
	import { onMount } from 'svelte';
	import { Plus } from '@lucide/svelte';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import Paged from './Paged.svelte';
	import Modal from './Modal.svelte';
	import Status from './Status.svelte';
	import { dateLabel, RequestState, uri } from './shared.svelte';

	let { accounts, reload }: { accounts: Account[]; reload: () => Promise<void> } = $props();
	const request = new RequestState();
	let selected = $state<Account>();
	let mode = $state<'edit' | 'remove'>();
	let listener = $state<boolean>();
	const base = '/api/email/accounts';

	onMount(() => {
		void request.run(async () => { listener = (await api<{enabled:boolean}>('/api/email/listener')).enabled; });
	});

	function show(action: 'edit' | 'remove', account?: Account) {
		request.error = request.notice = '';
		mode = action;
		selected = account;
	}

	function mutate(task: () => Promise<string>) {
		void request.run(async () => {
			request.notice = await task();
			mode = undefined;
			await reload();
		});
	}

	function test(account: Account) {
		void request.run(async () => {
			const test = await api<{imapOk:boolean; smtpOk:boolean}>(base + '/' + uri(account.slug) + '/test', 'POST', {});
			const summary = account.emailAddress + ' · IMAP ' + (test.imapOk ? 'passed' : 'failed') + ' · SMTP ' + (test.smtpOk ? 'passed' : 'failed');
			if (!test.imapOk || !test.smtpOk) throw new Error(summary);
			request.notice = summary;
		});
	}

	function submit(e: SubmitEvent & {currentTarget: HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		const get = (key: string) => String(data.get(key) || '').trim();
		mutate(async () => {
			const slug = get('slug').toLowerCase();
			if (!selected && accounts.some(a => a.slug === slug)) throw new Error('This account ID is already in use.');
			await api(base, 'POST', {
				slug, emailAddress: get('emailAddress'), displayName: get('displayName'),
				username: get('username'), password: data.get('password'),
				imapHost: get('imapHost'), imapPort: Number(get('imapPort')), imapSecure: data.has('imapSecure'),
				smtpHost: get('smtpHost'), smtpPort: Number(get('smtpPort')), smtpSecure: data.has('smtpSecure'),
				smtpUsername: get('smtpUsername') || undefined, smtpPassword: data.get('smtpPassword') || undefined
			});
			return 'Account saved.';
		});
	}
</script>

<div class="panel stack">
	<div class="between">
		<h2>Mail accounts</h2>
		<Button onclick={() => show('edit')} disabled={request.busy}><Plus data-icon="inline-start" /> Add account</Button>
	</div>
	{#if listener === false}<p class="muted text-sm">The mail listener is disabled on this server. You can still sync manually.</p>{/if}
	{#if !mode}<Status {request} progress="Checking accounts…" />{/if}
	<Paged items={accounts} empty="Add an account to receive email.">
		{#snippet row(account)}
			<div class="record between">
				<div class="p-main">
					<strong>{account.emailAddress}</strong>
					<div class="p-meta muted">
						{account.slug} · {account.lastSyncAt ? 'Last sync ' + dateLabel(account.lastSyncAt) : 'Never synced'}
						{#if account.listening}<Badge variant="secondary">{listener ? 'Listening' : 'Listener selected'}</Badge>{/if}
					</div>
				</div>
				<div class="row">
					<Button variant="outline" size="sm" disabled={request.busy} onclick={() => test(account)}>Test</Button>
					<Button variant="outline" size="sm" disabled={request.busy} onclick={() => mutate(async () => {
						const result = await api<{syncedCount:number}>(base + '/' + uri(account.slug) + '/sync', 'POST', {limit: 100});
						return 'Synced ' + result.syncedCount + ' messages.';
					})}>Sync</Button>
					<Button variant="outline" size="sm" disabled={request.busy} onclick={() => mutate(async () => {
						await api(base + '/' + uri(account.slug) + '/listening', 'POST', {enabled: !account.listening});
						return 'Listener preference saved.';
					})}>{account.listening ? 'Stop listening' : 'Listen'}</Button>
					<Button variant="outline" size="sm" disabled={request.busy} onclick={() => show('edit', account)}>Edit</Button>
					<Button variant="destructive" size="sm" disabled={request.busy} onclick={() => show('remove', account)}>Remove</Button>
				</div>
			</div>
		{/snippet}
	</Paged>
</div>

{#if mode === 'edit'}
	<Modal title={selected ? 'Edit account' : 'Add account'} close={() => mode = undefined} busy={request.busy}>
		<form class="stack" onsubmit={submit} autocomplete="off">
			<Field.Group class="gap-4">
				<div class="p-form-grid">
					<Field.Field>
						<Field.Label for="mail-id">Account ID</Field.Label>
						<Input id="mail-id" name="slug" placeholder="work" pattern={selected ? undefined : '(?:[a-zA-Z0-9_]|-)+'}
							value={selected?.slug} readonly={Boolean(selected)} required />
					</Field.Field>
					<Field.Field>
						<Field.Label for="mail-address">Email address</Field.Label>
						<Input id="mail-address" type="email" name="emailAddress" value={selected?.emailAddress} required />
					</Field.Field>
					<Field.Field>
						<Field.Label for="mail-name">Display name</Field.Label>
						<Input id="mail-name" name="displayName" value={selected?.displayName} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="mail-user">Username</Field.Label>
						<Input id="mail-user" name="username" value={selected?.username} required />
					</Field.Field>
				</div>
				<Field.Field>
					<Field.Label for="mail-secret">Mailbox password</Field.Label>
					<Input id="mail-secret" name="password" type="password" autocomplete="new-password" required />
					{#if selected}<Field.Description>Re-enter your password and any separate SMTP credentials to save changes.</Field.Description>{/if}
				</Field.Field>
				{#each ['imap', 'smtp'] as protocol (protocol)}
					<Field.Set>
						<Field.Legend>{protocol.toUpperCase()}</Field.Legend>
						<div class="p-form-grid">
							<Field.Field>
								<Field.Label for={protocol + '-host'}>Host</Field.Label>
								<Input id={protocol + '-host'} name={protocol + 'Host'} value={protocol === 'imap' ? selected?.imapHost : selected?.smtpHost} required />
							</Field.Field>
							<Field.Field>
								<Field.Label for={protocol + '-port'}>Port</Field.Label>
								<Input id={protocol + '-port'} name={protocol + 'Port'} type="number" min={1} max={65535}
									value={protocol === 'imap' ? selected?.imapPort ?? 993 : selected?.smtpPort ?? 465} required />
							</Field.Field>
						</div>
						<label class="p-check"><input name={protocol + 'Secure'} type="checkbox"
							checked={(protocol === 'imap' ? selected?.imapSecure : selected?.smtpSecure) ?? true} /> Connect with TLS</label>
					</Field.Set>
				{/each}
				<div class="p-form-grid">
					<Field.Field>
						<Field.Label for="smtp-user">Separate SMTP username</Field.Label>
						<Input id="smtp-user" name="smtpUsername" value={selected?.smtpUsername ?? ''} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="smtp-secret">Separate SMTP password</Field.Label>
						<Input id="smtp-secret" type="password" name="smtpPassword" autocomplete="new-password" />
					</Field.Field>
				</div>
			</Field.Group>
			<Status {request} progress="Saving…" />
			<Button type="submit" disabled={request.busy}>Save account</Button>
		</form>
	</Modal>
{:else if mode === 'remove' && selected}
	{const account = $derived(selected)}
	<Modal title="Remove account?" close={() => mode = undefined} busy={request.busy}>
		<p>Remove {account.emailAddress} and its cached messages from Toro? Your mailbox on the provider will remain available.</p>
		<Status {request} progress="Removing…" />
		<Button variant="destructive" disabled={request.busy} onclick={() => mutate(async () => {
			await api(base + '/' + uri(account.slug), 'DELETE');
			return 'Account removed.';
		})}>Remove account</Button>
	</Modal>
{/if}
