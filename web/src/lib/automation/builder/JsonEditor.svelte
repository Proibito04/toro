<script lang="ts">
	import { Braces, Copy, Download, RotateCcw, Upload } from '@lucide/svelte';
	import { message } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import type { Builder } from './builder.svelte.js';
	import Issues from './Issues.svelte';

	let { builder }: { builder: Builder } = $props();
	const id = $props.id();
	let status = $state('');
	let picker = $state<HTMLInputElement>();
	let open = $state(false);
	let issues = $derived(builder.issues.filter(issue => issue.place.area === 'general' || !!issue.path));

	async function copy() {
		try {
			await navigator.clipboard.writeText(JSON.stringify(builder.definition, null, 2));
			status = 'Copied.';
		} catch {
			status = 'Select the text and copy it yourself. This browser blocked the clipboard.';
		}
	}
	function download() {
		const link = document.createElement('a');
		link.href = URL.createObjectURL(new Blob([JSON.stringify(builder.definition, null, 2)], { type: 'application/json' }));
		link.download = (builder.definition.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'automation') + '.json';
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 1000);
		status = 'Exported.';
	}
	async function load(file?: File) {
		if (picker) picker.value = '';
		if (!file) return;
		try {
			if (file.size > 64 * 1024) throw new Error('Choose a file smaller than 64 KB.');
			builder.editJson(await file.text());
			status = builder.jsonError ? '' : 'File loaded into this draft.';
		} catch (error) {
			status = message(error);
		}
	}
</script>

<details class="section" bind:open>
	<summary>Advanced JSON{#if builder.jsonError}<span class="flag">Needs attention</span>{/if}</summary>
	{#if open}
		<div class="stack">
			<div class="row">
				<Button variant="outline" size="sm" disabled={!!builder.jsonError} onclick={() => { builder.resetJson(); status = 'Formatted.'; }}><Braces data-icon="inline-start" />Format</Button>
				<Button variant="outline" size="sm" onclick={copy}><Copy data-icon="inline-start" />Copy</Button>
				<Button variant="outline" size="sm" onclick={download}><Download data-icon="inline-start" />Export</Button>
				<Button variant="outline" size="sm" onclick={() => picker?.click()}><Upload data-icon="inline-start" />Load file</Button>
				<input bind:this={picker} type="file" accept=".json,application/json" hidden aria-label="JSON file" onchange={event => load(event.currentTarget.files?.[0])} />
			</div>
			<label class="sr-only" for={id}>Automation JSON</label>
			<Textarea {id} class="max-h-[60dvh] min-h-72 font-mono text-xs [tab-size:2] md:text-xs" spellcheck={false} autocomplete="off" wrap="off"
				aria-invalid={!!builder.jsonError || undefined} aria-describedby={id + '-status'} bind:value={() => builder.jsonText, text => { status = ''; builder.editJson(text); }} />
			<div id={id + '-status'} aria-live="polite" class="text-sm">
				{#if builder.jsonError}
					<p class="bad">{builder.jsonError}</p>
					<p class="muted">The checklist keeps the last valid version.</p>
					<Button variant="ghost" size="sm" onclick={builder.resetJson}><RotateCcw data-icon="inline-start" />Return to the last valid version</Button>
				{:else}<p class="muted">{status || 'Valid JSON is applied as you type.'}</p>{/if}
			</div>
			{#if !builder.jsonError}<Issues {issues} steps={builder.definition.checklist} />{/if}
		</div>
	{/if}
</details>

<style>
	.flag { margin-left: .6rem; font-size: .78rem; font-weight: 500; color: var(--destructive); }
	.bad { color: var(--destructive); }
</style>
