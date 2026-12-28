<script lang="ts">
	import { onMount } from 'svelte';
	import { ChevronRight, LogOut, Menu, Moon, Plus, Search, Sun, RotateCw, Bell } from '@lucide/svelte';
	import { Button } from './components/ui/button/index.js';
	import { Input } from './components/ui/input/index.js';
	import { Skeleton } from './components/ui/skeleton/index.js';
	import * as Alert from './components/ui/alert/index.js';
	import * as Sheet from './components/ui/sheet/index.js';
	import * as Dialog from './components/ui/dialog/index.js';
	import { href, go, message } from './api.js';
	import { Dashboard } from './data.svelte.js';
	import { groups, pages } from './navigation.js';
	import Activity from './live/Activity.svelte';
	import Overview from './Overview.svelte';
	import Approvals from './Approvals.svelte';
	import System from './System.svelte';

	let { signOut, expiresAt }: {signOut: () => Promise<void>; expiresAt: number} = $props();
	const data = new Dashboard();
	let mobile = $state(false);
	let dark = $state(false);
	let search = $state(false);
	let query = $state('');
	let current = $state(pages[0]);
	let section = $derived(current.id);
	let focusId = $state<string>();
	/** A page can move its own address, such as a new draft that was saved. Every navigation still opens a fresh page. */
	let visit = $state(0);
	let results = $derived(pages.filter(p => (p.label + ' ' + p.group).toLowerCase().includes(query.toLowerCase())));
	let privatePage = $derived(section === 'tasks' || section === 'procedures');
	let unavailable = $derived(data.info && (
		(section === 'tasks' && !data.info.tasks) ||
		(section === 'procedures' && !data.info.learning && !data.info.tasks) ||
		(section === 'automations' && !data.info.automations) ||
		(section === 't3' && !data.info.t3)
	));
	function navigate() {
		const [name, id] = location.hash.slice(2).split('/');
		current = pages.find(p => p.id === name) ?? pages[0];
		try { focusId = id ? decodeURIComponent(id) : undefined; } catch { focusId = undefined; }
		visit++;
		mobile = search = false;
		query = '';
		window.scrollTo(0, 0);
		void data.refresh();
	}
	function shortcut(event: KeyboardEvent) {
		if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			search = !search;
		}
	}
	function theme() {
		dark = !dark;
		document.documentElement.classList.toggle('dark', dark);
	}
	onMount(() => {
		navigate();
		const check = () => { if (!document.hidden) void data.refresh(); };
		document.addEventListener('visibilitychange', check);
		const timer = setInterval(check, 15_000);
		return () => { document.removeEventListener('visibilitychange', check); clearInterval(timer); };
	});
	$effect(() => {
		if (!data.canView) return;
		const events = new EventSource('/attivita/api/events');
		let timer: ReturnType<typeof setTimeout>;
		events.addEventListener('runs', () => {
			clearTimeout(timer);
			timer = setTimeout(() => { if (!document.hidden) void data.refreshRuns(); }, 180);
		});
		return () => { clearTimeout(timer); events.close(); };
	});
</script>

