<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, ArrowRight, Braces, ListChecks, Sparkles, Upload } from '@lucide/svelte';
	import { api, href, message } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { library, startBuilder, unsavedBuilder, workflowsPath, type Builder } from './builder.svelte.js';
	import { complete, explain, isObject, shapeProblem } from './definition.js';
	import { jsonProblem } from './json.js';
	import { fromStarter, starters, type Starter } from './starters.js';
	import type { Json, Validation } from './types.js';

	let { open }: { open: (builder: Builder, chat?: boolean) => void } = $props();
	const id = $props.id();
	const example = '{\n  "name": "Weekly email summary",\n  "checklist": [\n    "Read my personal email from the last seven days",\n    "Exclude newsletters",\n    "Find emails I have not answered",\n    "Write a summary by priority",\n    "Send it to me on Telegram"\n  ]\n}';
	let importing = $state(false);
	let text = $state('');
	let busy = $state(false);
	let error = $state('');
	/** Lines of a plain-language checklist that no action can carry out. */
	let refused = $state.raw<{ line: string; reason: string }[]>([]);
	let picker = $state<HTMLInputElement>();
	const kept = unsavedBuilder();
	onMount(() => { void library.load(); });

	const start = (starter: Starter) => open(startBuilder({ definition: fromStarter(starter, library.capabilities), sample: starter.sample }));
	const plain = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(line => typeof line === 'string');

	async function load(file?: File) {
		if (picker) picker.value = '';
		if (!file) return;
		if (file.size > 64 * 1024) { error = 'Choose a file smaller than 64 KB.'; return; }
		text = await file.text();
		error = '';
	}
	async function read() {
		if (busy) return;
		error = '';
		refused = [];
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			error = jsonProblem(text);
			return;
		}
		if (plain(value)) value = { checklist: value };
		const lines = isObject(value) && plain(value.checklist) ? value.checklist : undefined;
		const problem = lines ? undefined : shapeProblem(value);
		if (problem) { error = problem; return; }
		busy = true;
		try {
			const result = await api<Validation>(workflowsPath + '/validate', 'POST', { definition: value });
			// A definition with missing details still opens, so the editor can point at them.
			if (result.definition || !lines) {
				const builder = startBuilder({ definition: complete((result.definition ?? value) as Json) });
				void builder.save();
				open(builder);
				return;
			}
			refused = result.issues.flatMap(issue => issue.stepIndex === undefined ? [] : [{ line: lines[issue.stepIndex], reason: issue.message }]);
			if (!refused.length) error = result.issues.map(issue => explain(issue).text).join(' ') || 'This checklist could not be imported.';
		} catch (problem) {
			error = message(problem);
		} finally {
			busy = false;
		}
	}
	/** The assistant can ask what an unsupported line means. */
	function ask() {
		const value: unknown = JSON.parse(text);
		const lines = plain(value) ? value : (value as { checklist: string[] }).checklist;
		const builder = startBuilder();
		builder.question = 'Build this automation:\n' + lines.map((line, i) => `${i + 1}. ${line}`).join('\n');
		open(builder, true);
	}
</script>

