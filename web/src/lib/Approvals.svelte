<script lang="ts">
	import { untrack } from 'svelte';
	import { ArrowLeft, ArrowUpRight, X } from '@lucide/svelte';
	import { Button } from './components/ui/button/index.js';
	import { Input } from './components/ui/input/index.js';
	import { Badge } from './components/ui/badge/index.js';
	import { Textarea } from './components/ui/textarea/index.js';
	import * as Field from './components/ui/field/index.js';
	import * as Alert from './components/ui/alert/index.js';
	import Paged from './personal/Paged.svelte';
	import Confirm from './automation/Confirm.svelte';
	import { api, date, href, humanize, message, go } from './api.js';
	import { categoryNames } from './automation/builder/labels.js';
	import { visible } from './automation/shared.svelte.js';
	import type { Dashboard, Decision } from './data.svelte.js';
	let { data, focusId }: { data:Dashboard; focusId?:string } = $props();
	let item = $derived(data.decisions.find(i => i.id === focusId));
	let group = $derived(item?.groupId ? data.decisions.filter(i => i.groupId === item?.groupId) : []);
	/** This approval lets a queued run take one step. The other actions happen as soon as they are approved. */
	let step = $derived(item?.actionType === 'workflow_step');
	let approval = $derived(step ? 'Authorize step' : item?.locked && item.channel ? 'Approve and send' : 'Approve');
	const nameOf = ({actionType}:Decision) => actionType === 'workflow_step' ? 'Checklist step' : humanize(actionType);
	const channelName = ({channel = ''}:Decision) => categoryNames[channel] ?? humanize(channel);
	const size = (bytes:number) => bytes.toLocaleString('en-GB') + ' bytes';
	let busy = $state(false);
	let error = $state('');
	let query = $state('');
	let matches = $derived(data.decisions.filter(d => [d.previewText,d.recipient,d.actionType].join(' ').toLowerCase().includes(query.toLowerCase())));
	function local(value?:string) {
		if (!value) return '';
		const date = new Date(value);
		return new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0,16);
	}
	// Polling refreshes the objects even while an owner is editing a draft.
	let proposal = $derived(item && item.id + '/' + item.version);
	// Each version includes its proposal ID. Keep the dialog across identical
	// refreshes, but require a new confirmation after any edit or membership change.
	let groupVersion = $derived(group.map(g => g.version).join('/'));
	let draft = $derived(proposal ? untrack(() => item?.text ?? '') : '');
	let due = $derived(proposal ? untrack(() => local(item?.dueAt)) : '');
	async function decide(action:'approve'|'reject'|'save'|'restyle', bulk=false) {
		if (!item || busy) return;
		// A refresh can remove the pending card while its decision is in flight.
		const reviewed = item;
		busy = true;
		error = data.notice = '';
		try {
			const root = '/api/mobile/decisions/';
			if (bulk) {
				const results = await api<Decision[]>(root + 'groups/' + encodeURIComponent(item.groupId!) + '/' + action, 'POST', {
					items: group.map(({id,version}) => ({id,version}))
				});
				if (results.some(result => result.status === 'failed')) {
					data.notice = 'Toro could not confirm every action in this group. Check each destination before trying again.';
				}
			} else {
				const edit = action === 'save' || action === 'restyle';
				const changes = action === 'reject' ? {} : action === 'restyle' ? {restyle:true} : {
					text: item.text !== undefined && draft !== item.text ? draft : undefined,
					dueAt: item.actionType === 'create_reminder' && due !== local(item.dueAt) ? (due ? new Date(due).toISOString() : null) : undefined
				};
				const result = await api<Decision>(root + encodeURIComponent(item.id) + (edit ? '' : '/' + action),
					edit ? 'PATCH' : 'POST', {version:item.version,...changes});
				if (result.status === 'failed') throw new Error('Toro could not confirm this action. Check the destination before trying again.');
				if (action === 'approve') {
					data.notice = reviewed.actionType === 'workflow_step' ? 'Authorized. Toro queued this step and will run it next.'
						: result.status !== 'executed' ? 'Approved.'
						: reviewed.channel ? `Sent to ${visible(reviewed.recipient ?? channelName(reviewed))}.` : 'Approved and completed.';
				}
			}
			if (action === 'reject') data.notice = 'Rejected. Nothing was sent or changed.';
			if (action === 'approve' || action === 'reject') go('approvals');
		} catch(e) { error = message(e); }
		finally { busy = false; void data.refresh(); }
	}
</script>

