<script lang="ts">
	import { onMount } from 'svelte';
	import { Download, FolderGit2, Plus, Search, Unlink } from '@lucide/svelte';
	import { api, apiBlob, href } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Choice from '../personal/Choice.svelte';
	import Paged from '../personal/Paged.svelte';
	import Modal from '../personal/Modal.svelte';
	import Status from '../personal/Status.svelte';
	import { dateLabel, RequestState, uri } from '../personal/shared.svelte';
	import { sandboxes, value, type Project } from './shared.js';

	type Link = { id: string; projectSlug: string; chatTitle: string; conversationId: string; autoTriage: boolean;
		platform: string; triageInstructions?: string };
	type FileEntry = { fileName: string; sizeBytes: number; savedAt: string };
	type Snapshot = {
		git?: { branch: string; changedFiles: number; status: string; log: string };
		runningWorkers: number; waitingAttachments: number; files: FileEntry[];
		recentSessions: {id:string; title:string; status:string}[];
	};
	type Folder = { name: string; slug: string; rootPath: string; registered: boolean };
	type Chat = { id: string; title: string; source: string };
	let {focusId}: {focusId?: string} = $props();
	const request = new RequestState();
	const base = '/api/projects';
	const mobile = '/api/mobile/projects';
	let projects = $state<Project[]>([]);
	let search = $state('');
	let current = $state<Project>();
	let snapshot = $state<Snapshot>();
	let links = $state<Link[]>([]);
	let conversations = $state<Chat[]>([]);
	let folders = $state<Folder[]>([]);
	let folder = $state<Folder>();
	let unlink = $state<Link>();
	let mode = $state<'edit' | 'remove' | 'link' | 'unlink' | 'discover'>();
	let filtered = $derived(projects.filter(p => [p.slug, p.name, p.rootPath, p.description].some(s => s.toLowerCase().includes(search.toLowerCase()))));
	let path = $derived(base + '/' + uri(current?.slug || ''));

	async function load() { projects = await api<Project[]>(base); }
	async function read(project: Project) {
		const [detail, all] = await Promise.all([
			api<Snapshot>(mobile + '/' + uri(project.slug)), api<Link[]>('/api/mobile/links')
		]);
		current = project;
		snapshot = detail;
		links = all.filter(item => item.projectSlug === project.slug);
	}

	onMount(() => {
		void request.run(async () => {
			await load();
			const found = projects.find(p => p.slug === focusId || p.id === focusId);
			if (found) await read(found);
			else if (focusId === 'new') mode = 'edit';
		});
	});

	function discover() {
		void request.run(async () => {
			folders = (await api<Folder[]>(mobile)).filter(f => !f.registered);
			mode = 'discover';
		});
	}

	function prepareLink() {
		void request.run(async () => {
			conversations = (await api<Chat[]>('/api/conversations?limit=5000')).filter(c =>
				!links.some(l => l.conversationId === c.id) && ['whatsapp','telegram_user','email'].includes(c.source));
			mode = 'link';
		});
	}

	function update(task: () => Promise<string>) {
		void request.run(async () => {
			request.notice = await task();
			folder = undefined;
			mode = undefined;
			await load();
			if (current) await read(current);
		});
	}

	function submit(e: SubmitEvent & {currentTarget: HTMLFormElement}) {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		update(async () => {
			if (mode === 'link') {
				await api(path + '/links', 'POST', { conversationId: value(data,'conversationId'), autoTriage: data.has('autoTriage'),
					triageInstructions: value(data, 'instructions') || undefined });
				return 'Conversation linked.';
			}
			const slug = value(data,'slug').toLowerCase();
			if (!current && projects.some(p => p.slug === slug)) throw new Error('This project ID is already in use.');
			current = await api<Project>(base, 'POST', {slug, rootPath: value(data, 'rootPath'),
				name: value(data,'name') || slug, description: value(data,'description'),
				defaultSandbox: value(data,'sandbox') || undefined, defaultWorktree: data.has('worktree')});
			return 'Project saved.';
		});
	}

	function download(project: Project, file: FileEntry) {
		void request.run(async () => {
			const bytes = await apiBlob(mobile + '/' + uri(project.slug) + '/files/' + uri(file.fileName));
			const link = document.createElement('a');
			link.download = file.fileName;
			link.href = URL.createObjectURL(bytes);
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 5000);
		});
	}

	function close() {
		mode = undefined;
		folder = undefined;
		request.error = request.notice = '';
	}
