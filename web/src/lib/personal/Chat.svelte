<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { ArrowUp, Paperclip, RefreshCw, Trash2 } from '@lucide/svelte';
	import { api, href } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Choice from './Choice.svelte';
	import Modal from './Modal.svelte';
	import Status from './Status.svelte';
	import { attachments, dateLabel, params, RequestState, uri, type Project } from './shared.svelte';

	type Message = { id: string; content: string; role: string; sentAt: string; attachments: string[] };
	type LinkRequest = {
		id: string; needs: string[]; chatQuery: string; projectQuery: string;
		chatCandidates: { title: string; platform: string }[];
		projectCandidates: { name: string; rootPath: string; registered: boolean }[];
	};
	type History = { messages: Message[]; busy: boolean; nextBefore: string | null; linkRequests: LinkRequest[] };
	type Result = { runId?: string; pendingActions?: { id: string; previewText: string }[];
		spawnedCodexTasks?: string[]; toolCallsExecuted?: { name: string; ok: boolean }[] };
	let { focusId }: { focusId?: string } = $props();

	const request = new RequestState();
	const empty = (): History => ({ messages: [], nextBefore: null, busy: false, linkRequests: [] });
	let projects = $state<Project[]>([]);
	let project = $state('');
	let history = $state<History>(empty());
	let result = $state<Result>();
	let text = $state('');
	let files = $state<FileList>();
	let clearing = $state(false);
	let sending = $state(false);
	let viewport: HTMLDivElement;
	let retry: ReturnType<typeof setTimeout>;
	let live = true;
	let unavailable = $derived(request.busy || history.busy);
	let messageReady = $derived(Boolean(text.trim() || files?.length));

	async function load(older = false) {
		clearTimeout(retry);
		const query = params({ projectSlug: project, before: older ? history.nextBefore || undefined : undefined });
		const page = await api<History>('/api/mobile/chat?' + query);
		if (!live) return;
		const height = viewport.scrollHeight;
		history = older ? { ...page, messages: [...page.messages, ...history.messages] } : page;
		await tick();
		if (!live) return;
		viewport.scrollTop = older ? viewport.scrollHeight - height + viewport.scrollTop : viewport.scrollHeight;
		if (history.busy) retry = setTimeout(() => refresh(), 2500);
	}

	function refresh() {
		void request.run(() => load());
	}

	function choose(value: string) {
		project = value;
		history = empty();
		result = undefined;
		refresh();
	}

	onMount(() => {
		void request.run(async () => {
			projects = await api<Project[]>('/api/projects');
			project = projects.find(p => p.slug === focusId || p.id === focusId)?.slug || '';
			await load();
		});
		return () => { live = false; clearTimeout(retry); };
	});

	function send() {
		if (unavailable || !messageReady) return;
		void request.run(async () => {
			sending = true;
			result = undefined;
			try {
				const requestId = crypto.randomUUID();
				const body = { requestId, projectSlug: project || undefined, text: text.trim(), attachments: await attachments(files) };
				try {
					result = await api<Result>('/api/chat', 'POST', body);
				} catch (error) {
					const receipt = await api<{status: string}>('/api/mobile/chat/requests/' + requestId).catch(() => null);
					if (receipt?.status !== 'completed' && receipt?.status !== 'running') throw error;
				}
				text = '';
				files = new DataTransfer().files;
				await load();
			} finally { sending = false; }
		});
	}

	function clearChat() {
		void request.run(async () => {
			await api('/api/mobile/chat/clear', 'POST', { projectSlug: project || undefined });
			clearing = false;
			result = undefined;
			await load();
		});
	}

	function link(id: string, data?: FormData) {
		void request.run(async () => {
			await api('/api/mobile/links/' + uri(id) + (data ? '/resolve' : '/cancel'), 'POST', data ? {
				project: Number(data.get('project')) || undefined, chat: Number(data.get('chat')) || undefined
			} : {});
			await load();
		});
	}

	function runId(message: Message) {
		return message.role === 'assistant' && message.content.match(/^Attività nel browser · (run_[a-z0-9_-]+)/i)?.[1];
	}
</script>

