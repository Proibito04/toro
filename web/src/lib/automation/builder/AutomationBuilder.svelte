<script lang="ts">
	import { onMount } from 'svelte';
	import { replaceState } from '$app/navigation';
	import { ArrowLeft, ChevronDown, CloudCheck, CloudOff, Save, Sparkles } from '@lucide/svelte';
	import { go, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import { asDate, visible } from '../shared.svelte.js';
	import AutomationChat from './AutomationChat.svelte';
	import AutomationReview from './AutomationReview.svelte';
	import { library, type Builder } from './builder.svelte.js';
	import Changes from './Changes.svelte';
	import ChecklistEditor from './ChecklistEditor.svelte';
	import { withKey } from './definition.js';
	import Issues from './Issues.svelte';
	import JsonEditor from './JsonEditor.svelte';
	import { categoryNames, isOwner } from './labels.js';
	import PolicyEditor from './PolicyEditor.svelte';
	import ProblemList from './ProblemList.svelte';
	import { describeTrigger } from './schedule.js';
	import TriggerEditor from './TriggerEditor.svelte';

	let { builder, close, chat = false }: {
		builder: Builder; close: () => void;
		/** Whether the owner asked to start with the assistant. */
		chat?: boolean;
	} = $props();
	const id = $props.id();
	let leaving = $state(false);
	let approving = $state(false);
	let problems = $state(false);
	let seen = $state(0);
	let definition = $derived(builder.definition);
	let count = $derived(builder.errors.length);
	let unread = $derived(!builder.assistantOpen && builder.chat.length > seen);
	let saved = $derived(
		builder.gone ? 'Not saved'
		: builder.conflict ? 'Waiting for your choice'
		: builder.saveError ? 'Not saved'
		: builder.saving ? 'Saving…'
		: builder.dirty ? 'Unsaved changes'
		: builder.savedAt ? 'Saved ' + builder.savedAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'Not saved yet');
	/** One line about what stands between this draft and an enabled automation. */
	let next = $derived(
		builder.ready ? 'Simulated. Review the plan, then approve it.'
		: builder.outdated ? 'Update this draft to the active version first.'
		: !definition.checklist.length ? 'Add a step to get started.'
		: count ? `${count} ${count === 1 ? 'thing' : 'things'} to complete` : 'Simulate the plan to review it.');

	onMount(() => {
		void library.load();
		if (chat) builder.assistantOpen = true;
		seen = builder.chat.length;
		// Edits also arrive from Telegram and other devices.
		const check = () => { if (!document.hidden) void builder.sync(); };
		const timer = setInterval(check, 20_000);
		document.addEventListener('visibilitychange', check);
		return () => {
			clearInterval(timer);
			document.removeEventListener('visibilitychange', check);
			if (builder.dirty) void builder.save();
		};
	});
	// The address follows the draft, so a reload or another device opens the same one.
	$effect(() => {
		const address = builder.id && href('automations', builder.id);
		if (address && location.hash !== address) replaceState(address, {});
	});

	function toggleAssistant() {
		builder.assistantOpen = !builder.assistantOpen;
		seen = builder.chat.length;
	}
	async function discard() {
		leaving = false;
		if (await builder.discard()) close();
	}
	async function approve() {
		approving = false;
		const automation = await builder.publish();
		if (automation) go('automations', automation.id);
	}
</script>

<svelte:window onbeforeunload={event => { if (builder.dirty && !builder.gone) event.preventDefault(); }} ononline={() => { if (builder.dirty) void builder.save(); }} />

<div class="builder">
	<div class="top">
		<Button variant="ghost" size="icon" aria-label="Back" title="Back" onclick={close}><ArrowLeft /></Button>
		<div class="title" data-area="name">
			<Input class="name" aria-label="Automation name" placeholder="Name this automation" maxlength={120} autocomplete="off"
				bind:value={() => definition.name, name => builder.change(current => ({ ...current, name: String(name) }))} />
			<Badge variant="secondary">Draft</Badge>
		</div>
		<Tabs.Root bind:value={builder.view}>
			<Tabs.List aria-label="View">
				<Tabs.Trigger value="edit">Edit</Tabs.Trigger>
				<Tabs.Trigger value="review">Review</Tabs.Trigger>
			</Tabs.List>
		</Tabs.Root>
	</div>

	{#if builder.gone}
		<div class="notice between" role="alert">
			<span>This draft was approved or discarded on another device.</span>
			<div class="row"><Button size="sm" onclick={builder.saveCopy}>Keep as a new draft</Button><Button size="sm" variant="outline" onclick={() => { builder.close(); close(); }}>Close</Button></div>
		</div>
	{:else if builder.conflict}
		<div class="panel stack conflict" role="alert">
			<h3>Another device changed the same fields</h3>
			<Changes changes={builder.conflict.changes} steps={definition.checklist} owners={['Yours', 'Other device']} />
			<p class="muted text-sm">All other changes are already combined.</p>
			<div class="row"><Button size="sm" onclick={() => builder.settleConflict('mine')}>Keep my values</Button><Button size="sm" variant="outline" onclick={() => builder.settleConflict('theirs')}>Use the other values</Button></div>
		</div>
	{:else if builder.outdated}
		<div class="notice between" role="status">
			<span>Version {builder.versions[0].revision} was enabled after you started this draft.</span>
			<Button size="sm" onclick={builder.rebase}>Update the draft</Button>
		</div>
	{/if}
	{#if builder.saveError}<p class="error" role="alert">{builder.saveError}</p>{/if}
	{#if builder.notice}
		<div class="notice between" role="status"><span>{builder.notice}</span><Button size="sm" variant="ghost" onclick={() => builder.notice = ''}>Dismiss</Button></div>
	{/if}

	<div class="columns">
		<div class="assistant">
			<Button variant="outline" class="toggle w-full justify-between" aria-expanded={builder.assistantOpen} aria-controls={id + '-assistant'} onclick={toggleAssistant}>
				<span class="row"><Sparkles data-icon="inline-start" />Assistant{#if unread}<Badge>New reply</Badge>{/if}</span>
				<ChevronDown class={builder.assistantOpen ? 'rotate-180' : ''} />
			</Button>
			<div id={id + '-assistant'} class={['panel', 'chat', { shut: !builder.assistantOpen }]}>
				<AutomationChat {builder} autofocus={chat} />
			</div>
		</div>
		<div class="main">
			{#if builder.view === 'edit'}
				<div class="panel stack">
					<Issues issues={builder.issues.filter(issue => issue.place.area === 'name' && !!definition.name)} />
					<div data-area="trigger"><TriggerEditor {builder} /></div>
					<hr />
					<div data-area="general"><ChecklistEditor {builder} /></div>
				</div>
				<div class="panel advanced" data-area="policy">
					<PolicyEditor {builder} />
					<JsonEditor {builder} />
					<details class="section">
						<summary>Description</summary>
						<Input aria-label="Description" maxlength={1000} placeholder="What this automation is for" bind:value={() => definition.description ?? '', description => builder.change(current => withKey(current, 'description', description))} />
					</details>
				</div>
			{:else}<AutomationReview {builder} />{/if}
		</div>
	</div>

	<div class="bar" role="group" aria-label="Draft actions">
		<div class="status">
			<span class="saved" role="status">
				{#if builder.saving}<Spinner class="size-3.5" />{:else if builder.saveError || builder.gone}<CloudOff size={15} aria-hidden="true" />{:else}<CloudCheck size={15} aria-hidden="true" />{/if}{saved}
			</span>
			{#if count && !builder.ready && definition.checklist.length && !builder.outdated}
				<button type="button" class="next" onclick={() => problems = true}>{next}</button>
			{:else}<span class="next">{next}</span>{/if}
		</div>
		<div class="actions">
			<Button variant="ghost" class="wide" disabled={builder.publishing} onclick={() => leaving = true}>Discard</Button>
			<Button variant="outline" aria-label="Save draft" title="Save draft" disabled={builder.saving || builder.gone || !!builder.conflict || (!builder.dirty && !!builder.id)} onclick={builder.save}>
				<Save class="narrow" /><span class="wide">Save draft</span>
			</Button>
			<Button variant="outline" disabled={builder.simulating || builder.publishing || !definition.checklist.length} onclick={builder.simulate}>
				{#if builder.simulating}<Spinner data-icon="inline-start" />{/if}Simulate
			</Button>
			<Button disabled={!builder.ready || builder.publishing} onclick={() => { builder.view = 'review'; approving = true; }}>
				{#if builder.publishing}<Spinner data-icon="inline-start" />{/if}Approve and enable
			</Button>
		</div>
	</div>
</div>

<Dialog.Root bind:open={problems}>
	<Dialog.Content class="max-h-[85dvh] overflow-y-auto">
		<Dialog.Header class="pr-8"><Dialog.Title>To complete</Dialog.Title><Dialog.Description>You can save this draft at any time. It needs these details before approval.</Dialog.Description></Dialog.Header>
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions (closes after any link inside, which are real buttons) -->
		<div onclick={event => { if ((event.target as HTMLElement).closest('button')) problems = false; }}><ProblemList {builder} issues={builder.errors} /></div>
	</Dialog.Content>
</Dialog.Root>
<Dialog.Root bind:open={leaving}>
	<Dialog.Content>
		<Dialog.Header><Dialog.Title>Discard this draft?</Dialog.Title>
			<Dialog.Description>{builder.automationId ? 'Your unpublished changes will be deleted. The active automation keeps running.' : 'The steps and the conversation will be deleted.'}</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer><Button variant="outline" onclick={() => leaving = false}>Keep editing</Button><Button variant="destructive" onclick={discard}>Discard draft</Button></Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
{#if builder.review}
	{const { review } = $derived(builder)}
	<Dialog.Root bind:open={approving}>
		<Dialog.Content class="max-h-[90dvh] overflow-y-auto wrap-anywhere sm:max-w-md">
			<Dialog.Header class="pr-8"><Dialog.Title>Enable “{definition.name}”?</Dialog.Title>
				<Dialog.Description>{review?.previous ? 'This replaces the active version. You can restore an earlier version later.' : 'Toro starts running this plan. You can pause it at any time.'}</Dialog.Description>
			</Dialog.Header>
			<ul class="confirm">
				<li>{describeTrigger(definition.trigger)}</li>
				{#if review?.next.length}<li>Next run: {asDate(review.next[0])}, your local time</li>{/if}
				{#each review?.simulation.review.recipients ?? [] as { channel, recipient, requiresApproval }, i (i)}
					<li>
						{requiresApproval ? 'Asks before sending to' : 'Sends to'}
						<bdi>{isOwner(channel, recipient) ? 'me' : visible(recipient) || 'a recipient chosen during the run'}</bdi>
						on {categoryNames[channel] ?? channel}{requiresApproval ? '' : ' without asking'}
					</li>
				{/each}
				{#if review?.simulation.review.approvalSteps.length}<li>{review.simulation.review.approvalSteps.length} {review.simulation.review.approvalSteps.length === 1 ? 'step waits' : 'steps wait'} for your approval in every run</li>{/if}
			</ul>
			<Dialog.Footer><Button variant="outline" onclick={() => approving = false}>Cancel</Button><Button onclick={approve}>Approve and enable</Button></Dialog.Footer>
		</Dialog.Content>
	</Dialog.Root>
{/if}

<style>
	.builder { container: builder / inline-size; display: grid; gap: 1rem; min-width: 0; }
	/* The bar at the bottom must not cover a field that receives focus. */
	.builder :global(:is(input, select, textarea, button, summary, li, [data-area])) { scroll-margin-block: 1.5rem 7rem; }
	.top { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
	.title { display: flex; align-items: center; gap: .6rem; flex: 1 1 18rem; min-width: 0; }
	.title :global(.name) { height: 2.6rem; border-color: transparent; font: 600 1.2rem Manrope, sans-serif; letter-spacing: -.03em; field-sizing: content; width: auto; min-width: min(14rem, 100%); max-width: 100%; }
	.title :global(.name:hover) { border-color: var(--input); }
	.title :global(.name:focus-visible) { border-color: var(--ring); }
	.columns { display: grid; gap: 1rem; min-width: 0; }
	.main { container: builder-main / inline-size; display: grid; align-content: start; gap: 1rem; min-width: 0; }
	.assistant { min-width: 0; display: grid; gap: .5rem; align-content: start; }
	.chat { max-height: min(75dvh, 36rem); display: grid; grid-template-rows: minmax(0, 1fr); }
	.shut { display: none; }
	hr { border-color: var(--border); }
	.advanced { padding-block: .35rem; }
	.advanced :global(details.section) { padding-block: .85rem; }
	.advanced :global(details.section + details.section) { border-top: 1px solid var(--border); }
	.advanced :global(details.section > summary) { font-size: .92rem; }
	.conflict { border-color: var(--ottone); }
	.bar { position: sticky; bottom: .6rem; z-index: 20; display: flex; align-items: center; justify-content: space-between; gap: .6rem 1rem; padding: .65rem .8rem; background: var(--card); border: 1px solid var(--border); border-radius: calc(var(--radius) + 5px); box-shadow: 0 6px 24px rgb(0 0 0 / .09); }
	.status { display: flex; flex-wrap: wrap; align-items: center; gap: .2rem 1rem; font-size: .84rem; min-width: 0; }
	.saved { display: inline-flex; align-items: center; gap: .4rem; color: var(--muted-foreground); white-space: nowrap; }
	.next { text-align: left; font-weight: 500; }
	button.next { text-decoration: underline; text-underline-offset: .22em; text-decoration-thickness: 1px; }
	.actions { display: flex; gap: .45rem; margin-left: auto; }
	.actions :global(.narrow) { display: none; }
	.confirm { display: grid; gap: .45rem; font-size: .9rem; list-style: disc; padding-left: 1.1rem; }
	.notice, .error { padding: .75rem .9rem; }
	@container builder (min-width: 56rem) {
		.columns { grid-template-columns: minmax(17rem, 21rem) minmax(0, 1fr); align-items: start; }
		.assistant { position: sticky; top: 1rem; }
		.assistant :global(.toggle) { display: none; }
		.chat, .shut { display: grid; max-height: max(22rem, 100dvh - 20.5rem); }
	}
	@container builder (max-width: 40rem) {
		.title { order: 3; flex-basis: 100%; }
		.title :global(.name) { flex: 1; min-width: 0; }
		.top > :global([data-slot=tabs]) { margin-left: auto; }
		.bar { flex-direction: column; align-items: stretch; margin-inline: -.35rem; }
		.status { justify-content: space-between; }
		.actions { margin: 0; }
		.actions :global(.wide) { display: none; }
		.actions :global(.narrow) { display: block; }
		.actions > :global(:last-child) { flex: 1; }
	}
</style>
