<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { ArrowLeft, ArrowRight } from '@lucide/svelte';
	import { api, go } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Feedback from './Feedback.svelte';
	import { Request, automationsPath, title } from './shared.svelte';
	import type { Automation, Trigger } from './definitions';

	let { existing, cancel, saved, bill = false }: {
		existing?: Automation; cancel: () => void; saved?: () => void; bill?: boolean;
	} = $props();
	const initial = untrack(() => existing);
	const trigger = initial?.trigger;
	const params = initial?.parameters;
	const request = new Request();
	let name = $state(initial?.name ?? '');
	let handler = $state(initial?.handler ?? (untrack(() => bill) ? 'bill' : 'heartbeat'));
	let mode = $state(initial?.mode ?? 'preview');
	let kind = $state(trigger?.kind ?? 'manual');
	let expression = $state(trigger?.expression ?? '0 9 1 * *');
	let timezone = $state(trigger?.timezone ?? 'Europe/Rome');
	let misfire = $state(trigger?.misfire ?? 'once');
	let provider = $state(params?.provider ?? 'fixture');
	let account = $state(params?.account ?? 'DEMO-001');
	let recipient = $state(params?.recipient ?? '390000000001@s.whatsapp.net');
	let share = $state((params?.shareBps ?? 5000) / 100);
	let mailbox = $state(trigger?.account ?? '');
	let mailboxes = $state.raw<{ slug: string }[]>([]);
	let filterType = $state(trigger?.filter ? 'advanced' : 'all');
	let field = $state('from');
	let operator = $state('is');
	let value = $state('');
	let advanced = $state(JSON.stringify(trigger?.filter ?? {
		and: [{ field: 'from', op: 'is', value: '@example.test' }, { field: 'subject', op: 'contains', value: 'Invoice' }]
	}, null, 2));
	onMount(() => {
		void api<{ slug: string }[]>('/api/email/accounts').then(list => mailboxes = list).catch(() => {});
	});

	function filter() {
		if (filterType === 'all') return undefined;
		if (filterType === 'simple') return { field, op: operator, value: value.trim() };
		try {
			const object = JSON.parse(advanced);
			if (object && !Array.isArray(object) && typeof object === 'object') return object;
		} catch { /* Report a helpful error without exposing any filter values. */ }
		throw new Error('Enter a JSON object for the advanced filter.');
	}

	const save = () => request.run(async () => {
		const trigger: Trigger = kind === 'manual' ? { kind }
			: kind === 'cron' ? { kind, expression, timezone, misfire }
			: kind === 'email' ? { kind, account: mailbox.trim(), provider }
			: { kind, account: mailbox.trim(), filter: filter() };
		const definition = {
			name: name.trim(), handler, version: 1, mode, trigger,
			parameters: handler === 'bill' ? { provider, account: account.trim(), recipient: recipient.trim(), shareBps: Math.round(share * 100) } : {}
		};
		if (initial) {
			await api(automationsPath + '/' + encodeURIComponent(initial.id), 'PATCH', { revision: initial.revision, definition });
			saved?.();
		} else {
			const result = await api<Automation>(automationsPath, 'POST', definition);
			go('automations', result.id);
		}
	});
</script>

