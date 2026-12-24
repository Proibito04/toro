<script lang="ts">
	import { CalendarClock, Mail, Play, Plus, X } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/native-select/index.js';
	import { library, type Builder } from './builder.svelte.js';
	import Issues from './Issues.svelte';
	import { describeFilter, describeTrigger, mailOperators, readSchedule, standard, weekdays, writeSchedule, type Schedule } from './schedule.js';
	import type { MailCondition, MailFilter, WorkflowTrigger } from './types.js';

	let { builder }: { builder: Builder } = $props();
	const id = $props.id();
	const kinds = [
		{ kind: 'manual', label: 'When I start it', Icon: Play },
		{ kind: 'cron', label: 'On a schedule', Icon: CalendarClock },
		{ kind: 'mail', label: 'When an email arrives', Icon: Mail }
	] as const;
	const zones = Intl.supportedValuesOf('timeZone');
	let trigger = $derived(builder.definition.trigger);
	let issues = $derived(builder.issues.filter(issue => issue.place.area === 'trigger'));
	/** Settings of the other kinds stay here, so trying one does not lose the previous choice. */
	const kept: Partial<Record<WorkflowTrigger['kind'], WorkflowTrigger>> = {};
	const set = (next: Partial<WorkflowTrigger>) => builder.change(definition => ({ ...definition, trigger: { ...definition.trigger, ...next } }));

	function choose(kind: WorkflowTrigger['kind']) {
		if (kind === trigger.kind) return;
		kept[trigger.kind] = trigger;
		const account = library.capabilities?.emailAccounts.find(item => item.listening)?.slug;
		builder.change(definition => ({
			...definition, trigger: kept[kind] ?? (kind === 'cron' ? { kind, expression: writeSchedule(standard), timezone: 'Europe/Rome', misfire: 'once' }
				: kind === 'mail' ? { kind, ...(account && { account }) } : { kind })
		}));
	}

	let custom = $state(false);
	let schedule = $derived(readSchedule(trigger.expression));
	let every = $derived(custom ? 'custom' : schedule.every);
	const pad = (n: number) => String(n).padStart(2, '0');
	const plan = (next: Partial<Schedule>) => set({ expression: writeSchedule({ ...schedule, ...next }) });
	function repeat(next: string) {
		custom = next === 'custom';
		if (!custom) plan({ ...(schedule.every === 'custom' && standard), every: next as Schedule['every'] });
	}
	function toggle(day: number) {
		const days = schedule.days.includes(day) ? schedule.days.filter(item => item !== day) : [...schedule.days, day];
		if (days.length) plan({ days });
	}

	type Rules = { join: 'and' | 'or'; items: MailCondition[] };
	function read(filter: MailFilter | undefined): Rules | undefined {
		if (!filter) return { join: 'and', items: [] };
		if ('field' in filter) return { join: 'and', items: [filter] };
		const join = 'and' in filter ? 'and' : 'or';
		const items = 'and' in filter ? filter.and : filter.or;
		return items.every((item): item is MailCondition => 'field' in item) ? { join, items } : undefined;
	}
	let rules = $derived(read(trigger.filter));
	function match({ join, items }: Rules) {
		builder.change(definition => {
			const { filter: _old, ...rest } = definition.trigger;
			const filter: MailFilter | undefined = items.length > 1 ? join === 'and' ? { and: items } : { or: items } : items[0];
			return { ...definition, trigger: { ...rest, ...(filter && { filter }) } };
		});
	}
	const update = (i: number, next: Partial<MailCondition>) => rules && match({ ...rules, items: rules.items.with(i, { ...rules.items[i], ...next }) });
</script>

