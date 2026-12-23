<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowDown, ArrowUp, Expand, Keyboard, RefreshCw, X } from '@lucide/svelte';
	import { Button } from '../components/ui/button/index.js';
	import { Spinner } from '../components/ui/spinner/index.js';
	import { Badge } from '../components/ui/badge/index.js';
	import { api, message } from '../api.js';
	import { supervision } from '../data.svelte.js';
	import type { ScreenMode, Movement } from './types.js';

	let { id, revision, origin, mode, recording, teach, close, refresh }: {
		id:string; revision:number; origin:string; mode:ScreenMode; recording:boolean;
		teach: (input: Movement) => Promise<void>; close: () => void; refresh: () => void;
	} = $props();
	let canvas: HTMLCanvasElement;
	let stage: HTMLDivElement;
	let keyboard: HTMLInputElement;
	let connected = $state(false);
	let error = $state('');
	let retrying = $state(false);
	let interactive = $derived(connected && (mode === 'teach' ? recording : mode !== 'watch'));
	let socket: WebSocket | undefined;
	let last: Blob | undefined;
	let drawing = false;
	let generation = 0;
	let opening: string | undefined;
	let retries = 0;
	let timer: ReturnType<typeof setTimeout>;
	const labels = { login:'Portal sign-in', task:'Private handoff', teach:'Teaching', control:'You have control', watch:'Watch only' };
	const reasons: Record<number,string> = {
		4000:'The page was opened elsewhere.', 4001:'This page is no longer available.', 4002:'Viewing permission expired.',
		4003:'A different account signed in.', 4004:'The browser closed.', 4005:'Sign in again.',
		4006:'The site address changed. Review it before reopening.', 4007:'The session ended.',
		4008:'Watching stopped because this page contains sensitive fields.'
	};
	function clear() {
		connected = false;
		last = undefined;
		canvas.width = canvas.height = 0;
		keyboard.value = '';
	}
	function disconnect() {
		generation++;
		clearTimeout(timer);
		clearTimeout(motionTimer);
		pending = undefined;
		moving = false;
		touch = undefined;
		socket?.close();
		socket = undefined;
		clear();
	}
	// Decode at most one frame at a time. Skip stale frames if the tab cannot keep up.
	async function draw() {
		if (drawing) return;
		drawing = true;
		while (last) {
			const frame = last;
			const ticket = generation;
			last = undefined;
			try {
				const image = await createImageBitmap(frame);
				if (generation === ticket && socket?.readyState === WebSocket.OPEN) {
					if (canvas.width !== image.width || canvas.height !== image.height) {
						canvas.width = image.width;
						canvas.height = image.height;
					}
					canvas.getContext('2d')?.drawImage(image, 0, 0);
					connected = true;
					retries = 0;
				}
				image.close();
			} catch { /* A damaged frame can be replaced by the next one. */ }
		}
		drawing = false;
	}
	async function connect() {
		disconnect();
		const ticket = generation;
		error = '';
		retrying = false;
		const run = encodeURIComponent(id);
		try {
			const login = mode === 'login';
			const handoff = mode === 'task';
			const endpoint = login ? '/accessi/api/requests/' + run + '/open'
				: handoff ? '/api/browser-tasks/' + run + '/screen' : supervision + '/' + run + '/view';
			const body = login ? {origin, opening} : handoff ? {origin, revision} : {mode: mode === 'control' ? 'control' : 'watch', revision};
			const grant = await api<{grant:string; opening?:string; resumed?:boolean; origin?:string}>(endpoint, 'POST', body);
			if (ticket !== generation) return;
			if (grant.resumed) { close(); refresh(); return; }
			if (grant.origin && grant.origin !== origin) throw new Error('Review the changed site address before opening.');
			opening = grant.opening;
			const path = login ? '/accessi/viewer' : handoff ? '/api/browser-tasks/screen' : '/attivita/viewer';
			const ws = socket = new WebSocket('wss://' + location.host + path);
			ws.onopen = () => {
				if (ticket !== generation) return ws.close();
				ws.send(JSON.stringify(login || handoff ? {runId:id, opening, grant:grant.grant} : {run:id, grant:grant.grant}));
			};
			ws.onmessage = ({ data }) => {
				if (ticket !== generation || !(data instanceof Blob)) return;
				last = data;
				void draw();
			};
			ws.onclose = ({ code }) => {
				if (ticket !== generation) return;
				clear();
				refresh();
				if (code === 1000) { close(); return; }
				if (code === 1006 && retries < 4 && !handoff) {
					retrying = true;
					timer = setTimeout(connect, 1000 * 2 ** retries++);
				} else error = reasons[code] || 'Unable to display this browser. Check the run and reconnect.';
			};
		} catch (e) {
			if (ticket === generation) { error = message(e); refresh(); }
		}
	}
	function send(event: object) {
		if (interactive && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
	}
	let motionTimer: ReturnType<typeof setTimeout>;
	let pending: Movement | undefined;
	let moving = false;
	async function flush() {
		const ticket = generation;
		const next = pending;
		pending = undefined;
		if (next && interactive) {
			if (mode === 'teach') await teach(next);
			else send({ type:next.action, ...('dy' in next ? {dy:next.dy} : {x:next.x,y:next.y}) });
		}
		if (ticket !== generation) return;
		moving = false;
		if (pending) queue(pending);
	}
	function queue(input:Movement) {
		if (!interactive) return;
		pending = input;
		if (moving) return;
		moving = true;
		motionTimer = setTimeout(flush, 67);
	}
	let touch: {id:number; y:number; dragged:boolean} | undefined;
	function move(event: PointerEvent) {
		if (event.pointerType === 'mouse') { pointer(event,'move'); return; }
		if (!touch || event.pointerId !== touch.id) return;
		const dy = touch.y - event.clientY;
		if (!touch.dragged && Math.abs(dy) < 6) return;
		touch.dragged = true;
		touch.y = event.clientY;
		scroll(dy * canvas.height / canvas.getBoundingClientRect().height);
	}
	function pointer(event: MouseEvent, action: 'move'|'tap') {
		if (!interactive) return;
		const box = canvas.getBoundingClientRect();
		const x = Math.min(1,Math.max(0,(event.clientX - box.left) / box.width));
		const y = Math.min(1,Math.max(0,(event.clientY - box.top) / box.height));
		if (action === 'move') { queue({action,x,y}); return; }
		canvas.focus({preventScroll:true});
		pending = undefined;
		if (mode === 'teach') void teach({action,x,y});
		else send({type:action,x,y});
	}
	function scroll(dy:number) {
		if (!interactive) return;
		const offset = pending && 'dy' in pending ? pending.dy : 0;
		queue({action:'scroll',dy:Math.max(-800,Math.min(800,Math.round(dy + offset)))});
	}
	function key(event:KeyboardEvent) {
		if (!interactive || mode === 'teach' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
		if (event.key === 'Escape') { (event.target as HTMLElement).blur(); return; }
		if (['Enter','Tab','Backspace','ArrowUp','ArrowDown'].includes(event.key)) {
			event.preventDefault();
			send({type:'key',key:event.key});
		} else if (event.target === canvas && Array.from(event.key).length === 1) {
			event.preventDefault();
			send({type:'text',text:event.key});
		}
	}
	onMount(() => {
		void connect();
		const hide = () => {
			if (document.hidden) {
				disconnect();
				close();
			}
		};
		document.addEventListener('visibilitychange',hide);
		const wheel = (event: WheelEvent) => {
			if (!interactive) return;
			event.preventDefault();
			scroll(event.deltaY * (event.deltaMode ? 30 : 1));
		};
		canvas.addEventListener('wheel',wheel,{passive:false});
		return () => {
			document.removeEventListener('visibilitychange',hide);
			canvas.removeEventListener('wheel',wheel);
			disconnect();
		};
	});
</script>

<div class="viewer" bind:this={stage}>
	<div class="bar between">
		<div class="row"><Badge variant="secondary">{labels[mode]}</Badge><span class="address">{origin}</span></div>
		<div class="row">
			{#if interactive}
				{#if mode !== 'teach'}<Button size="icon-sm" variant="outline" aria-label="Show keyboard" onclick={() => keyboard.focus()}><Keyboard /></Button>{/if}
				<Button size="icon-sm" variant="outline" aria-label="Scroll up" onclick={() => scroll(-400)}><ArrowUp /></Button>
				<Button size="icon-sm" variant="outline" aria-label="Scroll down" onclick={() => scroll(400)}><ArrowDown /></Button>
			{/if}
			{#if document.fullscreenEnabled}
				<Button size="icon-sm" variant="outline" aria-label="Toggle fullscreen" onclick={() => document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen()}><Expand /></Button>
			{/if}
			<Button size="icon-sm" variant="outline" aria-label="Close browser view" onclick={close}><X /></Button>
		</div>
	</div>
	<div class="screen">
		<canvas bind:this={canvas} aria-label="Remote browser" width="0" height="0"
			tabindex={interactive ? 0 : -1} class={{interactive}} onkeydown={key}
			onpointerdown={e => { touch = e.pointerType === 'mouse' ? undefined : {id:e.pointerId,y:e.clientY,dragged:false}; }}
			onpointermove={move} onpointercancel={() => touch = undefined}
			onclick={e => { if (!touch?.dragged) pointer(e,'tap'); touch = undefined; }}></canvas>
		<input class="sr-only" type="password" aria-label="Remote keyboard" tabindex="-1" autocomplete="off" bind:this={keyboard}
			onkeydown={key} oninput={() => {
				if (mode !== 'teach' && keyboard.value && keyboard.value.length <= 64) send({type:'text',text:keyboard.value});
				keyboard.value = '';
			}} onpaste={e => e.preventDefault()} />
		{#if !connected}
			<div class="wait" role="status">
				{#if error}
					<p>{error}</p>
					<Button variant="outline" onclick={() => { retries = 0; void connect(); }}><RefreshCw data-icon="inline-start" />Reconnect</Button>
				{:else}
					<Spinner />{retrying ? 'Reconnecting…' : 'Opening browser…'}
				{/if}
			</div>
		{/if}
	</div>
</div>

<style>
	.viewer { border: 1px solid var(--border); overflow: hidden; border-radius: .8rem; background: var(--card); display: flex; flex-direction: column; min-width: 0; }
	.bar { padding: .65rem .85rem; }
	.address { font: .75rem 'DM Mono'; overflow-wrap: anywhere; }
	.screen { background: #10251e; min-height: 15rem; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; flex: 1; position: relative; }
	canvas { max-width: 100%; max-height: 75dvh; display: block; outline-offset: -2px; }
	canvas.interactive { cursor: crosshair; touch-action: pinch-zoom; }
	:fullscreen canvas { max-height: calc(100dvh - 5rem); }
	.wait { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: .8rem; flex-direction: column; padding: 1rem; text-align: center; color: var(--carta); }
	.wait :global(button) { color: var(--foreground); }
</style>
