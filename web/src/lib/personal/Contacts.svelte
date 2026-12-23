<script lang="ts">
	import { onMount } from 'svelte';
	import { Bell, BookUser, Mail, MessageSquare, Pencil, Phone, Search, UserPlus } from '@lucide/svelte';
	import { api, href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import { RequestState, dateLabel, uri, type RecordItem } from './shared.svelte';
	import { tool } from './tools';
	import Status from './Status.svelte';
	import Choice from './Choice.svelte';
	import Modal from './Modal.svelte';
	import Paged from './Paged.svelte';

	type Contact = {
		id: string; name: string; organization?: string; addressBook: string;
		emails?: string[]; phones?: string[]; birthday?: string; note?: string; addresses?: string[];
	};
	type Hit = {
		messageId: string; conversationId: string; conversationTitle: string; contact?: {name: string};
		senderName?: string; source: string; role: string; content: string; sentAt: string;
	};
	let { focusId }: {focusId?: string} = $props();
	const request = new RequestState();
	const limit = 50;
	let query = $state('');
	let book = $state('');
	let applied = $state('');
	let contacts = $state<Contact[]>([]);
	let contact = $state<Contact>();
	let mode = $state<'detail' | 'edit' | 'messages' | 'reminders' | 'sender'>();
	let duplicate = $state('');
	let reminders = $state<RecordItem[]>([]);
	let messages = $state<Hit[]>([]);
	let messageSearch = $state('');
	let messageKey = $state('');
	let sender = $state<Hit>();
	let linkMode = $state('manual');
	let title = $derived(mode === 'edit' ? (contact ? 'Edit contact' : 'New contact') : contact?.name || 'Contact');

	const textOf = (lines?: string[]) => lines?.join('\n') ?? '';
	const point = (line: string) => {
		const match = /^(.*?) \(([^()]+)\)$/.exec(line);
		return match ? { value: match[1].trim(), types: match[2].split(',').map(t => t.trim()).filter(Boolean) } : { value: line };
	};
	const sourceName = (hit: Hit) => hit.source === 'whatsapp' ? 'WhatsApp' : 'Telegram';

	function reset() {
		request.error = request.notice = duplicate = '';
		sender = undefined;
	}

	function create() {
		reset();
		contact = undefined;
		mode = 'edit';
	}

	function search() {
		void request.run(async () => {
			const term = query.trim();
			if (!term) throw new Error('Enter a name, company, phone number or email.');
			contacts = await tool<Contact[]>('search_contacts', {query:term, address_book:book.trim() || undefined, limit});
			applied = term;
		});
	}

	function open(id: string) {
		void request.run(async () => {
			contact = await tool<Contact>('get_contact', {contact_id:id});
			mode = 'detail';
			reset();
		});
	}

	onMount(() => {
		if (focusId === 'new') create();
		else if (focusId) open(focusId);
	});

	function save(e: SubmitEvent & {currentTarget: HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		const get = (name: string) => String(data.get(name) ?? '').trim();
		void request.run(async () => {
			const original = contact;
			const fullName = get('full_name');
			if (!fullName) throw new Error('Enter the contact’s name.');
			const body: Record<string, unknown> = {full_name: fullName};
			if (original) body.contact_id = original.id;
			else if (get('address_book')) body.address_book = get('address_book');
			for (const key of ['given_name','family_name']) if (get(key)) body[key] = get(key);
			for (const key of ['organization','note'] as const) {
				if (data.has(key) && get(key) !== (original?.[key] || '').trim()) body[key] = get(key);
			}
			if (data.has('birthday') && get('birthday') !== (original?.birthday ?? '')) body.birthday = get('birthday') || null;
			for (const key of ['emails','phones'] as const) {
				if (get(key) === textOf(original?.[key])) continue;
				body[key] = get(key).split('\n').map(s => s.trim()).filter(Boolean).map(point);
			}
			if (!original && !duplicate) {
				const matches = await tool<Contact[]>('search_contacts', {query: fullName, limit: 3});
				if (matches.length) {
					duplicate = matches.map(c => c.name + ' · ' + c.addressBook).join(', ');
					return;
				}
			}
			const saved = await tool<Contact>(original ? 'update_contact' : 'create_contact', body);
			contact = saved;
			mode = 'detail';
			duplicate = '';
			request.notice = original ? 'Contact updated.' : 'Contact created.';
			if (contacts.some(c => c.id === saved.id)) contacts = contacts.map(c => c.id === saved.id ? saved : c);
			else {
				query = applied = saved.name;
				book = '';
				contacts = [saved];
			}
		});
	}

	function showReminders(item: Contact) {
		void request.run(async () => {
			reminders = await api<RecordItem[]>('/api/reminders?contactId=' + uri(item.id) + '&limit=100');
			mode = 'reminders';
		});
	}

	function showMessages(item: Contact, filter = '') {
		void request.run(async () => {
			messages = filter
				? (await api<Hit[]>('/api/conversations/search?q=' + uri(filter) + '&limit=100'))
					.filter(m => m.role === 'member' && ['whatsapp','telegram_user'].includes(m.source))
				: await tool<Hit[]>('get_contact_messages', {contact_id:item.id, limit:100});
			messageSearch = messageKey = filter;
			mode = 'messages';
		});
	}

	function link(item: Contact, hit: Hit) {
		void request.run(async () => {
			await tool('set_sender_contact', {message_id:hit.messageId, mode:linkMode, contact_id:linkMode === 'manual' ? item.id : undefined});
			mode = 'detail';
			request.notice = 'Sender matching updated.';
		});
	}
</script>

<div class="stack">
	<form class="p-controls" onsubmit={e => {e.preventDefault(); search();}}>
		<Input type="search" aria-label="Search contacts" placeholder="Name, company, phone or email" bind:value={query} required />
		<Input class="max-w-48" aria-label="Address book" placeholder="All address books" bind:value={book} />
		<Button type="submit" variant="outline" disabled={request.busy}><Search />Search</Button>
		<Button onclick={create} disabled={request.busy}><UserPlus />New contact</Button>
	</form>
	{#if !mode}<Status {request} />{/if}
	<section class="panel">
		{#if applied}
			<h2>Results for “{applied}”</h2>
			{#key contacts}
				<Paged items={contacts} {limit} empty="No matches. Try another spelling or search by phone number.">
					{#snippet row(item)}
						<button class="record between text-left w-full" disabled={request.busy} onclick={() => open(item.id)}>
							<span class="p-main">
								<strong>{item.name}</strong>
								{#if item.organization}<span class="p-meta muted">{item.organization}</span>{/if}
								<span class="p-meta">{item.emails?.[0] || item.phones?.[0] || ''}</span>
							</span>
							<Badge variant="outline">{item.addressBook}</Badge>
						</button>
					{/snippet}
				</Paged>
			{/key}
		{:else}
			<Empty.Root><Empty.Header>
				<Empty.Media variant="icon"><BookUser /></Empty.Media>
				<Empty.Title>Find a contact</Empty.Title>
				<Empty.Description>Search your address books to see contact details, recent messages and open reminders.</Empty.Description>
			</Empty.Header></Empty.Root>
		{/if}
	</section>
</div>

{#if mode}
	<Modal {title} busy={request.busy} close={() => {reset(); mode = undefined;}}>
		{#if mode === 'edit'}
			<form class="stack" onsubmit={save} oninput={() => duplicate = ''}>
				<Field.Group class="gap-4">
					<Field.Field><Field.Label for="contact-name">Full name</Field.Label><Input id="contact-name" name="full_name" value={contact?.name || ''} required /></Field.Field>
					<details>
						<summary>Given and family names</summary>
						{#if contact}<p class="muted text-sm mb-3">Leave blank to preserve existing name fields.</p>{/if}
						<div class="p-form-grid">
							<Field.Field><Field.Label for="given">Given name</Field.Label><Input id="given" name="given_name" /></Field.Field>
							<Field.Field><Field.Label for="family">Family name</Field.Label><Input id="family" name="family_name" /></Field.Field>
						</div>
					</details>
					<div class="p-form-grid">
						<Field.Field><Field.Label for="organization">Company</Field.Label><Input id="organization" name="organization" value={contact?.organization ?? ''} /></Field.Field>
						<Field.Field><Field.Label for="birthday">Birthday</Field.Label>
							{#if contact?.birthday && !/^\d{4}-\d{2}-\d{2}$/.test(contact.birthday)}<Input id="birthday" value={contact.birthday} readonly />
							{:else}<Input id="birthday" name="birthday" type="date" value={contact?.birthday || ''} />{/if}
						</Field.Field>
					</div>
					<div class="p-form-grid">
						<Field.Field><Field.Label for="emails">Emails</Field.Label><Textarea id="emails" name="emails" rows={2} placeholder="name@example.com (work)" value={textOf(contact?.emails)} /></Field.Field>
						<Field.Field><Field.Label for="phones">Phone numbers</Field.Label><Textarea id="phones" name="phones" rows={2} placeholder="+39 333 1234567 (cell)" value={textOf(contact?.phones)} /></Field.Field>
					</div>
					<p class="muted text-sm">Enter one per line. Include labels in parentheses, such as (work,cell).</p>
					<Field.Field><Field.Label for="contact-note">Note</Field.Label><Textarea id="contact-note" name="note" rows={2} value={contact?.note || ''} disabled={contact?.note?.length === 300} />
						{#if contact?.note?.length === 300}<Field.Description>Preview only. Edit the full note in your address book.</Field.Description>{/if}
					</Field.Field>
					{#if !contact}
						<Field.Field><Field.Label for="book">Address book</Field.Label><Input id="book" name="address_book" placeholder="Default address book" value={book} /></Field.Field>
					{/if}
				</Field.Group>
				{#if duplicate}<p class="notice">Possible matches for this name include {duplicate}. Create a separate contact?</p>{/if}
				<Status {request} progress="Checking and saving contact…" />
				<div class="row">
					<Button type="submit" disabled={request.busy}>{contact ? 'Save changes' : duplicate ? 'Create anyway' : 'Create contact'}</Button>
					<Button variant="outline" disabled={request.busy} onclick={() => {reset(); mode = contact ? 'detail' : undefined;}}>Cancel</Button>
				</div>
			</form>
		{:else if contact}
			{const item = $derived(contact)}
			<Status {request} />
			{#if mode === 'detail'}
				<div class="between"><div><Badge variant="outline">{item.addressBook}</Badge>{#if item.organization}<p class="mt-2">{item.organization}</p>{/if}</div>
					<Button disabled={request.busy} variant="outline" onclick={() => {reset(); mode = 'edit';}}><Pencil />Edit contact</Button>
				</div>
				{#each item.emails ?? [] as address, i (i)}
					<a class="row text-sm underline" href={'mailto:' + encodeURIComponent(point(address).value)}><Mail size={16} />{address}</a>
				{/each}
				{#each item.phones ?? [] as phone, i (i)}
					<a class="row text-sm underline" href={'tel:' + point(phone).value.replace(/[^\d+]/g, '')}><Phone size={16} />{phone}</a>
				{/each}
				{#each item.addresses ?? [] as address, i (i)}<p>{address}</p>{/each}
				{#if item.birthday}<p>Birthday · {dateLabel(item.birthday)}</p>{/if}
				{#if item.note}<p class="p-copy muted">{item.note}{item.note.length === 300 ? '…' : ''}</p>{/if}
				<div class="row">
					<Button variant="outline" disabled={request.busy} onclick={() => showMessages(item)}><MessageSquare />Messages</Button>
					<Button variant="outline" disabled={request.busy} onclick={() => showReminders(item)}><Bell />Open reminders</Button>
				</div>
			{:else}
				<div class="between">
					<h3>{mode === 'reminders' ? 'Open reminders' : mode === 'sender' ? 'Match sender' : 'Incoming messages'}</h3>
					<Button variant="outline" size="sm" disabled={request.busy} onclick={() => {reset(); mode = 'detail';}}>Back to contact</Button>
				</div>
				{#if mode === 'reminders'}
					<Paged items={reminders} limit={100} empty="No open reminders linked to this contact.">
						{#snippet row(reminder)}
							<a class="record between" href={href('reminders', reminder.id)}><strong>{reminder.title}</strong><span class="muted text-sm">{dateLabel(reminder.dueAt)}</span></a>
						{/snippet}
					</Paged>
				{:else if mode === 'messages'}
					<form class="p-controls" onsubmit={e => {e.preventDefault(); showMessages(item, messageSearch.trim());}}>
						<Input type="search" aria-label="Find incoming message" bind:value={messageSearch} placeholder="Find a message in all chats" />
						<Button variant="outline" disabled={request.busy} type="submit">Search</Button>
					</form>
					{#if messageKey}
						<div class="between"><span class="muted text-sm">Across chats · “{messageKey}”</span><Button variant="ghost" size="sm" onclick={() => showMessages(item)}>Linked only</Button></div>
					{/if}
					{#key messages}
						<Paged items={messages.map(m => ({...m,id:m.messageId}))} size={5} limit={100} empty="No matching incoming messages.">
							{#snippet row(hit)}
								<div class="record stack">
									<div><strong>{hit.senderName || 'Unknown sender'}</strong> · {sourceName(hit)}
										<p class="muted text-sm">{hit.conversationTitle} · {dateLabel(hit.sentAt)}</p>
									</div>
									<p class="p-copy">{hit.content}</p>
									<div class="row">
										<Button variant="outline" size="sm" href={href('conversations', hit.conversationId)}>Open conversation</Button>
										<Button variant="ghost" size="sm" disabled={request.busy} onclick={() => {sender = hit; linkMode = 'manual'; mode = 'sender';}}>Match sender</Button>
									</div>
								</div>
							{/snippet}
						</Paged>
					{/key}
				{:else if sender}
					{const hit = $derived(sender)}
					<div><strong>{hit.senderName || 'Unknown sender'}</strong> · {sourceName(hit)}
						<p class="muted text-sm">{hit.conversationTitle} · {dateLabel(hit.sentAt)}</p>
					</div>
					<p class="p-copy">{hit.content}</p>
					{#if hit.contact}<p>Currently linked to {hit.contact.name}</p>{/if}
					<p class="notice">This changes how Toro identifies this sender across all {sourceName(hit)} chats. Verify the message and sender before saving.</p>
					<Choice label="Sender matching" items={[{value:'manual',label:'Link to ' + item.name}, {value:'off',label:'Unlink and block matching'}, {value:'auto',label:'Restore phone matching'}]} bind:value={linkMode} />
					<div class="row">
						<Button disabled={request.busy} onclick={() => link(item, hit)}>Save matching</Button>
						<Button variant="outline" disabled={request.busy} onclick={() => {reset(); mode = 'messages';}}>Cancel</Button>
					</div>
				{/if}
			{/if}
		{/if}
	</Modal>
{/if}