</script>

<div class="stack">
	{#if !mode}<Status {request} />{/if}
	{#if current && snapshot}
		{const project = $derived(current)}
		<div class="between">
			<Button variant="outline" disabled={request.busy} onclick={() => {current = undefined; snapshot = undefined;}}>All projects</Button>
			<div class="row">
				<Button variant="outline" disabled={request.busy} onclick={() => request.run(() => read(project))}>Refresh</Button>
				<Button variant="outline" disabled={request.busy} onclick={() => mode = 'edit'}>Edit</Button>
				<Button variant="destructive" disabled={request.busy} onclick={() => mode = 'remove'}>Remove</Button>
			</div>
		</div>
		<div class="panel stack">
			<div>
				<h2>{project.name}</h2>
				<p class="muted text-sm">{project.rootPath}</p>
			</div>
			{#if project.description}<p class="p-copy">{project.description}</p>{/if}
			<div class="row">
				<Badge variant="outline">{project.defaultSandbox}</Badge>
				<Badge variant="secondary">{snapshot.runningWorkers} running</Badge>
				{#if project.defaultWorktree}<Badge variant="outline">Worktree</Badge>{/if}
				{#if snapshot.git}<Badge variant="secondary">{snapshot.git.branch} · {snapshot.git.changedFiles} changed</Badge>{/if}
			</div>
			{#if snapshot.git}
				<details><summary>Git status and recent commits</summary><pre>{[snapshot.git.status || 'Clean working tree', snapshot.git.log].join('\n\n')}</pre></details>
			{/if}
			<div class="row">
				<Button href={href('chat', project.slug)}>Chat with Toro</Button>
				<Button variant="outline" href={href('codex','project:' + project.slug)}>Codex sessions</Button>
				<Button variant="outline" href={href('t3','project:' + project.slug)}>T3 threads</Button>
			</div>
		</div>
		<div class="panel">
			<div class="between"><h2>Linked conversations</h2>
				<Button variant="outline" disabled={request.busy} onclick={prepareLink}><Plus data-icon="inline-start" /> Link chat</Button>
			</div>
			<Paged items={links} empty="No chats linked to this project.">
				{#snippet row(item)}
					<div class="record between">
						<div class="p-main">
							<a href={href('conversations', item.conversationId)} class="p-entry"><strong>{item.chatTitle}</strong></a>
							<p class="p-meta muted">{item.platform} · {item.autoTriage ? 'Automatic triage' : 'Manual review'}</p>
							{#if item.triageInstructions}<p>{item.triageInstructions}</p>{/if}
						</div>
						<Button variant="outline" size="sm" disabled={request.busy} onclick={() => { unlink = item; mode = 'unlink'; }}>
							<Unlink data-icon="inline-start" /> Unlink
						</Button>
					</div>
				{/snippet}
			</Paged>
		</div>
		<div class="grid-two">
			<div class="panel">
				<h2>Recent files</h2>
				<Paged items={snapshot.files.map(f => ({...f, id:f.fileName}))} size={5} empty="No files shared yet.">
					{#snippet row(file)}
						<div class="record between">
							<div class="p-main">
								<strong>{file.fileName}</strong>
								<p class="p-meta muted">{Math.ceil(file.sizeBytes / 1024)} KiB · {dateLabel(file.savedAt)}</p>
							</div>
							<Button variant="outline" size="icon-sm" aria-label={'Download ' + file.fileName} disabled={request.busy} onclick={() => download(project, file)}><Download /></Button>
						</div>
					{/snippet}
				</Paged>
			</div>
			<div class="panel">
				<h2>Recent sessions</h2>
				<Paged items={snapshot.recentSessions} size={5} empty="No recent sessions.">
					{#snippet row(item)}
						<div class="record"><a class="p-entry" href={href('codex', item.id)}><strong>{item.title}</strong></a>
							<p class="muted text-sm">{item.status}</p>
						</div>
					{/snippet}
				</Paged>
			</div>
		</div>
	{:else}
		<div class="between">
			<Input type="search" class="max-w-sm" aria-label="Search projects" bind:value={search} placeholder="Search projects" />
			<div class="row">
				<Button variant="outline" onclick={discover} disabled={request.busy}><Search data-icon="inline-start" /> Discover folders</Button>
				<Button onclick={() => mode = 'edit'} disabled={request.busy}><Plus data-icon="inline-start" /> New project</Button>
			</div>
		</div>
		{#if projects.length || (!request.busy && !request.error)}
			<div class="panel">
				{#key search}
					<Paged items={filtered} empty="No matching projects. Register a folder to get started.">
						{#snippet row(project)}
							<button type="button" class="record row w-full text-left" disabled={request.busy} onclick={() => request.run(() => read(project))}>
								<FolderGit2 class="size-5" />
								<span class="p-main"><strong>{project.name}</strong><span class="p-meta muted">{project.rootPath}</span></span>
								<Badge variant="outline">{project.defaultSandbox}</Badge>
							</button>
						{/snippet}
					</Paged>
				{/key}
			</div>
		{/if}
	{/if}
</div>

{#if mode}
	<Modal title={mode === 'discover' ? 'Available folders' : mode === 'edit' ? current ? 'Edit project' : 'Register project'
		: mode === 'link' ? 'Link a chat' : mode === 'unlink' ? 'Unlink chat?' : 'Remove project?'} busy={request.busy} {close}>
		<Status {request} progress="Updating…" />
		{#if mode === 'discover'}
			<Paged items={folders.map(f => ({...f, id:f.rootPath}))} empty="No unregistered project folders found.">
				{#snippet row(entry)}
					<button class="record p-entry w-full" onclick={() => { folder = entry; mode = 'edit'; }}>
						<strong>{entry.name}</strong><span class="p-meta muted">{entry.rootPath}</span>
					</button>
				{/snippet}
			</Paged>
		{:else if mode === 'remove' || mode === 'unlink'}
			<p>{mode === 'remove' ? 'Remove ' + current?.name + ' and its chat links from Toro? Files on disk are kept.' : 'Unlink ' + unlink?.chatTitle + ' from this project?'}</p>
			<Button variant="destructive" disabled={request.busy} onclick={() => update(async () => {
				if (mode === 'unlink' && unlink) { await api('/api/links/' + uri(unlink.id), 'DELETE'); return 'Conversation unlinked.'; }
				await api(path, 'DELETE');
				current = undefined;
				snapshot = undefined;
				return 'Project removed.';
			})}>{mode === 'remove' ? 'Remove project' : 'Unlink chat'}</Button>
		{:else}
			<form class="stack" onsubmit={submit}>
				<Field.Group class="gap-4">
					{#if mode === 'edit'}
						<div class="p-form-grid">
							<Field.Field><Field.Label for="slug">Project ID</Field.Label>
								<Input id="slug" name="slug" value={current?.slug || folder?.slug} readonly={Boolean(current)} required pattern={current ? undefined : '(?:[a-zA-Z0-9_]|-)+'} />
							</Field.Field>
							<Field.Field><Field.Label for="name">Name</Field.Label>
								<Input id="name" name="name" value={current?.name || folder?.name} required />
							</Field.Field>
						</div>
						<Field.Field><Field.Label for="root">Project folder on the server</Field.Label>
							<Input id="root" name="rootPath" value={current?.rootPath || folder?.rootPath} placeholder="/home/user/projects/example" required />
						</Field.Field>
						<Field.Field><Field.Label for="desc">Description</Field.Label>
							<Textarea id="desc" name="description" value={current?.description} />
						</Field.Field>
						<Field.Field><Field.Label for="sandbox">Default sandbox</Field.Label>
							<Choice label="Default sandbox" id="sandbox" name="sandbox" items={sandboxes} value={current?.defaultSandbox || 'read-only'} />
						</Field.Field>
						<label class="p-check"><input name="worktree" type="checkbox" checked={current?.defaultWorktree} /> Use a worktree by default</label>
					{:else}
						<Field.Field><Field.Label for="conversation">Conversation</Field.Label>
							<Choice id="conversation" label="Conversation" name="conversationId" empty={conversations.length ? 'Select chat' : 'No available conversations'}
								required items={conversations.map(c => ({label: c.title + ' · ' + c.source, value: c.id}))} />
						</Field.Field>
						<Field.Field><Field.Label for="instructions">Triage instructions</Field.Label><Textarea id="instructions" name="instructions" /></Field.Field>
						<label class="p-check"><input name="autoTriage" type="checkbox" /> Enable automatic triage</label>
					{/if}
				</Field.Group>
				<Button type="submit" disabled={request.busy || (mode === 'link' && !conversations.length)}>{mode === 'link' ? 'Link chat' : 'Save project'}</Button>
			</form>
		{/if}
	</Modal>
{/if}
