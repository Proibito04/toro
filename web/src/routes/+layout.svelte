<script lang="ts">
	import './layout.css';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import type { LayoutProps } from './$types';
	let { children }: LayoutProps = $props();
</script>

<svelte:head>
	<link rel="icon" href="/brand/favicon.svg" />
	<meta name="theme-color" content="#062f24" />
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>
<Tooltip.Provider>{@render children()}</Tooltip.Provider>
