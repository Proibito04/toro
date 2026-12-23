<script lang="ts">
	import { onMount } from 'svelte';
	import { Plus, RefreshCw, Square } from '@lucide/svelte';
	import { api, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Choice from '../personal/Choice.svelte';
	import Paged from '../personal/Paged.svelte';
	import Modal from '../personal/Modal.svelte';
	import Status from '../personal/Status.svelte';
	import { dateLabel, params, RequestState, uri } from '../personal/shared.svelte';
	import { projectChoices, sandboxes, value, type Project } from './shared.js';

	type Session = { id: string; title: string; projectSlug?: string; cwd: string; worktreePath?: string; sandboxMode: string;
		status: string; updatedAt: string; backend: string; lastPrompt: string; lastResponse: string };
	type Turn = { id: string; prompt: string; responseText: string; status?: string; gitDiffStat?: string; durationMs?: number;
		startedAt?: string; exitCode?: number | null };
	type Details = {session: Session; project?: Project; runs: Turn[]; turns: Turn[]; turnId?: string};
	let {focusId}: {focusId?:string} = $props();
	const base = '/api/codex/sessions';
	const request = new RequestState();
	const worker = new RequestState();
	let sessions = $state<Session[]>([]);
	let projects = $state<Project[]>([]);
	let project = $state('');
	let target = $state('');
	let selected = $derived(projects.find(p => p.slug === target));
	let search = $state('');
	let details = $state<Details>();
	let filtered = $derived(sessions.filter(s => [s.title, s.lastPrompt, s.cwd].some(t => t?.toLowerCase().includes(search.toLowerCase()))));
	let mode = $state<'new' | 'stop'>();
	let followup = $state('');
	let prompt = $state('');
	let model = $state('');
	let finished = $state('');
	let alive = true;

	async function load() {
		sessions = await api<Session[]>(base + '?' + params({projectSlug: project, limit: '100'}));
	}
	async function read(id: string) {
		const next = await api<Details>(base + '/' + uri(id));
		if (details?.session.id !== id) followup = '';
		details = next;
	}
	function refresh() {
		void request.run(() => details ? read(details.session.id) : load());
	}

	onMount(() => {
		void request.run(async () => {
			projects = await api<Project[]>('/api/projects');
			project = focusId?.startsWith('project:') ? focusId.slice(8) : '';
			if (focusId && !project && focusId !== 'new') await read(focusId);
			else {
				await load();
				if (focusId === 'new') mode = 'new';
			}
		});
		return () => { alive = false; };
	});

	function send(e: SubmitEvent & {currentTarget:HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		const sessionId = details?.session.id;
		const text = value(data,'prompt');
		if (!text || worker.busy) return;
		const payload = sessionId ? {} : {
			title: value(data,'title') || undefined, projectSlug: target || undefined, cwd: value(data,'cwd') || undefined,
			sandboxMode: value(data, 'sandboxMode'), useWorktree: data.has('worktree')
		};
		mode = undefined;
		finished = '';
		void worker.run(async () => {
			const result = await api<{session:Session; exitCode:number}>(sessionId ? base + '/' + uri(sessionId) + '/message' : base,
				'POST', { ...payload, prompt:text, model: value(data,'model') || undefined });
			if (!alive) return;
			finished = result.session.id;
			if (!sessionId) prompt = '';
			else if (details?.session.id === sessionId) followup = '';
			worker.notice = result.exitCode === 0 ? 'Codex finished.' : 'Codex exited with code ' + result.exitCode + '.';
			refresh();
		});
	}
	function cancel(id:string) {
		void request.run(async () => {
			const result = await api<{cancelled:boolean}>(base + '/' + uri(id) + '/cancel', 'POST', {});
			mode = undefined;
			await read(id);
			request.notice = result.cancelled ? 'Stop requested.' : 'This session is no longer running.';
		});
	}
</script>

{#snippet fields()}
	<Field.Field>
		<Field.Label for="model">Model (optional)</Field.Label>
		<Input name="model" id="model" placeholder="Server default" bind:value={model} />
	</Field.Field>
{/snippet}

{#snippet history(turns: Turn[])}
	<Paged items={turns} size={5} empty="No recorded turns.">
		{#snippet row(turn)}
			<div class="record stack">
				<div class="p-meta muted">
					{#if turn.status}<Badge variant="outline">{turn.status}</Badge>{/if}
					{dateLabel(turn.startedAt)}
					{#if turn.durationMs != null}{(turn.durationMs / 1000).toFixed(1)} s{/if}
					{#if turn.exitCode != null}Exit {turn.exitCode}{/if}
				</div>
				<p class="p-copy p-message">{turn.prompt}</p>
				{#if turn.responseText}<p class="p-copy">{turn.responseText}</p>{/if}
				{#if turn.gitDiffStat}<details><summary>Changed files</summary><pre>{turn.gitDiffStat}</pre></details>{/if}
			</div>
		{/snippet}
	</Paged>
{/snippet}

<div class="stack">
	{#if !mode}<Status {request} />{/if}
	<Status request={worker} progress="Codex is working. Refresh to see the running session." />
	{#if finished && details?.session.id !== finished}
		<Button class="self-start" variant="outline" onclick={() => request.run(() => read(finished))}>View result</Button>
	{/if}
	<div class="between">
		{#if details}
			<Button variant="outline" disabled={request.busy} onclick={() => {details = undefined; refresh();}}>All sessions</Button>
		{:else}
			<div class="p-controls p-main">
				<Input type="search" aria-label="Search sessions" placeholder="Search sessions" bind:value={search} />
				<Choice label="Project" items={projectChoices(projects)} bind:value={project} empty="All projects"
					disabled={request.busy} change={v => {project = v; refresh();}} />
			</div>
		{/if}
		<div class="row">
			<Button variant="outline" disabled={request.busy} onclick={refresh}><RefreshCw data-icon="inline-start" /> Refresh</Button>
			{#if !details}
				<Button disabled={worker.busy || request.busy} onclick={() => {target = project; mode = 'new';}}>
					<Plus data-icon="inline-start" /> New session
				</Button>
			{:else if details.turnId}
				<Button variant="destructive" disabled={request.busy} onclick={() => mode = 'stop'}><Square data-icon="inline-start" /> Stop</Button>
			{/if}
		</div>
	</div>
	{#if details}
		{const session = $derived(details.session)}
		<div class="panel stack">
			<div class="between">
				<h2>{session.title || 'Untitled session'}</h2><Badge variant="secondary">{session.status}</Badge>
			</div>
			<div>
				<p class="muted text-sm">{session.worktreePath || session.cwd}</p>
				<div class="p-meta muted">
					{session.backend} · {session.sandboxMode} · {dateLabel(session.updatedAt)}
					{#if details.project}<Button variant="link" href={href('projects', details.project.slug)}>{details.project.name}</Button>{/if}
				</div>
			</div>
			{#if details.turns.length}
				{@render history(details.turns)}
				{#if details.runs.length}<details><summary>Local run log</summary>{@render history(details.runs)}</details>{/if}
			{:else if details.runs.length}
				{@render history(details.runs)}
			{:else}
				<p class="p-message p-copy">{session.lastPrompt}</p>
				<p class="p-copy">{session.lastResponse}</p>
			{/if}
			<form class="stack" onsubmit={send}>
				<Field.Group class="gap-3">
					<Field.Field><Field.Label for="followup">Continue session</Field.Label>
						<Textarea id="followup" name="prompt" bind:value={followup} disabled={worker.busy} required />
					</Field.Field>
					{@render fields()}
				</Field.Group>
				<Button type="submit" class="self-start" disabled={request.busy || worker.busy || session.status === 'running' || !followup.trim()}>Send follow-up</Button>
			</form>
		</div>
	{:else if sessions.length || (!request.busy && !request.error)}
		<div class="panel">
			{#key search + project}
				<Paged items={filtered} limit={100} empty="No matching sessions.">
					{#snippet row(session)}
						<button class="record between w-full text-left" disabled={request.busy} onclick={() => request.run(() => read(session.id))}>
							<span class="p-main">
								<strong class="p-cut">{session.title || session.lastPrompt || 'Untitled session'}</strong>
								<span class="p-meta muted">{session.projectSlug || session.cwd} · {dateLabel(session.updatedAt)}</span>
							</span>
							<Badge variant="secondary">{session.status}</Badge>
						</button>
					{/snippet}
				</Paged>
			{/key}
		</div>
	{/if}
</div>

{#if mode === 'new'}
	<Modal title="Start a Codex session" close={() => mode = undefined}>
		<form class="stack" onsubmit={send}>
			<Field.Group class="gap-4">
				<Field.Field><Field.Label for="target">Project</Field.Label>
					<Choice label="Project" id="target" items={projectChoices(projects)} bind:value={target} empty="Host" />
				</Field.Field>
				{#if !selected}
					<Field.Field><Field.Label for="cwd">Working directory (optional)</Field.Label>
						<Input id="cwd" name="cwd" placeholder="Server default" />
					</Field.Field>
				{/if}
				<Field.Field><Field.Label for="title">Title (optional)</Field.Label><Input id="title" name="title" /></Field.Field>
				<Field.Field><Field.Label for="prompt">Prompt</Field.Label><Textarea id="prompt" name="prompt" bind:value={prompt} required /></Field.Field>
				{@render fields()}
				{#key target}
					<Field.Field><Field.Label for="sandbox">Sandbox</Field.Label>
						<Choice id="sandbox" label="Sandbox" name="sandboxMode" items={sandboxes} value={selected?.defaultSandbox || 'read-only'} />
					</Field.Field>
					<label class="p-check"><input type="checkbox" name="worktree" checked={selected?.defaultWorktree} /> Use a Git worktree</label>
				{/key}
			</Field.Group>
			<Button type="submit" disabled={!prompt.trim() || worker.busy}>Start session</Button>
		</form>
	</Modal>
{:else if mode === 'stop' && details}
	<Modal title="Stop this Codex session?" close={() => mode = undefined} busy={request.busy}>
		<p>The active turn will be interrupted. Files already edited will be kept.</p>
		<Status {request} progress="Stopping…" />
		<Button variant="destructive" disabled={request.busy} onclick={() => details && cancel(details.session.id)}>Stop session</Button>
	</Modal>
{/if}
