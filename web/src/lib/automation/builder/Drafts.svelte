<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowRight, FilePen } from '@lucide/svelte';
	import { href, message } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import Confirm from '../Confirm.svelte';
	import { asDate } from '../shared.svelte.js';
	import { discardDraft, listDrafts } from './builder.svelte.js';
	import type { Draft } from './types.js';

	let { automationId }: { /** Only the drafts of this automation. */ automationId?: string } = $props();
	let drafts = $state.raw<Draft[]>([]);
	let error = $state('');
	let shown = $derived(automationId ? drafts.filter(draft => draft.automationId === automationId) : drafts);

	async function load() {
		try {
			drafts = await listDrafts();
			error = '';
		} catch (problem) {
			error = message(problem);
		}
	}
	async function discard(draft: Draft) {
		let problem = '';
		try {
			await discardDraft(draft);
		} catch (cause) {
			problem = message(cause);
		}
		await load();
		error ||= problem;
	}
	onMount(() => { void load(); });
	const nameOf = ({ definition }: Draft) => typeof definition.name === 'string' && definition.name.trim() || 'Untitled automation';
	const steps = ({ definition }: Draft) => Array.isArray(definition.checklist) ? definition.checklist.length : 0;
</script>

{#if error}<p class="error" role="alert">Drafts could not be updated. {error}</p>{/if}
{#if shown.length}
	<section class="panel" aria-label="Drafts">
		<h2>{shown.length === 1 ? 'Draft' : 'Drafts'}</h2>
		{#each shown as draft (draft.id)}
			<div class="record a-row">
				<div class="a-icon"><FilePen /></div>
				<div class="a-info">
					<a href={href('automations', draft.id)}>{nameOf(draft)}</a>
					<p class="a-meta">{steps(draft)} {steps(draft) === 1 ? 'step' : 'steps'} · Edited {asDate(draft.updatedAt)}</p>
				</div>
				{#if draft.baseRevision}<Badge variant="outline">Edits version {draft.baseRevision}</Badge>{/if}
				<Button variant="outline" size="sm" href={href('automations', draft.id)} aria-label={'Continue ' + nameOf(draft)}>Continue<ArrowRight data-icon="inline-end" /></Button>
				<Confirm label="Discard" description={`Delete the draft “${nameOf(draft)}” and its conversation?`} variant="destructive" confirm={() => discard(draft)} />
			</div>
		{/each}
	</section>
{/if}
