<script lang="ts">
	import { ArrowUp, Check, Sparkles, Square, Undo2 } from '@lucide/svelte';
	import { href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { library, type Builder } from './builder.svelte.js';
	import Changes from './Changes.svelte';
	import { describeChange } from './labels.js';

	let { builder, autofocus = false }: { builder: Builder; autofocus?: boolean } = $props();
	const id = $props.id();
	const ideas = [
		'Every Friday at 18:00, find personal emails I have not answered and send me a summary by priority.',
		'When an email with an invoice arrives, save its PDF and tell me on Telegram.',
		'Every weekday at 07:30, send me a short briefing of today’s calendar.'
	];
	let unavailable = $derived(library.capabilities?.aiAvailable === false);
	let steps = $derived(builder.definition.checklist);

	function submit(event?: SubmitEvent) {
		event?.preventDefault();
		if (!unavailable) void builder.ask();
	}
</script>

<section class="chat" aria-labelledby={id + '-title'}>
	<h3 id={id + '-title'} class="title"><Sparkles size={17} aria-hidden="true" />Assistant</h3>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrollable region must be reachable with the keyboard) -->
	<div class="log" role="log" aria-label="Conversation with the assistant" tabindex="0" {@attach node => {
		// Runs again after every message, so the newest one stays in view.
		if (builder.chat.length || builder.asking) node.scrollTop = node.scrollHeight;
	}}>
		{#each builder.chat as turn (turn.key)}
			<div class={['turn', turn.role]}>
				<span class="sr-only">{turn.role === 'user' ? 'You' : 'Toro'}:</span>
				<p>{turn.text}</p>
				{#if turn.summary}
					<div class="change">
						<p><Check size={15} aria-hidden="true" /><span>{turn.summary}</span></p>
						{#if turn.change?.undone}
							<p class="muted">Undone.{#if turn.change.kept.length}{' '}Your later edits stay: {turn.change.kept.map(change => describeChange(change, step => steps.find(item => item.id === step), library.action).what).join(', ')}.{/if}</p>
						{:else if turn.change}
							<div><Button variant="outline" size="sm" onclick={() => builder.undo(turn)}><Undo2 data-icon="inline-start" />Undo</Button></div>
						{/if}
					</div>
				{:else if turn.dismissed}<p class="muted note">You kept your version.</p>{/if}
				{#if turn.proposal}
					{const preview = $derived(builder.preview(turn))}
					<div class="proposal">
						<strong>Review before applying</strong>
						<p>You edited the draft while Toro was replying. {preview?.changes.length ? 'These changes would be made to your current draft:' : 'Your draft already includes these changes.'}</p>
						{#if preview?.changes.length}<Changes changes={preview.changes} steps={[...turn.proposal.definition.checklist, ...steps]} />{/if}
						{#if preview?.conflicts.length}<p class="warn">Some of them replace what you just edited.</p>{/if}
						<div class="row">
							{#if preview?.changes.length}<Button size="sm" onclick={() => builder.accept(turn, 'theirs')}>Apply changes</Button>{/if}
							{#if preview?.conflicts.length && preview.conflicts.length < preview.changes.length}<Button size="sm" variant="outline" onclick={() => builder.accept(turn, 'mine')}>Apply, but keep my edits</Button>{/if}
							<Button size="sm" variant="ghost" onclick={() => builder.dismiss(turn)}>Dismiss</Button>
						</div>
					</div>
				{/if}
			</div>
		{:else}
			{#if !unavailable}
				<div class="stack intro">
					<p>Describe the outcome you want. Toro drafts the steps and asks for anything that is missing.</p>
					{#if !steps.length}
						{#each ideas as idea (idea)}<button type="button" class="idea" onclick={() => { builder.question = idea; document.getElementById(id)?.focus(); }}>{idea}</button>{/each}
					{/if}
				</div>
			{/if}
		{/each}
		{#if builder.asking}
			<div class="turn assistant row"><Spinner /><span>Working on the draft…</span><Button size="sm" variant="ghost" onclick={builder.stopAsking}><Square data-icon="inline-start" />Stop</Button></div>
		{/if}
	</div>
	{#if unavailable}
		<p class="notice">The assistant needs an AI provider. <a href={href('integrations')}>Check the integrations</a>, or build the checklist yourself.</p>
	{:else}
		{#if builder.askError}<p class="error" role="alert">{builder.askError}</p>{/if}
		<form onsubmit={submit}>
			<label class="sr-only" for={id}>Message to the assistant</label>
			<Textarea {id} rows={2} class="max-h-48 pr-12" maxlength={8000} placeholder={steps.length ? 'Describe a change…' : 'What should Toro do?'} bind:value={builder.question}
				{@attach node => { if (autofocus) node.focus({ preventScroll: true }); }}
				onkeydown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); } }} />
			<Button type="submit" size="icon-sm" class="send" aria-label="Send message" title="Send (Enter)" disabled={builder.asking || !builder.question.trim()}><ArrowUp /></Button>
		</form>
	{/if}
</section>

<style>
	.chat { display: flex; flex-direction: column; gap: .85rem; min-height: 0; height: 100%; font-size: .9rem; }
	.title { display: flex; align-items: center; gap: .45rem; }
	/* The button that opens the panel already says this. */
	@container builder (max-width: 56rem) { .title { display: none; } }
	.log { display: flex; flex-direction: column; gap: .8rem; flex: 1; min-height: 5rem; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; margin-inline: -.35rem; padding-inline: .35rem; }
	.turn { max-width: 100%; overflow-wrap: anywhere; line-height: 1.5; }
	.turn > p { white-space: pre-wrap; }
	.user { align-self: end; max-width: 88%; padding: .55rem .8rem; border-radius: .9rem .9rem .2rem .9rem; background: var(--secondary); color: var(--secondary-foreground); }
	.change { display: grid; gap: .5rem; margin-top: .6rem; padding: .65rem .75rem; border: 1px solid var(--border); border-radius: var(--radius); font-size: .85rem; }
	.change p { display: flex; gap: .4rem; }
	.change p :global(svg) { margin-top: .2rem; color: var(--edera); }
	:global(.dark) .change p :global(svg) { color: var(--salvia); }
	.note { font-size: .82rem; margin-top: .3rem; }
	.proposal { display: grid; gap: .65rem; margin-top: .6rem; padding: .8rem; border: 1px solid var(--ottone); border-radius: var(--radius); font-size: .85rem; }
	.warn { color: color-mix(in oklch, var(--ottone) 55%, var(--foreground)); }
	.intro { gap: .6rem; color: var(--muted-foreground); }
	.idea { padding: .6rem .75rem; border: 1px solid var(--border); border-radius: var(--radius); text-align: left; font-size: .85rem; line-height: 1.4; color: var(--foreground); }
	.idea:hover { background: var(--accent); }
	form { position: relative; }
	form :global(.send) { position: absolute; right: .45rem; bottom: .45rem; }
	.error, .notice { padding: .65rem .8rem; font-size: .85rem; }
	.notice a { text-decoration: underline; text-underline-offset: .2em; }
</style>
