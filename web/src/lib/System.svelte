<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, RefreshCw, Wrench } from '@lucide/svelte';
	import { api, href, humanize, message } from './api.js';
	import type { Dashboard } from './data.svelte.js';
	import { Button } from './components/ui/button/index.js';
	import { Badge } from './components/ui/badge/index.js';
	import { Input } from './components/ui/input/index.js';
	import { Textarea } from './components/ui/textarea/index.js';
	import { Spinner } from './components/ui/spinner/index.js';
	import * as Field from './components/ui/field/index.js';
	import * as Alert from './components/ui/alert/index.js';
	import Confirm from './automation/Confirm.svelte';
	import Paged from './personal/Paged.svelte';
	let { section, focusId, data, expiresAt }: {
		section:'settings'|'integrations'|'tools'|'garmin'; focusId?:string; data:Dashboard; expiresAt:number
	} = $props();
	type Server = {name:string; status:string; transport:string; tools:string[]; toolCount:number; error?:string};
	type Client = {clientId:string; clientName:string; activeTokens:number};
	type Schema = {type?:string|string[];description?:string;enum?:string[];properties?:Record<string,Schema>;required?:string[];anyOf?:Schema[]};
	type Spec = { paths:Record<string,{post:{operationId:string;description:string;requestBody:{content:{'application/json':{schema:Schema}}}}}> };
	/** A nullable field lists "null" next to its type. An empty input is left out, so the form needs only the other one. */
	function typeOf(schema?:Schema) {
		const types = [schema?.type ?? []].flat().filter(type => type !== 'null');
		return types.length === 1 ? types[0] : undefined;
	}
	/**
	 * A nullable field with a constraint (a date-time, a minimum length) is an anyOf of its type and "null".
	 * A field that takes a day or a date-time is an anyOf of two texts.
	 */
	function withoutNull(schema:Schema):Schema {
		const { anyOf, ...rest } = schema;
		const options = anyOf?.flatMap(option => option.anyOf ?? option) ?? [];
		const others = options.filter(option => option.type !== 'null');
		if (others.length > 1 && others.every(option => option.type === 'string' && !option.enum)) return { type:'string', ...rest };
		return others.length === 1 && others.length < options.length ? { ...others[0], ...rest } : schema;
	}
	let tools = $state.raw<{id:string;description:string;schema:Schema;group:string}[]>([]);
	let servers = $state.raw<Server[]>([]);
	let clients = $state.raw<Client[]>([]);
	let models = $state.raw<Record<string,string>>();
	let query = $state('');
	let category = $state('');
	let categories = $derived(Array.from(new Set(tools.map(t => t.group))).sort());
	function group(id:string) {
		if (id.includes('__')) return 'External MCP';
		if (id.startsWith('garmin_')) return 'Garmin';
		if (/calendar|contact/.test(id)) return 'Calendar & contacts';
		if (/note|reminder|goal|memor/.test(id)) return 'Planning & memory';
		if (/automation|pending_action/.test(id)) return 'Automations & approvals';
		if (/style|humanize|reply/.test(id)) return 'Writing & replies';
		if (/codex|t3_|project/.test(id)) return 'Development';
		if (/email/.test(id)) return 'Email';
		if (/chat|messag|whatsapp|telegram|conversation|importance/.test(id)) return 'Messages & alerts';
		return 'Other';
	}
	let tool = $derived(tools.find(t => t.id === focusId));
	let fields = $derived(Object.fromEntries(
		Object.entries(tool?.schema.properties ?? {}).map(([key,schema]) => [key,withoutNull(schema)])
	));
	let results = $derived(tools.filter(t => (!category || category === t.group) &&
		(t.id.replaceAll('_',' ') + ' ' + t.description).toLowerCase().includes(query.toLowerCase().replaceAll('_',' '))));
	let busy = $state(false);
	let error = $state('');
	let output = $state('');
	let json = $state('{}');
	let advanced = $state(false);
	let inputs = $state<Record<string,string>>({});
	let info = $derived(data.info);
	async function run(fn: () => Promise<void>) {
		if (busy) return;
		error = '';
		busy = true;
		try { await fn(); } catch(e) { error = message(e); }
		finally { busy = false; }
	}
	async function load() {
		if (section === 'tools' || section === 'garmin') {
			const spec = await api<Spec>('/openapi.json');
			tools = Object.values(spec.paths).map(({post}) => ({
				id:post.operationId,description:post.description,schema:post.requestBody.content['application/json'].schema,
				group:group(post.operationId)
			})).filter(t => section !== 'garmin' || t.group === 'Garmin').sort((a,b) => a.id.localeCompare(b.id));
		} else if (section === 'integrations') {
			[servers, clients] = await Promise.all([api<Server[]>('/api/mcp/servers'),api<Client[]>('/api/oauth/clients')]);
		} else models = await api('/api/mobile/models');
	}
	function values() {
		const args:Record<string,unknown> = {};
		for (const [key,value] of Object.entries(inputs)) {
			if (!value) continue;
			const schema = fields[key];
			const type = typeOf(schema);
			if ((type === 'number' || type === 'integer') && !Number.isFinite(Number(value))) throw new Error('Enter a number for ' + key + '.');
			args[key] = type === 'boolean' ? value === 'true' : type === 'number' || type === 'integer' ? Number(value)
				: type === 'object' || type === 'array' || schema?.anyOf ? JSON.parse(value) : value;
		}
		return args;
	}
	function toggleForm() {
		void run(async () => {
			if (!advanced) json = JSON.stringify(values(),null,2);
			else {
				const args = JSON.parse(json);
				if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Enter a JSON object.');
				const next: Record<string,string> = {};
				for (const [key,value] of Object.entries(args)) {
					const schema = fields[key];
					if (!schema || value === null || value === '') throw new Error('Keep JSON mode to preserve the value of ' + key + '.');
					next[key] = typeof value === 'string' && !schema.anyOf ? value : JSON.stringify(value);
				}
				inputs = next;
			}
			advanced = !advanced;
		});
	}
	function invoke() {
		void run(async () => {
			output = '';
			const payload = advanced ? JSON.parse(json) : values();
			const result = await api('/api/tools/' + encodeURIComponent(tool!.id),'POST',payload);
			output = JSON.stringify(result,null,2);
			void data.refresh();
		});
	}
	onMount(() => { void run(load); });