<svelte:head><title>{current.label} · Toro</title></svelte:head>
<svelte:window onhashchange={navigate} onkeydown={shortcut} />
{#snippet sidebar()}
	<div class="side">
		<a class="wordmark" href={href('overview')} onclick={() => mobile = false}>
			<img src="/brand/eb-Bianco.svg" alt="" /><span></span>Toro
		</a>
		<nav aria-label="Dashboard">
			{#each groups as group (group.label)}
				<div class="group">
					<div class="eyebrow">{group.label}</div>
					{#each group.pages as [key, label, Icon] (key)}
						<a href={href(key)} aria-current={section === key ? 'page' : undefined} onclick={() => mobile = false}>
							<Icon size={17} />{label}
							{#if key === 'approvals' && data.decisions.length}<b>{data.decisions.length}</b>
							{:else if key === 'runs' && data.active.length}<b>{data.active.length}</b>{/if}
						</a>
					{/each}
				</div>
			{/each}
		</nav>
		<div class="identity">
			<div class="initials">EB</div>
			<div><strong>Edoardo Balzano</strong><small>Owner</small></div>
			<button aria-label="Sign out" title="Sign out" onclick={() => signOut().catch(e => data.error = message(e))}><LogOut size={17} /></button>
		</div>
	</div>
{/snippet}
<aside>{@render sidebar()}</aside>
<Sheet.Root bind:open={mobile}>
	<Sheet.Content side="left" class="max-w-72" showCloseButton={false}>
		<Sheet.Title class="sr-only">Navigation</Sheet.Title>
		{@render sidebar()}
	</Sheet.Content>
</Sheet.Root>
<div class="workspace">
	<header>
		<div class="row">
			<div class="mobile"><Button variant="ghost" size="icon" aria-label="Open navigation" onclick={() => mobile = true}><Menu /></Button></div>
			<span class="crumb muted">{current.group}</span><ChevronRight size={14} class="crumb muted" />
			<strong>{current.label}</strong>
		</div>
		<div class="actions">
			<button class="find" aria-label="Find a page" onclick={() => search = true}><Search size={16} /><span>Find a page</span><kbd>⌘ K</kbd></button>
			<Button variant="ghost" size="icon" aria-label="Refresh" title="Refresh" onclick={() => data.refresh()}><RotateCw class={data.busy ? 'animate-spin' : ''} /></Button>
			<Button variant="ghost" size="icon" aria-label="Toggle theme" title="Toggle theme" onclick={theme}>{#if dark}<Sun />{:else}<Moon />{/if}</Button>
			<Button variant="ghost" size="icon" href={href('alerts')} aria-label="Alerts" title="Alerts"><Bell /></Button>
		</div>
	</header>
	<main>
		<div class="between heading">
			<h1>{current.label}</h1>
			{#if section === 'overview'}
				<div class="row">
					<Button variant="outline" href={href('chat')}>Chat with Toro</Button>
					{#if data.info?.tasks}<Button href={href('tasks','new')}><Plus data-icon="inline-start" />New task</Button>
					{:else}<Button href={href('reminders','new')}><Plus data-icon="inline-start" />New reminder</Button>{/if}
				</div>
			{/if}
		</div>
		{#if data.error}<Alert.Root variant="destructive" class="mb-4"><Alert.Description>{data.error}</Alert.Description></Alert.Root>{/if}
		{#if !data.info && !data.error}
			<div class="stack"><Skeleton class="h-32" /><Skeleton class="h-64" /></div>
		{:else if unavailable || (privatePage && !data.canView)}
			<div class="panel stack">
				<h2>{unavailable ? 'Feature unavailable' : 'Private connection required'}</h2>
				{#if unavailable}
					<p class="muted">Enable {current.label.toLowerCase()} on the Toro server to use this page.</p>
					<div><Button href={href('settings')} variant="outline">View configuration</Button></div>
				{:else if data.info?.privateOrigin}
					<div><Button href={data.info.privateOrigin + '/' + href(section,focusId)}>Open private dashboard</Button></div>
				{/if}
			</div>
		{:else}
			{#key visit}
				{#if section === 'overview'}<Overview {data} />
				{:else if section === 'runs'}<Activity {data} {focusId} />
				{:else if section === 'approvals'}<Approvals {data} {focusId} />
				{:else if section === 'automations' || section === 'tasks' || section === 'procedures'}
					{#await import('./automation/Workspace.svelte')}<Skeleton class="h-52" />
					{:then {default: Automation}}<Automation {section} {focusId} />
					{:catch error}<p class="notice">{message(error)}</p>{/await}
				{:else if section === 'settings' || section === 'integrations' || section === 'tools' || section === 'garmin'}
					<System {section} {data} {focusId} {expiresAt} />
				{:else if section === 'projects' || section === 'codex' || section === 't3'}
					{#await import('./Development.svelte')}<Skeleton class="h-52" />
					{:then {default: Development}}<Development {section} {focusId} />
					{:catch error}<p class="notice">{message(error)}</p>{/await}
				{:else}
					{#await import('./personal/Workspace.svelte')}<Skeleton class="h-52" />
					{:then {default: Personal}}<Personal {section} {focusId} />
					{:catch error}<p class="notice">{message(error)}</p>{/await}
				{/if}
			{/key}
		{/if}
	</main>
</div>

<Dialog.Root bind:open={search}>
	<Dialog.Content>
		<Dialog.Title>Find a page</Dialog.Title>
		<Input type="search" aria-label="Search navigation" placeholder="Search pages…" bind:value={query}
			onkeydown={e => { if (e.key === 'Enter' && results.length) { go(results[0].id); search = false; } }} />
		<div class="grid max-h-[50dvh] gap-1 overflow-y-auto">
			{#each results as page (page.id)}
				<Button href={href(page.id)} variant="ghost" class="justify-start" onclick={() => search = false}>
					<page.icon data-icon="inline-start" />{page.label}<span class="muted ml-auto text-xs">{page.group}</span>
				</Button>
			{:else}<p class="empty">No pages found</p>{/each}
		</div>
	</Dialog.Content>
</Dialog.Root>
<style>
	aside { width: 15.4rem; position: fixed; inset: 0 auto 0 0; }
	.side { background: var(--sidebar); color: var(--sidebar-foreground); display: flex; flex-direction: column; height: 100%; }
	.wordmark { display: flex; gap: .95rem; align-items: center; padding: 1.65rem; font: 600 1.7rem/1 Manrope, sans-serif; letter-spacing: -.05em; }
	.wordmark img { width: 2.45rem; }
	.wordmark span { height: 1.45rem; width: 1px; background: var(--ottone); }
	nav { flex: 1; overflow-y: auto; padding: 0 .85rem 1rem; scrollbar-width: thin; scrollbar-color: var(--sidebar-border) transparent; }
	.group { margin: .35rem 0 1.35rem; }
	.group .eyebrow { color: var(--salvia); padding: .2rem .8rem .5rem; font-size: .64rem; letter-spacing: .13em; }
	nav a { display: flex; gap: .85rem; align-items: center; padding: .6rem .8rem; font-size: .9rem; border-radius: .45rem; font-weight: 500; line-height: 1.25; }
	nav a :global(svg) { color: var(--salvia); }
	nav a:hover, .identity button:hover { background: var(--sidebar-accent); }
	nav a[aria-current] { background: var(--salvia); color: var(--bosco); }
	nav a[aria-current] :global(svg) { color: currentColor; }
	nav b { margin-left: auto; font: 500 .75rem 'DM Mono'; }
	.identity { padding: 1.1rem 1.2rem; border-top: 1px solid var(--sidebar-border); display: flex; align-items: center; gap: .75rem; font-size: .85rem; }
	.identity small { display: block; color: var(--salvia); font-size: .75rem; }
	.initials { display: grid; place-items: center; background: var(--carta); color: var(--bosco); border-radius: 50%; width: 2.15rem; height: 2.15rem; font: 500 .8rem 'DM Mono'; }
	.identity button { margin-left: auto; color: var(--salvia); padding: .6rem; border-radius: .5rem; }
	.workspace { margin-left: 15.4rem; min-width: 0; }
	header { display: flex; justify-content: space-between; align-items: center; background: var(--card); padding: .95rem clamp(1rem, 3.2vw, 3rem); border-bottom: 1px solid var(--border); font-size: .875rem; gap: .5rem; }
	.actions, .find { display: flex; align-items: center; }
	.find { background: var(--background); color: var(--muted-foreground); gap: .5rem; padding: .45rem .7rem; margin-right: .9rem; border: 1px solid var(--border); border-radius: .55rem; font-size: .83rem; }
	.find kbd { font-size: .7rem; margin-left: 3rem; }
	main { padding: clamp(1.3rem, 3.2vw, 3rem); padding-bottom: 5rem; max-width: 100rem; margin-inline: auto; }
	.heading { margin-bottom: 1.65rem; }
	.mobile { display: none; }
	@media(max-width: 990px) {
		aside { display: none; }
		.mobile { display: block; }
		.workspace { margin: 0; }
	}
	@media(max-width: 680px) {
		header { padding: .75rem; }
		.find kbd, .find span, header :global(.crumb) { display: none; }
		.find { background: none; border: none; margin: 0; }
		main { padding: 1.4rem 1rem 4rem; }
		.heading { margin-bottom: 1.25rem; }
	}
</style>