<div class="stack">
	<div><Button variant="ghost" href={href('automations')}><ArrowLeft data-icon="inline-start" />All automations</Button></div>
	{#if kept}
		<div class="notice between"><span>You have a draft that was not saved yet{kept.definition.name ? `: ${kept.definition.name}` : ''}.</span><Button size="sm" onclick={() => open(kept)}>Continue</Button></div>
	{/if}
	<section class="panel stack" aria-labelledby={id + '-title'}>
		<div>
			<h2 id={id + '-title'}>New automation</h2>
			<p class="muted">Nothing runs until you have simulated the plan and approved it.</p>
		</div>
		<div class="ways">
			<button type="button" onclick={() => open(startBuilder(), true)}>
				<Sparkles size={20} aria-hidden="true" /><strong>Create with AI</strong>
				<span>Describe the outcome. Toro drafts the steps and asks for missing details.</span>
			</button>
			<button type="button" onclick={() => open(startBuilder())}>
				<ListChecks size={20} aria-hidden="true" /><strong>Create manually</strong>
				<span>Choose the trigger and add each step yourself.</span>
			</button>
			<button type="button" aria-expanded={importing} aria-controls={id + '-import'} onclick={() => importing = !importing}>
				<Braces size={20} aria-hidden="true" /><strong>Import JSON</strong>
				<span>Paste a complete definition or a checklist in plain language.</span>
			</button>
		</div>
		<div id={id + '-import'} hidden={!importing}>
			{#if importing}
				<form class="stack" onsubmit={event => { event.preventDefault(); void read(); }}>
					<label class="text-sm font-medium" for={id}>Definition or checklist</label>
					<Textarea {id} class="max-h-[50dvh] min-h-52 font-mono text-xs md:text-xs" spellcheck={false} placeholder={example} aria-invalid={!!error || undefined} aria-describedby={id + '-result'}
						bind:value={text} {@attach node => { node.focus(); }} />
					<div id={id + '-result'} aria-live="polite">
						{#if error}<p class="error">{error}</p>{/if}
						{#if refused.length}
							<div class="error stack">
								<strong>Toro cannot carry out {refused.length === 1 ? 'this instruction' : 'these instructions'}</strong>
								<ul>{#each refused as { line, reason }, i (i)}<li>“{line}” <span>{reason}</span></li>{/each}</ul>
								{#if library.capabilities?.aiAvailable}<div><Button type="button" size="sm" variant="outline" onclick={ask}><Sparkles data-icon="inline-start" />Ask the assistant instead</Button></div>{/if}
							</div>
						{/if}
					</div>
					<div class="row">
						<Button type="submit" disabled={busy || !text.trim()}>{#if busy}<Spinner data-icon="inline-start" />{/if}Import</Button>
						<Button variant="outline" onclick={() => picker?.click()}><Upload data-icon="inline-start" />Choose a file</Button>
						<input bind:this={picker} type="file" accept=".json,application/json" hidden aria-label="JSON file" onchange={event => load(event.currentTarget.files?.[0])} />
					</div>
				</form>
			{/if}
		</div>
	</section>
	<section class="panel stack" aria-labelledby={id + '-examples'}>
		<div>
			<h3 id={id + '-examples'}>Start from an example</h3>
			<p class="muted text-sm">Each example opens as a draft with sample data for the first simulation.</p>
		</div>
		<div class="examples">
			{#each starters as starter (starter.id)}
				<button type="button" onclick={() => start(starter)}>
					<strong>{starter.title}<ArrowRight size={15} aria-hidden="true" /></strong><span>{starter.summary}</span>
				</button>
			{/each}
		</div>
	</section>
	<p class="muted text-sm">To check that Toro can run jobs, <a href={href('automations', 'new')}>create a heartbeat</a>.</p>
</div>

<style>
	.ways, .examples { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: .75rem; }
	.examples { grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); }
	.ways button, .examples button { display: grid; align-content: start; gap: .3rem; padding: 1rem; border: 1px solid var(--border); border-radius: calc(var(--radius) + 2px); text-align: left; transition: border-color .15s, background .15s; }
	.ways button:hover, .examples button:hover, button[aria-expanded=true] { background: var(--accent); border-color: var(--ring); }
	.ways :global(svg) { color: var(--edera); margin-bottom: .35rem; }
	:global(.dark) .ways :global(svg) { color: var(--salvia); }
	strong { font-weight: 600; }
	.examples strong { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
	button span { color: var(--muted-foreground); font-size: .85rem; line-height: 1.45; }
	h2 + p { margin-top: .3rem; }
	form { padding-top: .35rem; gap: .7rem; }
	ul { display: grid; gap: .5rem; list-style: disc; padding-left: 1.1rem; }
	li span { display: block; color: var(--muted-foreground); }
	a { text-decoration: underline; text-underline-offset: .2em; }
</style>