</script>

<div class="stack">
	{#if error}<Alert.Root variant="destructive"><Alert.Description>{error}</Alert.Description></Alert.Root>{/if}
	{#if section === 'settings' && info}
		<div class="grid-two">
			<section class="panel stack">
				<h2>Server features</h2>
				{#each [['Automations',info.automations],['Browser supervision',info.supervision],['Browser tasks',info.tasks],['Learning',info.learning],['T3 Code',info.t3]] as [label,on] (label)}
					<div class="between">{label}<Badge variant={on ? 'secondary':'outline'}>{on ? 'Enabled':'Off'}</Badge></div>
				{/each}
				<p class="muted text-sm">Private address · {info.privateOrigin ?? 'Not configured'}</p>
			</section>
			<section class="panel stack">
				<h2>Workspace</h2>
				{#if models}
					{#each ['brainModel','brainEffort','workModel','workEffort','sandbox'] as key (key)}
						<div class="between"><span class="capitalize">{key.replace(/[A-Z]/g,c => ' ' + c.toLowerCase())}</span><code>{models[key]}</code></div>
					{/each}
				{/if}
				<p class="text-sm muted">Your session expires on <time datetime={new Date(expiresAt).toISOString()}>{new Date(expiresAt).toLocaleString('en-GB', { dateStyle:'long', timeStyle:'short' })}</time>. Use Sign out in the sidebar to end it sooner.</p>
				<div class="row"><Button href={href('integrations')} variant="outline">Manage connections</Button><Button href={href('tools')} variant="outline">{info.tools} tools</Button></div>
			</section>
		</div>
		<section class="panel stack">
			<h2>Browser configuration</h2>
			<p class="muted">Set the following options in Toro’s server environment and restart Toro.</p>
			<pre class="rounded-lg bg-muted p-4">TORO_AUTOMATIONS_ENABLED=true
TORO_AUTOMATION_BROWSER=true
TORO_AUTOMATION_TASKS=true
TORO_AUTOMATION_LEARNING=true
TORO_NAVIGATION_AGENT=local</pre>
			<p class="text-sm muted">Set TORO_PRIVATE_URL to the private HTTPS origin that forwards the dashboard and WebSockets to Toro.</p>
		</section>
	{:else if section === 'integrations'}
		<div class="panel between">
			<div><h2>Email</h2><p class="muted">{info?.emailAccounts} connected accounts</p></div>
			<Button href={href('email','accounts')} variant="outline">Manage accounts</Button>
		</div>
		<section class="panel">
			<div class="between"><h2>MCP servers</h2>
				<Button variant="outline" disabled={busy} onclick={() => run(async () => { await api('/api/mcp/reload','POST',{}); await load(); })}><RefreshCw data-icon="inline-start" />Reload</Button>
			</div>
			{#each servers as server (server.name)}
				<details class="record"><summary>{server.name} · {server.transport} · {server.status} · {server.toolCount} tools</summary>
					{#if server.error}<p class="error">{server.error}</p>{/if}
					<div class="row mt-3">{#each server.tools as name (name)}<Button variant="secondary" size="sm" href={href('tools',name)}>{name}</Button>{/each}</div>
				</details>
			{:else}<p class="empty">No external servers connected.</p>{/each}
		</section>
		<section class="panel"><h2>OAuth clients</h2>
			{#each clients as client (client.clientId)}
				<div class="record between"><span>{client.clientName} · {client.activeTokens} active tokens</span>
					<Confirm label="Revoke" description={'Disconnect ' + client.clientName + ' and revoke its tokens?'} variant="destructive"
						confirm={() => run(async () => { await api('/api/oauth/clients/' + encodeURIComponent(client.clientId),'DELETE'); await load(); })} />
				</div>
			{:else}<p class="empty">No authorized clients.</p>{/each}
		</section>
	{:else if section === 'tools' || section === 'garmin'}
		{#if tool}
			<div><Button variant="ghost" href={href(section)}><ArrowLeft data-icon="inline-start" />{section === 'garmin' ? 'Garmin' : 'All tools'}</Button></div>
			<section class="panel stack">
				<h2>{tool.id}</h2><p class="muted">{tool.description}</p>
				<Field.Group>
					{#if advanced || !Object.keys(fields).length}
						<Field.Field><Field.Label for="args">JSON arguments</Field.Label><Textarea id="args" rows={6} bind:value={json} oninput={() => advanced = true} /></Field.Field>
					{:else}
						{#each Object.entries(fields) as [key,schema] (key)}
							{const type = $derived(typeOf(schema))}
							<Field.Field>
								<Field.Label for={'arg-'+key}>{key} {tool.schema.required?.includes(key) ? '*' : ''}</Field.Label>
								{#if schema.enum || type === 'boolean'}
									<select id={'arg-'+key} bind:value={inputs[key]}><option value="">Choose…</option>
										{#each schema.enum ?? ['true','false'] as option (option)}<option value={option}>{option}</option>{/each}
									</select>
								{:else if type === 'array' || type === 'object' || schema.anyOf}
									<Textarea id={'arg-'+key} placeholder={'JSON ' + (type ?? 'value')} bind:value={inputs[key]} />
								{:else}<Input id={'arg-'+key} placeholder={type || 'Value'} bind:value={inputs[key]} />{/if}
								{#if schema.description}<Field.Description>{schema.description}</Field.Description>{/if}
							</Field.Field>
						{/each}
					{/if}
				</Field.Group>
				<details><summary>Input schema</summary><pre>{JSON.stringify(tool.schema,null,2)}</pre></details>
				<div class="row">
					<Confirm label="Run tool" variant="default" disabled={busy} description={'Run ' + tool.id + ' with these arguments? This can change data or start work.'} confirm={invoke} />
					{#if Object.keys(fields).length}
						<Button variant="outline" onclick={toggleForm}>{advanced ? 'Show form':'Edit JSON'}</Button>
					{/if}
				</div>
			</section>
			{#if output}<section class="panel stack"><h2>Result</h2><pre>{output}</pre></section>{/if}
		{:else}
			<section class="panel stack">
				<div class="between"><h2>{results.length} available tools</h2><Input type="search" bind:value={query} class="max-w-80" aria-label="Search tools" placeholder="Search by name or purpose…" /></div>
				{#if section === 'tools'}
					<select class="max-w-72" aria-label="Tool category" bind:value={category}>
						<option value="">All categories</option>
						{#each categories as groupName (groupName)}<option value={groupName}>{groupName}</option>{/each}
					</select>
				{:else if !busy && !tools.length}
					<p class="notice">Connect Garmin on the Toro server to view health, training, sleep and activity tools.</p>
				{/if}
				{#key query + '/' + category}<Paged items={results} empty="No matching tools.">
					{#snippet row(t)}
						<a class="record block" href={href(section,t.id)}>
							<div class="row"><Wrench size={15}/>{#if section === 'garmin'}<strong>{humanize(t.id.replace(/^garmin_(get_|list_)?/,''))}</strong>{:else}<code>{t.id}</code><Badge variant="outline">{t.group}</Badge>{/if}</div>
							<p class="muted mt-2 line-clamp-2 text-sm">{t.description}</p>
						</a>
					{/snippet}
				</Paged>{/key}
			</section>
		{/if}
	{/if}
	{#if busy}<Spinner aria-label="Loading" />{/if}
</div>