<div class="stack">
	<div><Button variant="ghost" onclick={cancel} disabled={request.busy}><ArrowLeft data-icon="inline-start" /> Back</Button></div>
	<form class="panel stack" onsubmit={e => { e.preventDefault(); void save(); }}>
		<h2>{initial ? 'Edit automation' : 'New automation'}</h2>
		<Field.Group>
			<Field.Field>
				<Field.Label for="a-name">Name</Field.Label>
				<Input id="a-name" required maxlength={80} bind:value={name} placeholder={handler === 'bill' ? 'Monthly bill download' : 'Weekly system check'} />
			</Field.Field>
			<div class="grid-two">
				<Field.Field>
					<Field.Label for="a-handler">Action</Field.Label>
					<Select.Root id="a-handler" bind:value={handler} onchange={() => {
						if (kind === 'email' || kind === 'mail') kind = 'manual';
					}}>
						<Select.Option value="heartbeat">Heartbeat</Select.Option>
						<Select.Option value="bill">Bill download</Select.Option>
					</Select.Root>
					<Field.Description>{handler === 'bill' ? 'Retrieve the bill and prepare a share for review.' : 'Check that Toro can run a job.'}</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="a-mode">Execution mode</Field.Label>
					<Select.Root id="a-mode" bind:value={mode}>
						<Select.Option value="preview">Preview</Select.Option>
						<Select.Option value="live">Live</Select.Option>
					</Select.Root>
					<Field.Description>{mode === 'live' ? 'Enable this revision after review to run it.' : 'Test without taking external actions.'}</Field.Description>
				</Field.Field>
			</div>
			{#if handler === 'bill'}
				<Field.Set>
					<Field.Legend>Bill details</Field.Legend>
					<Field.Description>The installed portal is a demo. Keep the synthetic recipient and leave WhatsApp disconnected while testing.</Field.Description>
					<div class="grid-two">
						<Field.Field>
							<Field.Label for="a-provider">Provider</Field.Label>
							<Input id="a-provider" required maxlength={64} bind:value={provider} pattern="[a-z0-9][a-z0-9\-]*" />
						</Field.Field>
						<Field.Field>
							<Field.Label for="a-account">Customer ID</Field.Label>
							<Input id="a-account" required maxlength={64} bind:value={account} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="a-recipient">WhatsApp recipient ID</Field.Label>
							<Input id="a-recipient" required bind:value={recipient} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="a-share">Recipient share (%)</Field.Label>
							<Input id="a-share" type="number" required min={0.01} max={100} step={0.01} bind:value={share} />
						</Field.Field>
					</div>
				</Field.Set>
			{/if}
			<Field.Field>
				<Field.Label for="a-trigger">When to run</Field.Label>
				<Select.Root id="a-trigger" bind:value={kind}>
					<Select.Option value="manual">On demand</Select.Option>
					<Select.Option value="cron">Schedule</Select.Option>
					{#if handler === 'bill'}
						<Select.Option value="email">Bill email</Select.Option>
					{:else}
						<Select.Option value="mail">Incoming email</Select.Option>
					{/if}
				</Select.Root>
			</Field.Field>
			{#if kind === 'cron'}
				<div class="grid-two">
					<Field.Field>
						<Field.Label for="a-cron">Cron expression</Field.Label>
						<Input id="a-cron" required maxlength={120} list="a-schedules" bind:value={expression} />
						<datalist id="a-schedules">
							<option value="0 9 * * *">Daily at 09:00</option>
							<option value="0 9 * * 1">Mondays at 09:00</option>
							<option value="0 9 1 * *">First day of the month at 09:00</option>
						</datalist>
						<Field.Description>Minute, hour, day of month, month, day of week</Field.Description>
					</Field.Field>
					<Field.Field>
						<Field.Label for="a-zone">Time zone</Field.Label>
						<Input id="a-zone" required maxlength={64} bind:value={timezone} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="a-misfire">After a missed run</Field.Label>
						<Select.Root id="a-misfire" bind:value={misfire}>
							<Select.Option value="once">Run once</Select.Option>
							<Select.Option value="skip">Skip</Select.Option>
						</Select.Root>
					</Field.Field>
				</div>
			{:else if kind === 'mail' || kind === 'email'}
				<Field.Field>
					<Field.Label for="a-inbox">Mailbox slug</Field.Label>
					<Input id="a-inbox" required list="a-mailboxes" maxlength={80} bind:value={mailbox} placeholder="home" />
					<datalist id="a-mailboxes">
						{#each mailboxes as item (item.slug)}<option value={item.slug}></option>{/each}
					</datalist>
					<Field.Description>Choose a mailbox with the email listener enabled.</Field.Description>
				</Field.Field>
				{#if kind === 'mail'}
					<Field.Field>
						<Field.Label for="a-filter">Match incoming messages</Field.Label>
						<Select.Root id="a-filter" bind:value={filterType}>
							<Select.Option value="all">All messages</Select.Option>
							<Select.Option value="simple">One condition</Select.Option>
							<Select.Option value="advanced">Advanced filter (JSON)</Select.Option>
						</Select.Root>
					</Field.Field>
					{#if filterType === 'simple'}
						<div class="a-filters">
							<Select.Root aria-label="Email field" bind:value={field}>
								{#each ['from', 'to', 'cc', 'subject', 'body'] as name (name)}
									<Select.Option value={name}>{title(name)}</Select.Option>
								{/each}
							</Select.Root>
							<Select.Root aria-label="Comparison" bind:value={operator}>
								{#each ['is', 'is_not', 'contains', 'not_contains', 'starts_with', 'ends_with'] as op (op)}
									<Select.Option value={op}>{title(op)}</Select.Option>
								{/each}
							</Select.Root>
							<Input aria-label="Match value" required maxlength={200} bind:value={value} />
						</div>
					{:else if filterType === 'advanced'}
						<Field.Field>
							<Field.Label for="a-advanced">Filter rules</Field.Label>
							<Textarea id="a-advanced" rows={6} required bind:value={advanced} />
							<Field.Description>Combine conditions with “and” or “or” in up to two nested groups.</Field.Description>
						</Field.Field>
					{/if}
				{/if}
			{/if}
			<p class="muted text-sm">Saving pauses this automation. Review the saved revision before enabling it.</p>
			{#if request.error}<Feedback state={request} />{/if}
			<div><Button type="submit" disabled={request.busy}>Save and review <ArrowRight data-icon="inline-end" /></Button></div>
		</Field.Group>
	</form>
</div>
