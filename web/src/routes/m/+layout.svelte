<!-- Each page provides its own scroll containers. The corpus load must never
     gate rendering, so capture comes up whatever the server does. -->
<script lang="ts">
	import { onMount } from 'svelte';

	import { dropRejection, surfaceError } from '$lib/app/errors';
	import { warmHyphens } from '$lib/app/editor-chunk';
	import { warmMobileEditor } from '$lib/app/mobile-editor-chunk';
	import { track } from '$lib/auth/session.svelte';
	import { ENCRYPTION } from '$lib/keys/state.svelte';
	import { warmDocs } from '$lib/notes/docs-chunk';
	import { refetchWhileCached } from '$lib/notes/offline-copy';
	import { notes } from '$lib/notes/store.svelte';
	import { deliverSaves, saves } from '$lib/notes/saves';
	import { holdUndelivered, holdUnsynced } from '$lib/notes/undelivered';

	import { pinShell } from '$lib/mobile/keyboard';
	import Notice from '$lib/mobile/Notice.svelte';
	import OfflineStrip from '$lib/mobile/OfflineStrip.svelte';
	import Rail from '$lib/mobile/Rail.svelte';
	import { search } from '$lib/mobile/search.svelte';
	import SearchBar from '$lib/mobile/SearchBar.svelte';
	import { openSettings, shell } from '$lib/mobile/shell.svelte';
	import type { ShellFacts } from '$lib/report/reporting.svelte';
	import Reporter from '$lib/report/Reporter.svelte';

	let { children } = $props();

	const facts = (): ShellFacts => ({
		shell: 'phone',
		editing: shell.editing,
		keyboard: shell.keys,
		settings: shell.settings,
		search: search.open
	});

	type Strip = typeof import('$lib/keys/KeyStrip.svelte').default;
	let KeyStrip = $state.raw<Strip | null>(null);
	onMount(() => {
		if (!ENCRYPTION) return;
		void import('$lib/keys/KeyStrip.svelte').then(
			(m) => (KeyStrip = m.default),
			dropRejection('the strip; the next load mounts it')
		);
	});
	const asked = () =>
		void import('$lib/keys/ask').then((m) => m.readAsks(), dropRejection('the next frame reads'));

	let Sheet = $state<typeof import('$lib/mobile/SettingsSheet.svelte').default | null>(null);
	$effect(() => {
		if (!shell.settings || Sheet) return;
		void import('$lib/mobile/SettingsSheet.svelte').then(
			(m) => (Sheet = m.default),
			surfaceError('Settings did not load.')
		);
	});

	onMount(() => {
		const load = () => {
			if (!notes.loaded)
				void notes.load().then(() => {
					void holdUndelivered();
					saves.deliver();
				});
		};
		load();
		warmDocs();
		warmMobileEditor();
		warmHyphens();
		// iOS evicts IndexedDB, and with it y-indexeddb, for a non-persistent
		// origin. Nothing may wait on the result; Safari may decline.
		void navigator.storage?.persist?.();
		// After a reload nothing else opens an unconfirmed capture's doc, and
		// the doc's socket is what delivers the capture.
		void holdUndelivered();
		// A backgrounded app's socket dies, so the corpus is also refreshed when
		// the app is visible again. A bfcache restore fires pageshow but no
		// visibilitychange.
		const unfollow = notes.follow(ENCRYPTION ? asked : undefined);
		const refresh = () => {
			if (document.visibilityState === 'visible' && notes.loaded)
				void notes.refresh().then(holdUndelivered);
		};
		const restored = (e: PageTransitionEvent) => {
			if (e.persisted) refresh();
		};
		document.addEventListener('visibilitychange', refresh);
		window.addEventListener('pageshow', restored);
		const stopRefetch = refetchWhileCached(refresh);
		const stopHolding = holdUnsynced();
		const untrack = track({ pending: () => false, retry: load });
		const untrackStored = deliverSaves();
		return () => {
			unfollow();
			document.removeEventListener('visibilitychange', refresh);
			window.removeEventListener('pageshow', restored);
			stopRefetch();
			untrack();
			untrackStored();
			stopHolding();
		};
	});
</script>

<svelte:head><title>Ash Twin</title></svelte:head>

<div class="m" use:pinShell>
	{#if KeyStrip}
		<KeyStrip open={() => openSettings('account')} />
	{/if}
	<main>
		{@render children()}
		<Notice />
	</main>
	<OfflineStrip />
	<SearchBar />
	{#if !shell.editing && !shell.keys && !search.open}
		<Rail />
	{/if}
	{#if Sheet}
		<Sheet />
	{/if}
</div>
<!-- not in .m, which a transform can make the containing block -->
<Reporter {facts} />

<style>
	.m {
		position: fixed;
		inset: 0;
		display: flex;
		flex-direction: column;
		font-family: var(--sans);
		background: var(--ground);
		color: var(--ink);
	}
	/* main is the containing block the mobile Notice is positioned against */
	main {
		position: relative;
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
</style>
