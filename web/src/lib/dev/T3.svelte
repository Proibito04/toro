<script lang="ts">
	import { onMount } from 'svelte';
	import { ChevronLeft, ChevronRight, FolderGit2, Plus, RefreshCw, Search, Square } from '@lucide/svelte';
	import { api, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Choice from '../personal/Choice.svelte';
	import Paged from '../personal/Paged.svelte';
	import Modal from '../personal/Modal.svelte';
	import Status from '../personal/Status.svelte';
	import { dateLabel, params, RequestState, uri } from '../personal/shared.svelte';
	import { value } from './shared.js';

	type Connection = {signedIn: boolean; version?: string; projectCount?: number; expiresAt?: string};
	type Project = {name:string; slug:string | null; t3ProjectId:string | null; folder:string};
	type Summary = { threadId:string; title:string; projectName?:string; status:string; model:string;
		provider:string; runtimeMode:string; waitingForInput:boolean; updatedAt:string };
	type Thread = Summary & { branch?:string; worktreePath?:string; archived:boolean; earlierPosition:number | null;
		messages: {position:number; text:string; from:string; at:string; truncated:boolean}[] };
	type Page = { threads: Summary[]; total: number; nextCursor:number | null };
	type Question = {id:string; question?:string; prompt?:string; header?:string; options?:(string | {label:string; description?: string})[]};
	type Pending = {requestId:string; questions:Question[]};
	let {focusId}: {focusId?:string} = $props();

	const request = new RequestState();
	const models = new RequestState();
	const base = '/api/t3';
	const statuses = ['idle','preparing','queued','starting','running','waiting','completed','interrupted','failed','cancelled','rolled_back'];
	let connection = $state<Connection>();
	let projects = $state<Project[]>([]);
	let choices = $derived(projects.flatMap(p => p.slug ? [{label:p.name, value:p.slug}] : []));
	let search = $state('');
	let status = $state('');
	let project = $state('');
	let target = $state('');
	let cursors = $state([0]);
	let page = $state<Page>();
	let thread = $state<Thread>();
	let pending = $state<Pending[]>([]);
	let mode = $state<'new' | 'stop' | 'projects'>();
	let message = $state('');
	let worktree = $state(false);
	let direct = $state(false);
	let provider = $state('');
	let model = $state('');
	let modelSearch = $state('');
	let capabilities = $state('');
	let clientRequestId = '';
	let proposal = $state('');
	let running = $derived(thread && ['preparing','queued','starting','running','waiting'].includes(thread.status));

	async function load(next: number[] = [0]) {
		const filters = params({projectSlug:project, status, title:search.trim(), limit:'12', cursor:String(next.at(-1))});
		page = await api<Page>(base + '/threads?' + filters);
		cursors = next;
	}
	async function read(id:string, before?:number) {
		const path = base + '/threads/' + uri(id);
		const result = await api<Thread>(path + '?' + params({limit:'30', before:before?.toString()}));
		if (before !== undefined && thread?.threadId === id) {
			thread.messages = [...result.messages, ...thread.messages];
			thread.earlierPosition = result.earlierPosition;
			return;
		}
		if (thread?.threadId !== id) message = '';
		thread = result;
		pending = [];
		pending = await api<Pending[]>(path + '/questions');
	}
	async function connect() {
		connection = await api<Connection>(base + '/status');
		if (!connection.signedIn) return;
		projects = await api<Project[]>(base + '/projects');
		if (focusId && !focusId.startsWith('project:') && focusId !== 'new') await read(focusId);
		else {
			project = focusId?.startsWith('project:') ? focusId.slice(8) : '';
			await load();
			if (focusId === 'new') openNew();
		}
	}
	onMount(() => { void request.run(connect); });

	function refresh() {
		void request.run(() => thread ? read(thread.threadId) : page ? load(cursors) : connect());
	}
	function openNew() {
		mode = 'new';
		target = project;
		request.error = request.notice = '';
		capabilities = modelSearch = provider = model = '';
		worktree = direct = false;
		clientRequestId = crypto.randomUUID();
	}
	function findModels() {
		void models.run(async () => {
			const result = await api<unknown>(base + '/models?' + params({search:modelSearch.trim()}));
			capabilities = JSON.stringify(result, null, 2);
		});
	}
	function link(slug:string) {
		void request.run(async () => {
			await api(base + '/projects/' + uri(slug) + '/link', 'POST', {});
			projects = await api<Project[]>(base + '/projects');
			request.notice = 'Project linked.';
		});
	}
	function start(e:SubmitEvent & {currentTarget:HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		void request.run(async () => {
			const body = {
				clientRequestId, title:value(data,'title'), message:value(data,'message'), projectSlug:target || undefined,
				providerInstanceId:provider.trim() || undefined, model:model.trim() || undefined,
				worktree:target && worktree ? {baseRef:value(data,'baseRef'), branch:value(data,'branch') || undefined,
					startFromOrigin:data.has('origin')} : undefined
			};
			if (direct) {
				const result = await api<{threadId:string}>(base + '/threads', 'POST', body);
				mode = undefined;
				await read(result.threadId);
			} else {
				const result = await api<{actionId:string}>(base + '/proposals', 'POST', body);
				mode = undefined;
				proposal = result.actionId;
				request.notice = 'Thread submitted for approval.';
			}
		});
	}
	function update(id:string, path:string, body:unknown) {
		void request.run(async () => {
			await api(base + '/threads/' + uri(id) + '/' + path, 'POST', body);
			if (path === 'messages') message = '';
			mode = undefined;
			await read(id);
		});
	}
	function answer(e:SubmitEvent & {currentTarget:HTMLFormElement}, id:string, item:Pending) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		const answers = Object.fromEntries(item.questions.map((q,i) => [q.id, value(data, 'answer' + i)]));
		update(id, 'questions/' + uri(item.requestId) + '/answer', {answers});
	}
</script>

<div class="stack">
	<div class="between">
		<div class="p-meta muted">
			{#if connection?.signedIn}
				<Badge variant="secondary">Connected</Badge> T3 Code {connection.version} · {connection.projectCount} projects
			{:else if connection}
				Toro has no active T3 Code connection.
			{/if}
		</div>
		<div class="row">
			<Button variant="outline" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
			{#if connection?.signedIn}
				<Button variant="outline" disabled={request.busy} onclick={() => mode = 'projects'}><FolderGit2 data-icon="inline-start" /> Projects</Button>
				<Button onclick={openNew} disabled={request.busy}><Plus data-icon="inline-start" /> New thread</Button>
			{/if}
		</div>
	</div>
	{#if !mode}<Status {request} />{/if}
	{#if proposal}<Button class="self-start" variant="outline" href={href('approvals',proposal)}>Review thread proposal</Button>{/if}
	{#if thread}
		{const current = $derived(thread)}
		<div class="between">
			<Button variant="outline" disabled={request.busy} onclick={() => {thread = undefined; void request.run(() => load(cursors));}}>All threads</Button>
			{#if running}
				<Button variant="destructive" disabled={request.busy} onclick={() => mode = 'stop'}><Square data-icon="inline-start" /> Stop</Button>
			{/if}
		</div>
		<div class="panel stack">
			<div class="between"><h2>{current.title}</h2><Badge variant="secondary">{current.status}</Badge></div>
			<p class="muted text-sm">{current.projectName || 'Scratch'} · {current.provider} · {current.model} · {current.runtimeMode}
				{#if current.branch} · {current.branch}{/if}</p>
			{#if current.worktreePath}<code>{current.worktreePath}</code>{/if}
			{#each pending as item (item.requestId)}
				<form class="stack" onsubmit={e => answer(e,current.threadId,item)}>
					<h3>Waiting for your input</h3>
					<Field.Group class="gap-3">
						{#each item.questions as question, i (question.id)}
							{const field = $derived(uri(item.requestId) + '-' + i)}
							<Field.Field>
								<Field.Label for={field}>{question.question || question.prompt || question.header || question.id}</Field.Label>
								<Input id={field} name={'answer' + i} list={field + '-list'} required />
								{#if question.options?.length}
									<datalist id={field + '-list'}>
										{#each question.options as option, j (j)}
											<option value={typeof option === 'string' ? option : option.label}>{typeof option === 'string' ? option : option.description || option.label}</option>
										{/each}
									</datalist>
								{/if}
							</Field.Field>
						{/each}
					</Field.Group>
					<Button type="submit" class="self-start" disabled={request.busy || !item.questions.length}>Submit answers</Button>
				</form>
			{/each}
			{#if current.earlierPosition !== null}
				<Button class="self-start" variant="outline" disabled={request.busy} onclick={() => request.run(() => read(current.threadId, current.earlierPosition!))}>Load earlier messages</Button>
			{/if}
			{#each current.messages as entry (entry.position)}
				<div class="record">
					<p class="p-meta muted"><strong>{entry.from === 'user' ? 'You' : 'Agent'}</strong> {dateLabel(entry.at)}</p>
					<p class="p-copy">{entry.text}</p>
					{#if entry.truncated}<p class="muted text-sm">Message shortened by T3 Code.</p>{/if}
				</div>
			{/each}
			{#if !current.archived}
				<form class="stack" onsubmit={e => {e.preventDefault(); update(current.threadId,'messages',{message:message.trim(), clientRequestId:crypto.randomUUID()});}}>
					<Field.Field><Field.Label for="followup">Follow-up</Field.Label>
						<Textarea id="followup" bind:value={message} maxlength={120000} disabled={request.busy} required />
					</Field.Field>
					<Button class="self-start" type="submit" disabled={request.busy || !message.trim()}>Send message</Button>
				</form>
			{/if}
		</div>
	{:else if page}
		<form class="p-controls" onsubmit={e => {e.preventDefault(); void request.run(() => load());}}>
			<Input type="search" aria-label="Search thread titles" bind:value={search} placeholder="Search thread titles" />
			<Choice label="Project" empty="All projects" items={choices} bind:value={project} disabled={request.busy}
				change={v => {project = v; void request.run(() => load());}} />
			<Choice label="Status" empty="All statuses" items={statuses} bind:value={status} disabled={request.busy}
				change={v => {status = v; void request.run(() => load());}} />
			<Button type="submit" disabled={request.busy} variant="outline"><Search data-icon="inline-start" /> Search</Button>
		</form>
		<div class="panel">
			{#each page.threads as entry (entry.threadId)}
				<button class="record between w-full text-left" disabled={request.busy} onclick={() => request.run(() => read(entry.threadId))}>
					<span class="p-main"><strong class="p-cut">{entry.title || 'Untitled thread'}</strong>
						<span class="p-meta muted">{entry.projectName || 'Scratch'} · {entry.model} · {dateLabel(entry.updatedAt)}</span>
					</span>
					<Badge variant="secondary">{entry.waitingForInput ? 'Needs input' : entry.status}</Badge>
				</button>
			{:else}
				<Empty.Root><Empty.Header><Empty.Description>No threads match these filters.</Empty.Description></Empty.Header></Empty.Root>
			{/each}
			{#if cursors.length > 1 || page.nextCursor !== null}
				<div class="record between">
					<p class="muted text-sm">Page {cursors.length} · {page.total} threads</p>
					<div class="row">
						<Button variant="outline" size="sm" disabled={request.busy || cursors.length < 2}
							onclick={() => request.run(() => load(cursors.slice(0,-1)))}><ChevronLeft data-icon="inline-start" /> Previous</Button>
						<Button variant="outline" size="sm" disabled={request.busy || page.nextCursor === null}
							onclick={() => request.run(() => load([...cursors,page!.nextCursor!]))}>Next <ChevronRight data-icon="inline-end" /></Button>
					</div>
				</div>
			{/if}
		</div>
	{/if}
</div>

{#if mode}
	<Modal title={mode === 'new' ? 'New T3 thread' : mode === 'stop' ? 'Stop thread?' : 'T3 projects'}
		close={() => mode = undefined} busy={request.busy}>
		<Status {request} progress="Working…" />
		{#if mode === 'stop'}
			<p>Interrupt the current run in “{thread?.title}”?</p>
			<Button variant="destructive" disabled={request.busy} onclick={() => thread && update(thread.threadId,'stop',{})}>Stop thread</Button>
		{:else if mode === 'projects'}
			<Paged items={projects.map(p => ({...p,id:p.t3ProjectId || p.folder}))} empty="No project folders.">
				{#snippet row(item)}
					<div class="record between">
						<div class="p-main"><strong>{item.name}</strong><p class="muted text-sm">{item.folder}</p></div>
						{#if item.slug && !item.t3ProjectId}
							<Button variant="outline" disabled={request.busy} onclick={() => item.slug && link(item.slug)}>Link to T3</Button>
						{:else}
							<Badge variant="secondary">{item.slug ? 'Linked' : 'T3 only'}</Badge>
						{/if}
					</div>
				{/snippet}
			</Paged>
		{:else}
			<form class="stack" onsubmit={start}>
				<Field.Group class="gap-4">
					<Field.Field><Field.Label for="target">Project</Field.Label>
						<Choice id="target" label="Project" empty="Scratch" items={choices} bind:value={target} />
					</Field.Field>
					<Field.Field><Field.Label for="title">Title</Field.Label><Input id="title" name="title" required /></Field.Field>
					<Field.Field><Field.Label for="message">Message</Field.Label><Textarea id="message" name="message" maxlength={120000} required /></Field.Field>
					{#if target}
						<label class="p-check"><input type="checkbox" bind:checked={worktree} /> Use a separate worktree</label>
						{#if worktree}
							<div class="p-form-grid">
								<Field.Field><Field.Label for="baseRef">Base ref</Field.Label><Input id="baseRef" name="baseRef" required /></Field.Field>
								<Field.Field><Field.Label for="branch">Branch (optional)</Field.Label><Input id="branch" name="branch" /></Field.Field>
							</div>
							<label class="p-check"><input type="checkbox" name="origin" /> Start from origin</label>
						{/if}
					{/if}
					<details>
						<summary>Model selection</summary>
						<div class="stack">
							<div class="p-controls">
								<Input aria-label="Find models" type="search" placeholder="Find available models" bind:value={modelSearch} />
								<Button variant="outline" onclick={findModels} disabled={models.busy}>Find models</Button>
							</div>
							<Status request={models} />
							{#if capabilities}<pre class="max-h-52 overflow-auto">{capabilities}</pre>{/if}
							<div class="p-form-grid">
								<Field.Field><Field.Label for="provider">Provider instance ID</Field.Label>
									<Input id="provider" bind:value={provider} required={Boolean(model.trim())} />
								</Field.Field>
								<Field.Field><Field.Label for="model">Model ID</Field.Label>
									<Input id="model" bind:value={model} required={Boolean(provider.trim())} />
								</Field.Field>
							</div>
						</div>
					</details>
					<label class="p-check"><input type="checkbox" bind:checked={direct} /> Start immediately with full access</label>
				</Field.Group>
				<Button type="submit" disabled={request.busy || Boolean(provider.trim()) !== Boolean(model.trim())}>
					{direct ? 'Start with full access' : 'Submit for approval'}
				</Button>
			</form>
		{/if}
	</Modal>
{/if}
