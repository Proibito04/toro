<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { flip } from 'svelte/animate';
	import { prefersReducedMotion } from 'svelte/motion';
	import { ArrowDown, ArrowUp, ChevronDown, Copy, CornerDownRight, GitBranch, GripVertical, Plus, ShieldCheck, Trash2, X } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import ActionPicker from './ActionPicker.svelte';
	import { library, type Builder } from './builder.svelte.js';
	import { dependents, describeCondition, duplicateStep, insertStep, maxSteps, moveStep, newStep, related, removeStep, stepKey, stepNumber, stepTitle } from './definition.js';
	import Issues from './Issues.svelte';
	import { describeStep } from './labels.js';
	import StepEditor from './StepEditor.svelte';
	import type { Action } from './types.js';

	let { builder }: { builder: Builder } = $props();
	const uid = $props.id();
	let steps = $derived(builder.definition.checklist);
	let stepKeys = $derived(steps.map((_, i) => stepKey(steps, i)));
	let list: HTMLOListElement;
	let picking = $state(false);
	let insertAt = $state(0);
	let announcement = $state('');
	/** The step being dragged, the place it would take and its distance from there in pixels. */
	let drag = $state.raw<{ from: number; to: number; offset: number }>();
	let dragging: AbortController | undefined;
	let order = $derived.by(() => {
		const indexes = steps.map((_, i) => i);
		if (drag) indexes.splice(drag.to, 0, ...indexes.splice(drag.from, 1));
		return indexes;
	});
	/** Steps whose result a broken step expects. Both sides of a broken reference are marked. */
	let partners = $derived(new Map(builder.issues.flatMap(issue => {
		const partner = related(issue, steps);
		return partner === undefined || partner === issue.place.step || issue.place.step === undefined ? [] : [[partner, issue.place.step] as const];
	})));
	const nameOf = (index: number) => stepTitle(steps[index], library.action(steps[index].action));
	const card = (key: string) => [...list.children].find(item => (item as HTMLElement).dataset.step === key);

	async function focus(key: string, control: string) {
		await tick();
		const found = card(key);
		(found?.querySelector<HTMLElement>(`[data-control=${control}]:not(:disabled)`) ?? found?.querySelector<HTMLElement>('[data-control]:not(:disabled)'))?.focus();
	}
	function reorder(from: number, to: number, control?: string) {
		if (to < 0 || to >= steps.length || from === to) return;
		const key = stepKeys[from];
		announcement = `${nameOf(from)} is now step ${to + 1} of ${steps.length}.`;
		builder.change(definition => moveStep(definition, from, to));
		if (control) void focus(key, control);
	}
	function toggle(index: number) {
		builder.openStep = builder.openStep === stepKeys[index] ? undefined : stepKeys[index];
	}
	function duplicate(index: number) {
		announcement = `${nameOf(index)} was duplicated.`;
		builder.change(definition => duplicateStep(definition, index));
		builder.openStep = stepKey(builder.definition.checklist, index + 1);
		void focus(builder.openStep, 'open');
	}
	async function remove(index: number) {
		const users = dependents(steps, index).map(user => stepNumber(user));
		builder.remove(`Removed “${nameOf(index)}”.` + (users.length ? ` Its result is still used by step ${users.join(', ')}.` : ''), definition => removeStep(definition, index));
		await tick();
		document.getElementById(uid + '-undo')?.focus();
	}
	function add(action: Action) {
		builder.change(definition => insertStep(definition, newStep(action, definition.checklist), insertAt));
		builder.openStep = stepKey(builder.definition.checklist, insertAt);
		announcement = `Added step ${insertAt + 1}, ${action.label}.`;
		void focus(builder.openStep, 'open').then(() => card(builder.openStep ?? '')?.scrollIntoView({ block: 'nearest' }));
	}
	function choose(at: number) {
		insertAt = at;
		picking = true;
	}

	/** Moves with the pointer. The draft changes only when the step is dropped. */
	function grab(event: PointerEvent, from: number) {
		if (event.button || steps.length < 2) return;
		event.preventDefault();
		(event.currentTarget as HTMLElement).focus();
		const cards = [...list.children] as HTMLElement[];
		const gap = cards[1].offsetTop - cards[0].offsetTop - cards[0].offsetHeight;
		// Places are measured without the dragged step, so they do not shift under the pointer.
		const others = cards.toSpliced(from, 1).map(item => item.offsetHeight + gap);
		const hold = event.clientY - cards[from].getBoundingClientRect().top;
		const start = event.clientY;
		let pointer = start;
		let frame = 0;
		dragging?.abort();
		dragging = new AbortController();
		const { signal } = dragging;
		signal.addEventListener('abort', () => { cancelAnimationFrame(frame); drag = undefined; });

		function place() {
			const top = pointer - list.getBoundingClientRect().top - hold;
			let to = 0;
			let slot = 0;
			while (to < others.length && slot + others[to] / 2 < top) slot += others[to++];
			drag = { from, to, offset: top - slot };
		}
		function follow() {
			const edge = pointer < 80 ? -9 : pointer > innerHeight - 140 ? 9 : 0;
			if (edge) { scrollBy(0, edge); place(); }
			frame = requestAnimationFrame(follow);
		}
		addEventListener('pointermove', move => {
			pointer = move.clientY;
			if (!drag && Math.abs(pointer - start) < 5) return;
			if (!drag) follow();
			place();
		}, { signal });
		addEventListener('pointerup', () => {
			const done = drag;
			dragging?.abort();
			if (done) reorder(done.from, done.to, 'handle');
		}, { signal });
		addEventListener('pointercancel', () => dragging?.abort(), { signal });
		addEventListener('keydown', key => { if (key.key === 'Escape') { key.preventDefault(); dragging?.abort(); } }, { signal });
	}
	onDestroy(() => dragging?.abort());
