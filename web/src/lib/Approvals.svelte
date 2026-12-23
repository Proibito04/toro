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
	import type { Dashboard, Decision } from './data.svelte.js';
	let { data, focusId }: { data:Dashboard; focusId?:string } = $props();
	let item = $derived(data.decisions.find(i => i.id === focusId));
	let group = $derived(item?.groupId ? data.decisions.filter(i => i.groupId === item?.groupId) : []);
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
	let draft = $derived(proposal ? untrack(() => item?.text ?? '') : '');
	let due = $derived(proposal ? untrack(() => local(item?.dueAt)) : '');
	async function decide(action:'approve'|'reject'|'save'|'restyle', bulk=false) {
		if (!item || busy) return;
		busy = true;
		error = '';
		try {
			const root = '/api/mobile/decisions/';
			if (bulk) {
				await api(root + 'groups/' + encodeURIComponent(item.groupId!) + '/' + action, 'POST', {
					items: group.map(({id,version}) => ({id,version}))
				});
			} else {
				const edit = action === 'save' || action === 'restyle';
				const changes = action === 'reject' ? {} : action === 'restyle' ? {restyle:true} : {
					text: item.text !== undefined && draft !== item.text ? draft : undefined,
					dueAt: item.actionType === 'create_reminder' && due !== local(item.dueAt) ? (due ? new Date(due).toISOString() : null) : undefined
				};
				const result = await api<Decision>(root + encodeURIComponent(item.id) + (edit ? '' : '/' + action),
					edit ? 'PATCH' : 'POST', {version:item.version,...changes});
				if (result.status === 'failed') throw new Error('The action failed. Check activity before trying again.');
			}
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
				<div class="between"><h2>{humanize(item.actionType)}</h2><span class="muted text-sm">{date(item.createdAt)}</span></div>
				{#if item.recipient || item.projectSlug}<strong>{item.recipient || item.projectSlug}</strong>{/if}
				{#if item.subject}<p>{item.subject}</p>{/if}
				{#if item.originalMessage}<blockquote class="notice whitespace-pre-wrap">{item.sender ?? ''} {item.originalMessage}</blockquote>{/if}
				{#if item.text !== undefined}
					<Field.Group>
						<Field.Field><Field.Label for="edit">Proposed text</Field.Label><Textarea id="edit" rows={6} bind:value={draft} /></Field.Field>
						{#if item.actionType === 'create_reminder'}<Field.Field><Field.Label for="due">Due</Field.Label><Input id="due" type="datetime-local" bind:value={due}/></Field.Field>{/if}
					</Field.Group>
					<div class="row">
						<Button variant="outline" disabled={busy || (draft === item.text && due === local(item.dueAt))} onclick={() => decide('save')}>Save changes</Button>
						{#if item.canRestyle}<Button variant="outline" disabled={busy} onclick={() => decide('restyle')}>Restyle draft</Button>{/if}
					</div>
				{:else}<p class="whitespace-pre-wrap">{item.previewText}</p>{/if}
				{#each item.attachments ?? [] as file,i (i)}<p class="muted text-sm">{file.filename}</p>{/each}
				{#if item.expiresAt}<p class="muted text-sm">Expires {date(item.expiresAt)}</p>{/if}
				<div class="row">
					<Confirm label="Approve" variant="default" disabled={busy} description="Run this action using the details shown above?" confirm={() => decide('approve')} />
					<Button variant="destructive" disabled={busy} onclick={() => decide('reject')}><X data-icon="inline-start" />Reject</Button>
				</div>
			</section>
			{#if group.length > 1}
				<div class="panel stack">
					<h2>Related approvals</h2>
					{#each group as g (g.id)}<a href={href('approvals',g.id)} class="record">{g.recipient ?? g.projectSlug ?? humanize(g.actionType)} · {g.previewText}</a>{/each}
					<div class="row">{#each ['approve','reject'] as action (action)}
						<Confirm label={humanize(action) + ' group'} disabled={busy} description={'Apply this decision to all ' + group.length + ' saved proposals? Unsaved edits are excluded.'} confirm={() => decide(action === 'approve' ? 'approve' : 'reject',true)} />
					{/each}</div>
				</div>
			{/if}
		{:else if !data.busy}<p class="notice">This action is no longer pending.</p>{/if}
	{:else}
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
							<div class="between"><strong>{d.recipient || d.projectSlug || humanize(d.actionType)}</strong><Badge variant="secondary">{humanize(d.actionType)}</Badge></div>
							<p class="muted mt-2 line-clamp-2 text-sm">{d.previewText}</p>
						</a>
					{/snippet}
				</Paged>
			{/key}
		</section>
	{/if}
</div>