<section class="stack" aria-labelledby={id + '-title'}>
	<h3 id={id + '-title'}>When to run</h3>
	<fieldset class="kinds">
		<legend class="sr-only">Trigger</legend>
		{#each kinds as { kind, label, Icon } (kind)}
			<label class={{ chosen: trigger.kind === kind }}>
				<input class="sr-only" type="radio" name={id + '-kind'} value={kind} checked={trigger.kind === kind} onchange={() => choose(kind)} />
				<Icon size={17} aria-hidden="true" />{label}
			</label>
		{/each}
	</fieldset>
	{#if trigger.kind === 'cron'}
		<div class="fields">
			<Field.Field>
				<Field.Label for={id + '-every'}>Repeat</Field.Label>
				<Select.Root id={id + '-every'} class="w-full" bind:value={() => every, repeat}>
					<Select.Option value="hour">Every hour</Select.Option>
					<Select.Option value="day">Every day</Select.Option>
					<Select.Option value="week">Every week</Select.Option>
					<Select.Option value="month">Every month</Select.Option>
					<Select.Option value="custom">Custom (cron)</Select.Option>
				</Select.Root>
			</Field.Field>
			{#if every === 'custom'}
				<Field.Field>
					<Field.Label for={id + '-cron'}>Cron expression</Field.Label>
					<Input id={id + '-cron'} class="font-mono" autocomplete="off" spellcheck={false} maxlength={128} aria-invalid={issues.length > 0 || undefined}
						bind:value={() => trigger.expression ?? '', expression => set({ expression })} />
					<Field.Description class="text-xs">Minute, hour, day of month, month, day of week</Field.Description>
				</Field.Field>
			{:else}
				{#if every === 'month'}
					<Field.Field>
						<Field.Label for={id + '-date'}>Day of the month</Field.Label>
						<Select.Root id={id + '-date'} class="w-full" bind:value={() => String(schedule.date), date => plan({ date: Number(date) })}>
							{#each { length: 31 }, i}<Select.Option value={String(i + 1)}>{i + 1}</Select.Option>{/each}
						</Select.Root>
						{#if schedule.date > 28}<Field.Description class="text-xs">Months without this day are skipped.</Field.Description>{/if}
					</Field.Field>
				{/if}
				<Field.Field>
					<Field.Label for={id + '-time'}>{every === 'hour' ? 'Minute' : 'Time'}</Field.Label>
					{#if every === 'hour'}
						<Input id={id + '-time'} type="number" min={0} max={59} bind:value={() => schedule.minute, minute => { if (Number(minute) >= 0 && Number(minute) < 60) plan({ minute: Number(minute) }); }} />
					{:else}
						<Input id={id + '-time'} type="time" required bind:value={() => pad(schedule.hour) + ':' + pad(schedule.minute), time => {
							const [hour, minute] = String(time).split(':').map(Number);
							if (Number.isInteger(hour) && Number.isInteger(minute)) plan({ hour, minute });
						}} />
					{/if}
				</Field.Field>
			{/if}
			{#if every === 'week'}
				<fieldset class="days wide">
					<legend>Days</legend>
					{#each [1, 2, 3, 4, 5, 6, 0] as day (day)}
						<label class={{ chosen: schedule.days.includes(day) }}>
							<input class="sr-only" type="checkbox" checked={schedule.days.includes(day)} onchange={event => { toggle(day); event.currentTarget.checked = schedule.days.includes(day); }} />
							<abbr title={weekdays[day]}>{weekdays[day].slice(0, 3)}</abbr>
						</label>
					{/each}
				</fieldset>
			{/if}
			<Field.Field>
				<Field.Label for={id + '-zone'}>Time zone</Field.Label>
				<Input id={id + '-zone'} list={id + '-zones'} autocomplete="off" maxlength={80} bind:value={() => trigger.timezone ?? 'Europe/Rome', timezone => set({ timezone })} />
				<datalist id={id + '-zones'}>{#each zones as zone (zone)}<option value={zone}></option>{/each}</datalist>
			</Field.Field>
			<Field.Field>
				<Field.Label for={id + '-missed'}>If Toro was offline</Field.Label>
				<Select.Root id={id + '-missed'} class="w-full" bind:value={() => trigger.misfire ?? 'once', misfire => set({ misfire: misfire === 'skip' ? 'skip' : 'once' })}>
					<Select.Option value="once">Run once when it is back</Select.Option>
					<Select.Option value="skip">Skip the missed run</Select.Option>
				</Select.Root>
			</Field.Field>
		</div>
	{:else if trigger.kind === 'mail'}
		{const accounts = $derived(library.capabilities?.emailAccounts ?? [])}
		<div class="fields">
			<Field.Field>
				<Field.Label for={id + '-account'}>Mailbox</Field.Label>
				<Select.Root id={id + '-account'} class="w-full" bind:value={() => trigger.account ?? '', account => set({ account: account || undefined })}>
					<Select.Option value="">Choose…</Select.Option>
					{#each accounts as { slug, displayName, listening } (slug)}<Select.Option value={slug}>{displayName || slug}{listening ? '' : ' (not watching for new email)'}</Select.Option>{/each}
					{#if trigger.account && !accounts.some(item => item.slug === trigger.account)}<Select.Option value={trigger.account}>{trigger.account} (unknown)</Select.Option>{/if}
				</Select.Root>
			</Field.Field>
		</div>
		<fieldset class="rules">
			<legend>Emails that start it</legend>
			{#if rules}
				{#if !rules.items.length}<p class="muted text-sm">Every new email. Add a condition to be more selective.</p>{/if}
				{#each rules.items as item, i (i)}
					{#if i}
						<Select.Root size="sm" class="w-20" aria-label="How to combine the conditions" bind:value={() => rules.join, join => match({ ...rules, join })}>
							<Select.Option value="and">and</Select.Option><Select.Option value="or">or</Select.Option>
						</Select.Root>
					{/if}
					<div class="rule" role="group" aria-label={'Email condition ' + (i + 1)}>
						<Select.Root aria-label="Email field" bind:value={() => item.field, field => update(i, { field })}>
							{#each [['from', 'Sender'], ['to', 'Recipient'], ['cc', 'Copy'], ['subject', 'Subject'], ['body', 'Text']] as [field, name] (field)}<Select.Option value={field}>{name}</Select.Option>{/each}
						</Select.Root>
						<Select.Root aria-label="Comparison" bind:value={() => item.op, op => update(i, { op })}>
							{#each Object.entries(mailOperators) as [op, name] (op)}<Select.Option value={op}>{name}</Select.Option>{/each}
						</Select.Root>
						<Input class="h-8 w-40 grow" aria-label="Text to match" maxlength={200} autocomplete="off"
							placeholder={['from', 'to', 'cc'].includes(item.field) && ['is', 'is_not'].includes(item.op) ? 'name@example.com or @example.com' : ''}
							bind:value={() => item.value, value => update(i, { value: String(value) })} />
						<Button variant="ghost" size="icon-sm" aria-label={'Remove email condition ' + (i + 1)} onclick={() => match({ ...rules, items: rules.items.toSpliced(i, 1) })}><X /></Button>
					</div>
				{/each}
				<div><Button variant="ghost" size="sm" disabled={rules.items.length >= 20}
					onclick={() => match({ ...rules, items: [...rules.items, { field: 'subject', op: 'contains', value: '' }] })}><Plus data-icon="inline-start" />Add condition</Button></div>
			{:else if trigger.filter}
				<p class="text-sm">{describeFilter(trigger.filter)}</p>
				<p class="muted text-sm">This filter has nested groups. Edit it in Advanced JSON.</p>
			{/if}
		</fieldset>
	{/if}
	{#if trigger.kind === 'cron'}<p class="summary">{describeTrigger(trigger)}</p>{/if}
	<Issues {issues} />
</section>

<style>
	section { gap: .85rem; }
	fieldset { min-width: 0; }
	legend { font-size: .875rem; font-weight: 500; margin-bottom: .5rem; }
	.kinds { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10.5rem), 1fr)); gap: .5rem; }
	.kinds label, .days label { display: flex; align-items: center; gap: .5rem; padding: .6rem .75rem; border: 1px solid var(--input); border-radius: var(--radius); font-size: .875rem; font-weight: 500; cursor: pointer; }
	.chosen { background: var(--secondary); color: var(--secondary-foreground); border-color: var(--ring) !important; }
	label:has(:focus-visible) { outline: 2px solid var(--ring); outline-offset: 2px; }
	.days { display: flex; flex-wrap: wrap; gap: .35rem; }
	.days legend { float: left; width: 100%; }
	.days label { padding: .4rem .65rem; font-size: .82rem; }
	abbr { text-decoration: none; }
	.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: 1rem; align-items: start; }
	.wide { grid-column: 1 / -1; }
	.rules { display: grid; gap: .5rem; }
	.rule { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; }
	.summary { font-size: .85rem; color: var(--muted-foreground); }
</style>