</script>

<section class="stack" aria-labelledby={uid + '-title'}>
	<div class="between">
		<h3 id={uid + '-title'}>Checklist</h3>
		{#if steps.length}<span class="muted text-sm">{steps.length} {steps.length === 1 ? 'step' : 'steps'}</span>{/if}
	</div>
	<Issues issues={builder.issues.filter(issue => issue.place.area === 'general')} />
	<p class="sr-only" aria-live="polite">{announcement}</p>
	{#if !steps.length}
		<div class="none">
			<p>Add the first step, or describe the outcome to the assistant.</p>
		</div>
	{/if}
	<ol bind:this={list} class={{ dragging: !!drag }}>
		{#each order as index, position (stepKeys[index])}
			{const step = $derived(steps[index])}
			{const action = $derived(library.action(step.action))}
			{const issues = $derived(builder.issues.filter(issue => issue.place.step === index))}
			{const partner = $derived(partners.get(index))}
			{const open = $derived(builder.openStep === stepKeys[index])}
			{const name = $derived(nameOf(index))}
			{const details = $derived(describeStep(step, action))}
			{const moving = $derived(drag?.from === index)}
			<li data-step={stepKeys[index]} animate:flip={{ duration: moving || prefersReducedMotion.current ? 0 : 160 }}
				class={{ open, moving, broken: issues.some(issue => issue.severity === 'error' && issue.code !== 'missing_required_field'), partner: partner !== undefined }}
				style:translate={moving && drag ? `0 ${drag.offset}px` : undefined}>
				<div class="head">
					<button type="button" class="handle" data-control="handle" title="Drag to reorder" aria-label={`Reorder step ${position + 1}, ${name}. Use the arrow keys.`}
						onpointerdown={event => grab(event, index)} onkeydown={event => {
							if (drag || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
							event.preventDefault();
							reorder(index, index + (event.key === 'ArrowUp' ? -1 : 1), 'handle');
						}}><GripVertical size={16} /></button>
					<span class="number">{stepNumber(position)}</span>
					<div class="copy">
						<div class="name"><strong>{name}</strong>{#if action?.aiAssisted}<Badge variant="secondary" title="Uses AI">AI</Badge>{/if}</div>
						{#if details.length}<span class="muted">{details.join(' · ')}</span>{/if}
						{#if step.when !== undefined}<span class="muted mark"><GitBranch size={13} aria-hidden="true" />Only if {describeCondition(step.when)}</span>{/if}
						{#if step.requireApproval}<span class="muted mark"><ShieldCheck size={13} aria-hidden="true" />Asks for your approval</span>{/if}
						{#if !open}<Issues issues={issues.slice(0, 2)} {steps} />{/if}
						{#if partner !== undefined}
							<span class="needs"><CornerDownRight size={14} aria-hidden="true" />Step {stepNumber(partner)} “{nameOf(partner)}” needs this result, so this step must run first.</span>
						{/if}
					</div>
					<div class="tools">
						<Button variant="ghost" size="icon-sm" data-control="up" aria-label={'Move up ' + name} title="Move up" disabled={index === 0} onclick={() => reorder(index, index - 1, 'up')}><ArrowUp /></Button>
						<Button variant="ghost" size="icon-sm" data-control="down" aria-label={'Move down ' + name} title="Move down" disabled={index === steps.length - 1} onclick={() => reorder(index, index + 1, 'down')}><ArrowDown /></Button>
						<Button variant="ghost" size="icon-sm" aria-label={'Duplicate ' + name} title="Duplicate" disabled={steps.length >= maxSteps} onclick={() => duplicate(index)}><Copy /></Button>
						<Button variant="ghost" size="icon-sm" aria-label={'Delete ' + name} title="Delete" onclick={() => remove(index)}><Trash2 /></Button>
					</div>
					<Button variant="outline" size="sm" data-control="open" aria-expanded={open} aria-controls={uid + stepKeys[index]} aria-label={(open ? 'Close ' : 'Edit ') + name} onclick={() => toggle(index)}>
						{open ? 'Close' : 'Edit'}<ChevronDown class={open ? 'rotate-180' : ''} data-icon="inline-end" />
					</Button>
				</div>
				<div id={uid + stepKeys[index]}>
					{#if open}
						<StepEditor {builder} {index} {issues} />
						<div class="foot">
							<Button variant="ghost" size="sm" disabled={steps.length >= maxSteps} onclick={() => choose(index + 1)}><Plus data-icon="inline-start" />Add step below</Button>
						</div>
					{/if}
				</div>
			</li>
		{/each}
	</ol>
	{#if builder.removed}
		<div class="notice between" role="status">
			<span>{builder.removed.text}</span>
			<div class="row">
				<Button id={uid + '-undo'} variant="outline" size="sm" onclick={builder.restore}>Undo</Button>
				<Button variant="ghost" size="icon-sm" aria-label="Dismiss" onclick={() => builder.removed = undefined}><X /></Button>
			</div>
		</div>
	{/if}
	<Button variant="outline" class="w-full border-dashed" disabled={steps.length >= maxSteps} onclick={() => choose(steps.length)}><Plus data-icon="inline-start" />Add step</Button>
	{#if steps.length >= maxSteps}<p class="muted text-sm">A checklist can have up to {maxSteps} steps.</p>{/if}
</section>
<ActionPicker bind:open={picking} title="Add step" choose={add} />

<style>
	section { gap: .75rem; }
	ol { position: relative; display: grid; gap: .5rem; }
	ol:empty { display: none; }
	li { min-width: 0; background: var(--card); border: 1px solid var(--border); border-radius: calc(var(--radius) + 2px); transition: border-color .15s, box-shadow .15s; }
	li.open { border-color: color-mix(in oklch, var(--ring) 55%, var(--border)); }
	li.partner { border-color: var(--ottone); }
	li.broken { border-color: var(--destructive); }
	li.moving { position: relative; z-index: 2; border-color: var(--ring); box-shadow: 0 10px 28px rgb(0 0 0 / .16); }
	.dragging { user-select: none; cursor: grabbing; }
	.head { display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto auto; align-items: center; gap: .5rem; padding: .6rem .7rem .6rem .3rem; }
	.handle { display: grid; place-items: center; width: 1.9rem; height: 2.3rem; border-radius: var(--radius); color: var(--muted-foreground); cursor: grab; touch-action: none; }
	.handle:hover { background: var(--muted); }
	.handle:focus-visible { outline-offset: 0; }
	.dragging .handle { cursor: grabbing; }
	.number { font: 500 .8rem 'DM Mono', monospace; color: var(--muted-foreground); }
	.copy { display: grid; gap: .18rem; min-width: 0; overflow-wrap: anywhere; font-size: .82rem; }
	.name { display: flex; flex-wrap: wrap; align-items: center; gap: .1rem .5rem; }
	.name strong { font-size: .92rem; font-weight: 600; line-height: 1.35; }
	.mark, .needs { display: flex; gap: .35rem; }
	.mark :global(svg), .needs :global(svg) { margin-top: .15rem; }
	.needs { color: color-mix(in oklch, var(--ottone) 55%, var(--foreground)); }
	.tools { display: flex; color: var(--muted-foreground); }
	.foot { padding: 0 1rem .8rem; }
	.none { padding: 1.4rem 1rem; text-align: center; color: var(--muted-foreground); font-size: .9rem; }
	@container builder-main (max-width: 34rem) {
		.head { grid-template-columns: auto auto minmax(0, 1fr) auto; padding-right: .55rem; }
		.tools { display: none; }
		.open .tools { display: flex; grid-row: 2; grid-column: 1 / -1; justify-content: end; }
		.tools :global(button) { width: 2.4rem; height: 2.4rem; }
	}
</style>
