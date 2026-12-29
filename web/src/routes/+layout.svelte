<script lang="ts">
	import './layout.css';
	import '$lib/styles/fonts.css';
	import '$lib/styles/tokens.css';
	import '$lib/styles/base.css';
	import '$lib/styles/tables.css';
	import '$lib/styles/kp.css';
	import '$lib/styles/menu.css';
	import '$lib/styles/presence.css';
	import '$lib/styles/author.css';
	import '$lib/styles/tags.css';
	import '$lib/styles/twins.css';
	import { type Component, onMount } from 'svelte';

	import { color } from '$lib/app/color.svelte';
	import { dropRejection } from '$lib/app/errors';
	import { initPwa } from '$lib/app/pwa';
	import { prefs } from '$lib/app/prefs.svelte';
	import { isAuthPage } from '$lib/auth/next';
	import { remembered } from '$lib/auth/remembered';
	import { onWipeElsewhere, session, track, wipePending } from '$lib/auth/session.svelte';
	import { unsentImages } from '$lib/blobs/items';
	import { drain, startUploads } from '$lib/blobs/upload';
	import { docsDelivered } from '$lib/notes/docs-chunk';
	import { mintedIds } from '$lib/notes/minted';
	import { unsyncedIds } from '$lib/notes/unsynced';
	import { watchErrors } from '$lib/report/errors';

	let { children } = $props();

	let Overlay = $state.raw<Component | null>(null);
	let overlayFailed = $state(false);
	$effect(() => {
		if (session.required && !Overlay && !overlayFailed)
			void import('$lib/auth/SignInOverlay.svelte').then(
				(m) => (Overlay = m.default),
				() => (overlayFailed = true)
			);
	});
	// Only inert under a dialog that loaded, so a chunk that fails to load
	// doesn't block writing.
	const Dialog = $derived(session.required ? Overlay : null);

	// A sign-out cut short left another user's data behind, and nothing may
	// read it before the wipe is finished.
	const wiping = wipePending();
	let ready = $state(!wiping);
	if (wiping)
		void import('$lib/auth/wipe')
			.then((m) => m.wipeDevice())
			.catch(dropRejection('wipe; the pending mark has the next load retry it'))
			.finally(() => {
				if (isAuthPage(location.pathname)) ready = true;
				else location.replace('/login');
			});
	// Another tab signed out. As in that tab, no page keeps the notes in memory.
	onWipeElsewhere(() => {
		if (!isAuthPage(location.pathname)) location.replace('/login');
	});
	// A page in the back-forward cache doesn't get a storage event.
	const owner = remembered()?.id;
	window.addEventListener('pageshow', (e) => {
		const left = wipePending() || remembered()?.id !== owner;
		if (e.persisted && left && !isAuthPage(location.pathname)) location.replace('/login');
	});

	onMount(watchErrors);
	onMount(() => {
		if (wiping) return;
		initPwa();
		// An auth page has no signed-in user to upload as.
		if (!isAuthPage(location.pathname)) {
			startUploads();
			color.load();
		}
		// Docs reconnect by themselves once the session is back.
		return track({
			pending: async () =>
				mintedIds().length > 0 ||
				unsyncedIds().length > 0 ||
				!docsDelivered() ||
				(await unsentImages()) > 0,
			retry: () => void drain()
		});
	});

	// Before any child renders, not in onMount, because a child's onMount and
	// first $effect run before ours and would cache colors from the wrong scheme.
	prefs.apply();
	// twins.js draws this boot copy of the twins; every route's first render
	// replaces it or has none.
	document.getElementById('twins-boot')?.remove();
</script>

<!-- One render of children whatever the session does; remounting the page
     would drop its pending saves. -->
{#if ready}
	<div style="display: contents" inert={Dialog !== null}>
		{@render children()}
	</div>
{/if}
{#if Dialog}<Dialog />{/if}
{#if session.required && overlayFailed}
	<div class="unloaded" role="alert">
		Sign-in could not load.
		<button type="button" onclick={() => (overlayFailed = false)}>Retry</button>
	</div>
{/if}

<style>
	.unloaded {
		position: fixed;
		inset-inline: var(--space-4);
		bottom: calc(var(--space-4) + var(--safe-bottom));
		z-index: 700;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		padding: var(--space-2) var(--space-4);
		font: 400 var(--text-base) var(--sans);
		color: var(--ink);
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		box-shadow: 0 12px 40px var(--sheet-shadow);
	}
	.unloaded button {
		min-height: var(--tap-target);
		padding: 0 var(--space-3);
		font: inherit;
		color: var(--ink);
		background: none;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		cursor: pointer;
	}
</style>