<div class="stack">
	{#if error}<Alert.Root variant="destructive"><Alert.Description>{error}</Alert.Description></Alert.Root>{/if}
	{#if focusId}
		<div><Button variant="ghost" href={href('approvals')}><ArrowLeft data-icon="inline-start" />All approvals</Button></div>
		{#if item}
			<section class="panel stack">
				<div class="between"><h2>{nameOf(item)}</h2><span class="muted text-sm">{date(item.createdAt)}</span></div>
				{#if item.recipient || item.projectSlug}<strong>{#if item.locked && item.channel}{channelName(item) + ' · '}{/if}<bdi>{visible(item.recipient || item.projectSlug || '')}</bdi></strong>{/if}
				{#if item.subject}<p>{item.subject}</p>{/if}
				{#if item.originalMessage}<blockquote class="notice whitespace-pre-wrap">{item.sender ?? ''} {item.originalMessage}</blockquote>{/if}
				{#if item.locked}
					<div class="notice stack">
						<p class="whitespace-pre-wrap">{visible(item.previewText)}</p>
						{#if item.text && !item.previewText.includes(item.text)}<p class="whitespace-pre-wrap">{visible(item.text)}</p>{/if}
					</div>
					<p class="muted text-sm">An automation prepared this. Review it exactly as shown, or reject it.</p>
				{:else if item.text !== undefined}
					{#if item.actionType === 'create_reminder' && item.previewText !== item.text}<p class="notice whitespace-pre-wrap">{item.previewText}</p>{/if}
					<Field.Group>
						<Field.Field><Field.Label for="edit">Proposed text</Field.Label><Textarea id="edit" rows={6} bind:value={draft} /></Field.Field>
						{#if item.actionType === 'create_reminder'}<Field.Field><Field.Label for="due">Due</Field.Label><Input id="due" type="datetime-local" bind:value={due}/></Field.Field>{/if}
					</Field.Group>
					<div class="row">
						<Button variant="outline" disabled={busy || (draft === item.text && due === local(item.dueAt))} onclick={() => decide('save')}>Save changes</Button>
						{#if item.canRestyle}<Button variant="outline" disabled={busy} onclick={() => decide('restyle')}>Restyle draft</Button>{/if}
					</div>
				{:else}<p class="whitespace-pre-wrap">{item.previewText}</p>{/if}
				{#each item.attachments ?? [] as file,i (i)}
					<p class="muted text-sm"><bdi>{visible(file.filename)}</bdi>{#if file.sizeBytes !== undefined}{' · ' + size(file.sizeBytes)}{/if}{#if file.sha256}<br /><span class="font-mono text-xs">SHA-256 {file.sha256}</span>{/if}</p>
				{/each}
				{#if item.expiresAt}<p class="muted text-sm">Expires {date(item.expiresAt)}</p>{/if}
				<div class="row">
					{#key proposal}
						<Confirm label={approval} variant="default" disabled={busy} description={step ? 'Let the run continue with this step, using exactly the details shown?' : 'Run this action using the details shown above?'} confirm={() => decide('approve')} />
					{/key}
					<Button variant="destructive" disabled={busy} onclick={() => decide('reject')}><X data-icon="inline-start" />Reject</Button>
				</div>
			</section>
			{#if group.length > 1}
				<div class="panel stack">
					<h2>Related approvals</h2>
					{#each group as g (g.id)}<a href={href('approvals',g.id)} class="record">{g.recipient ?? g.projectSlug ?? humanize(g.actionType)} · {g.previewText}</a>{/each}
					{#key groupVersion}
						<div class="row">{#each ['approve','reject'] as action (action)}
							<Confirm label={humanize(action) + ' group'} disabled={busy} description={'Apply this decision to all ' + group.length + ' saved proposals? Unsaved edits are excluded.'} confirm={() => decide(action === 'approve' ? 'approve' : 'reject',true)} />
						{/each}</div>
					{/key}
				</div>
			{/if}
		{:else if !data.busy}<p class="notice">This action is no longer pending.</p>{/if}
	{:else}
		{#if data.notice}<div class="notice between" role="status"><span>{data.notice}</span><Button variant="ghost" size="icon-sm" aria-label="Dismiss" onclick={() => data.notice = ''}><X /></Button></div>{/if}
		{#if data.pending.length}
			<section class="panel">
				<h2>Browser requests</h2>
				{#each data.pending as run (run.id)}
					<a class="record between" href={href(run.task ? 'tasks':'runs',run.id)}><span>{run.goal} · {run.need?.label}</span><ArrowUpRight size={17} /></a>
				{/each}
			</section>
		{/if}
		<section class="panel">
			<div class="between"><h2>Pending actions</h2><Input type="search" bind:value={query} class="max-w-64" aria-label="Search approvals" placeholder="Search approvals…" /></div>
			{#key query}
				<Paged items={matches} empty="No pending actions.">
					{#snippet row(d)}
						<a class="record block" href={href('approvals',d.id)}>
							<div class="between"><strong>{d.recipient || d.projectSlug || nameOf(d)}</strong><Badge variant="secondary">{nameOf(d)}</Badge></div>
							<p class="muted mt-2 line-clamp-2 text-sm">{d.locked ? visible(d.previewText) : d.previewText}</p>
						</a>
					{/snippet}
				</Paged>
			{/key}
		</section>
	{/if}
</div>
