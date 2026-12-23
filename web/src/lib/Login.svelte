<script lang="ts">
	import { ArrowRight, Eye, EyeOff, KeyRound, LockKeyhole } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { api, message, sessionPath } from './api.js';
	let { unlock, notice }: { unlock: (expiresAt: number) => void; notice: string } = $props();
	let secret = $state('');
	let visible = $state(false);
	let busy = $state(false);
	let error = $state('');
	async function signIn(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !secret.trim()) return;
		busy = true;
		error = '';
		try {
			const result = await api<{expiresAt: number}>(sessionPath, 'POST', undefined, {Authorization: 'Bearer ' + secret.trim()});
			unlock(result.expiresAt);
		} catch (e) {
			error = message(e);
		} finally {
			secret = '';
			visible = busy = false;
		}
	}
</script>

<main class="signin">
	<div class="cover">
		<div class="signature"><img src="/brand/eb-Bianco.svg" alt="Edoardo Balzano" /><span></span>Toro</div>
		<svg class="linework" viewBox="0 0 640 800" fill="none" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
			{#each Array(48) as _, i (i)}
				<path d={'M ' + (560 + 10*i) + ' -40 L ' + (319 + 10*i) + ' 454 C ' + (204 + 10*i) + ' 690 ' + (-109 + 12*i) + ' 570 ' + (-175 + 12*i) + ' 940'}
					stroke={i === 17 ? 'var(--ottone)' : 'var(--salvia)'} stroke-width={i === 17 ? 1.8 : 1} opacity={i === 17 ? 1 : .12 + .25 * Math.sin(i / 48 * Math.PI)} />
			{/each}
		</svg>
		<div class="owner"><img src="/brand/Firma-Bianco.svg" alt="Edoardo Balzano" /></div>
	</div>
	<section>
		<form onsubmit={signIn}>
			<div class="key"><KeyRound size={23} /></div>
			<h1>Sign in to Toro</h1>
			<p class="muted">{notice || 'Enter your secret key to open your workspace.'}</p>
			<Field.Group>
				<Field.Field data-invalid={error ? true : undefined}>
					<Field.Label for="secret">Secret key</Field.Label>
					<div class="entry">
						<Input id="secret" class="h-12 pr-12" type={visible ? 'text' : 'password'} bind:value={secret}
							aria-invalid={!!error} required autocomplete="current-password" spellcheck={false} autocapitalize="off" placeholder="Enter your key" />
						<Button variant="ghost" size="icon" aria-label={visible ? 'Hide key' : 'Show key'} onclick={() => visible = !visible}>
							{#if visible}<EyeOff />{:else}<Eye />{/if}
						</Button>
					</div>
					{#if error}<Field.Error role="alert">{error}</Field.Error>{/if}
				</Field.Field>
				<Button type="submit" size="lg" disabled={busy || !secret.trim()}>
					{#if busy}<Spinner data-icon="inline-start" /> Signing in…{:else}Sign in <ArrowRight data-icon="inline-end" />{/if}
				</Button>
			</Field.Group>
			<small class="row muted"><LockKeyhole size={13} /> Private workspace</small>
		</form>
	</section>
</main>

<style>
	.signin { min-height: 100dvh; display: grid; grid-template-columns: minmax(0, .9fr) minmax(0, 1fr); background: var(--carta); color: var(--bosco); }
	.cover { isolation: isolate; position: relative; overflow: hidden; display: flex; flex-direction: column; justify-content: space-between; padding: clamp(2.2rem, 5vw, 6rem); color: white; background: var(--bosco); }
	.linework { position: absolute; width: 100%; height: 100%; inset: 0; z-index: -1; mask-image: linear-gradient(black 74%, transparent 93%); }
	.signature { display: flex; align-items: center; gap: 1.35rem; font: 600 2.15rem/1 Manrope, sans-serif; letter-spacing: -.055em; }
	.signature span { width: 1px; height: 1em; background: var(--ottone); }
	.signature img { width: 3.2rem; }
	.owner img { width: 11rem; }
	section { display: grid; place-items: center; padding: 2rem; }
	form { width: min(100%, 23rem); }
	.key { display: grid; place-items: center; background: #dce5d8; border-radius: .8rem; width: 3.25rem; height: 3.25rem; margin-bottom: 1.7rem; }
	h1 { font-size: 2.35rem; letter-spacing: -.05em; }
	p { margin: .6rem 0 2.25rem; }
	.entry { position: relative; }
	.entry :global(button) { position: absolute; right: .4rem; top: .38rem; }
	.entry :global(input) { background: #fffdf8; border-color: #b6c4b9; }
	small { margin-top: 1.7rem; font-size: .79rem; justify-content: center; }
	@media(max-width: 760px) {
		.signin { grid-template-columns: 1fr; grid-template-rows: 7rem 1fr; }
		.cover { padding: 1.8rem; justify-content: center; }
		.signature { font-size: 1.65rem; gap: 1rem; }
		.signature img { width: 2.45rem; }
		.owner { display: none; }
		section { align-items: start; padding: clamp(2.5rem, 9vh, 6rem) 1.6rem; }
	}
</style>
