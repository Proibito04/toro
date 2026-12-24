<script lang="ts">
	import { onMount } from 'svelte';
	import { api, beginSession, href, message, sessionPath } from '#lib/api.js';
	import Login from '#lib/Login.svelte';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import Dashboard from '#lib/Dashboard.svelte';
	import { forgetBuilders } from '#lib/automation/builder/builder.svelte.js';
	let expiresAt = $state(0);
	let checking = $state(true);
	let notice = $state('');
	let expiry: ReturnType<typeof setTimeout>;
	let sessionEvents: BroadcastChannel | undefined;
	const expire = () => {
		clearTimeout(expiry);
		forgetBuilders();
		expiresAt = 0;
		notice = 'Your session ended. Enter your key to continue.';
		document.documentElement.classList.remove('dark');
	};
	function scheduleExpiry() {
		clearTimeout(expiry);
		if (!expiresAt) return;
		const remaining = expiresAt - Date.now();
		if (remaining <= 0) return expire();
		// Browser timers overflow after about 24.9 days. Recheck the absolute deadline daily.
		expiry = setTimeout(scheduleExpiry, Math.min(remaining, 86_400_000));
	}
	function unlock(deadline: number) {
		beginSession();
		expiresAt = deadline;
		notice = '';
		scheduleExpiry();
	}
	async function signOut() {
		await api(sessionPath, 'DELETE');
		sessionEvents?.postMessage('logout');
		expire();
		notice = '';
		location.hash = href('overview');
	}
	onMount(() => {
		const legacy: Record<string, string> = { '/attivita': 'runs', '/accessi': 'runs', '/richieste': 'tasks', '/procedure': 'procedures' };
		if (legacy[location.pathname]) {
			const id = location.hash.slice(1);
			location.replace('/' + href(legacy[location.pathname], /^[\w-]+$/.test(id) ? id : undefined));
			return;
		}
		window.addEventListener('toro:expired', expire);
		document.addEventListener('visibilitychange', scheduleExpiry);
		if ('BroadcastChannel' in window) {
			sessionEvents = new BroadcastChannel('toro-dashboard');
			sessionEvents.onmessage = e => { if (e.data === 'logout') expire(); };
		}
		api<{signedIn: boolean; expiresAt: number}>(sessionPath)
			.then(s => { if (s.signedIn) unlock(s.expiresAt); })
			.catch(e => notice = message(e))
			.finally(() => checking = false);
		return () => {
			clearTimeout(expiry);
			sessionEvents?.close();
			window.removeEventListener('toro:expired', expire);
			document.removeEventListener('visibilitychange', scheduleExpiry);
		};
	});
</script>

<svelte:head><title>{expiresAt || checking ? "Toro" : "Sign in · Toro"}</title></svelte:head>
{#if checking}
	<div class="grid min-h-dvh place-items-center"><Spinner aria-label="Opening Toro" /></div>
{:else if expiresAt}
	<Dashboard {signOut} {expiresAt} />
{:else}
	<Login {unlock} {notice} />
{/if}