<div class="panel stack">
	<div class="between">
		<Choice label="Chat scope" items={projects.map(p => ({ label: p.name, value: p.slug }))}
			empty="General chat" value={project} change={choose} disabled={request.busy || messageReady} />
		<div class="row">
			<Button variant="ghost" size="sm" onclick={refresh} disabled={request.busy}><RefreshCw data-icon="inline-start" /> Refresh</Button>
			<Button variant="ghost" size="sm" disabled={unavailable || !history.messages.length} onclick={() => clearing = true}>
				<Trash2 data-icon="inline-start" /> Clear chat
			</Button>
		</div>
	</div>

	<div class="history" bind:this={viewport} role="log" aria-label="Chat history">
		{#if history.nextBefore}
			<Button variant="outline" class="self-center" disabled={unavailable} onclick={() => request.run(() => load(true))}>Load earlier messages</Button>
		{/if}
		{#each history.messages as message (message.id)}
			<article class={['turn', { mine: message.role === 'user' }]}>
				<div class="p-meta muted"><strong>{message.role === 'user' ? 'You' : message.role === 'assistant' ? 'Toro' : message.role}</strong>
					<time datetime={message.sentAt}>{dateLabel(message.sentAt)}</time>
				</div>
				<p class="p-copy">{message.content}</p>
				{#each message.attachments as filename, i (i)}
					<div class="p-meta"><Paperclip class="size-3" />{filename}</div>
				{/each}
				{#if runId(message)}
					<Button href={href('runs', runId(message) || undefined)} size="sm" variant="outline">Open browser activity</Button>
				{/if}
			</article>
		{:else}
			{#if !request.busy && !request.error}
				<Empty.Root><Empty.Header><Empty.Title>Start a conversation</Empty.Title>
					<Empty.Description>Ask Toro about a project, add reminders or start a browser task.</Empty.Description>
				</Empty.Header></Empty.Root>
			{/if}
		{/each}
		{#if sending}<article class="turn mine"><p class="p-copy">{text || 'Sending files…'}</p></article>{/if}
	</div>

	{#if result?.runId}
		<div class="row">
			<Button href={href('tasks', result.runId)}>Review task</Button>
			<Button href={href('runs', result.runId)} variant="outline">Open browser activity</Button>
		</div>
	{/if}
	{#if result?.toolCallsExecuted?.length}
		<div class="row">
			{#each result.toolCallsExecuted as tool, i (i)}
				<Badge variant={tool.ok ? 'secondary' : 'destructive'}>{tool.name}{tool.ok ? '' : ' failed'}</Badge>
			{/each}
		</div>
	{/if}
	{#each result?.pendingActions ?? [] as action (action.id)}
		<div class="between"><span class="p-main p-cut">{action.previewText}</span>
			<Button href={href('approvals', action.id)} variant="outline">Review proposal</Button>
		</div>
	{/each}
	{#if result?.spawnedCodexTasks?.length}
		<Button href={href('codex')} variant="outline">View {result.spawnedCodexTasks.length} Codex tasks</Button>
	{/if}
	{#each history.linkRequests as item (item.id)}
		<form class="stack" onsubmit={(e) => { e.preventDefault(); link(item.id, new FormData(e.currentTarget)); }}>
			<h3>Link {item.chatQuery} to {item.projectQuery}</h3>
			<Field.Group class="gap-3">
				{#if item.needs.includes('chat')}
					<Choice required name="chat" label="Chat" empty="Choose chat" items={item.chatCandidates.map((chat, i) => ({
						value: String(i + 1), label: chat.title + ' · ' + chat.platform
					}))} />
				{/if}
				{#if item.needs.includes('project')}
					<Choice required name="project" label="Project" empty="Choose project" items={item.projectCandidates.map((p, i) => ({
						value: String(i + 1), label: p.name + ' · ' + p.rootPath + (p.registered ? '' : ' (register)')
					}))} />
				{/if}
			</Field.Group>
			<div class="row">
				<Button type="submit" disabled={unavailable}>Link project</Button>
				<Button variant="outline" disabled={unavailable} onclick={() => link(item.id)}>Cancel</Button>
			</div>
		</form>
	{/each}
	{#if !clearing}<Status {request} progress={sending ? 'Toro is working…' : 'Loading…'} />{/if}
	{#if history.busy && !request.busy}<p class="muted text-sm" role="status">Toro is working…</p>{/if}

	<form onsubmit={(e) => { e.preventDefault(); send(); }}>
		<Field.Group class="gap-3">
			<Field.Field>
				<Field.Label class="sr-only" for="chat-message">Message Toro</Field.Label>
				<Textarea id="chat-message" placeholder="Message Toro…" bind:value={text} disabled={sending} class="max-h-40" rows={3}
					onkeydown={(e) => {
						if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
					}} />
			</Field.Field>
			<div class="between">
				<Field.Field class="p-main">
					<Field.Label class="sr-only" for="chat-files">Attach files</Field.Label>
					<Input id="chat-files" type="file" multiple bind:files disabled={sending} />
				</Field.Field>
				<Button type="submit" disabled={unavailable || !messageReady}>Send <ArrowUp data-icon="inline-end" /></Button>
			</div>
		</Field.Group>
	</form>
</div>

{#if clearing}
	<Modal title="Clear this chat?" close={() => clearing = false} busy={request.busy}>
		<p>This removes the shared chat history and cancels open link requests across your devices.</p>
		<Status {request} progress="Clearing…" />
		<Button variant="destructive" onclick={clearChat} disabled={request.busy}>Clear this chat</Button>
	</Modal>
{/if}

<style>
	.history {
		height: clamp(14rem, 100dvh - 26rem, 42rem); overflow-y: auto; overscroll-behavior: contain;
		display: flex; flex-direction: column; gap: 1.25rem; padding: 1rem .5rem 1rem 0;
		border-block: 1px solid var(--border); overflow-anchor: none;
	}
	.turn { width: fit-content; max-width: min(94%, 54rem); display: grid; gap: .45rem; }
	.mine { align-self: flex-end; background: var(--muted); padding: .6rem 1rem .9rem; border-radius: var(--radius); }
</style>
