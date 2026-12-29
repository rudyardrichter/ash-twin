<script lang="ts">
	import { onMount, untrack } from 'svelte';

	import { goto, replaceState } from '$app/navigation';
	import { resolve } from '$app/paths';

	import { warmEditor, warmHyphens } from '$lib/app/editor-chunk';
	import { dropRejection } from '$lib/app/errors';
	import { handleKeydown, handlePaste } from '$lib/app/keys';
	import { notice } from '$lib/app/notice.svelte';
	import { releaseField } from '$lib/dom';
	import { prefs } from '$lib/app/prefs.svelte';
	import { app } from '$lib/app/state.svelte';
	import { ENCRYPTION } from '$lib/keys/state.svelte';
	import { deskFacts } from '$lib/app/desk-report';
	import { deskWalk, watchHelp } from '$lib/app/desk-walk.svelte';
	import { track } from '$lib/auth/session.svelte';
	import { warmDocs } from '$lib/notes/docs-chunk';
	import { isMinted } from '$lib/notes/minted';
	import { refetchWhileCached } from '$lib/notes/offline-copy';
	import { permalink, permalinkId } from '$lib/notes/permalink';
	import { holdUndelivered, holdUnsynced } from '$lib/notes/undelivered';
	import { deliverSaves, saves } from '$lib/notes/saves';
	import { notes } from '$lib/notes/store.svelte';
	import Reporter from '$lib/report/Reporter.svelte';
	import { phoneShell } from '$lib/twins';

	import Cmdline from '$lib/components/Cmdline.svelte';
	import Help from '$lib/components/Help.svelte';
	import Hints from '$lib/components/Hints.svelte';
	import FormatMenu from '$lib/components/FormatMenu.svelte';
	import LineMenu from '$lib/components/LineMenu.svelte';
	import LoadError from '$lib/components/LoadError.svelte';
	import Modeline from '$lib/components/Modeline.svelte';
	import Palette from '$lib/components/Palette.svelte';
	import Rail from '$lib/components/Rail.svelte';
	import Settings from '$lib/components/Settings.svelte';
	import Stack from '$lib/components/Stack.svelte';
	import Tour from '$lib/components/Tour.svelte';

	$effect(() => {
		if (app.restored) app.saveView();
	});

	// Must stay above the waiting link's settle, which would otherwise open a
	// held pane's note as a new pane beside the focus, without its folds.
	$effect(() => {
		void notes.all;
		void notes.cached;
		if (app.restored) untrack(() => app.settleHeld());
	});

	// The id of a link whose note the corpus hasn't resolved yet.
	let waiting = $state<string | null>(null);

	// Browsers rate-limit history writes, and Safari throws past the limit, so
	// debounce the address update.
	$effect(() => {
		if (!app.restored) return;
		const p = app.focused();
		// A waiting link keeps the address, so a reload opens it again.
		const id = waiting ?? (p?.type === 'note' ? p.id : null);
		const path = id === null ? '/' : permalink(id);
		const settle = setTimeout(() => {
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolve() cannot name a rerouted path
			if (path !== location.pathname) replaceState(path + location.search, {});
		}, 250);
		return () => clearTimeout(settle);
	});

	// A waiting link settles once the corpus can resolve it, whoever fetched it.
	$effect(() => {
		const id = waiting;
		if (id === null) return;
		const found = notes.byId(id) !== undefined;
		if (!found && notes.cached) return;
		waiting = null;
		untrack(() => {
			if (found) app.openWaited(id);
			else notice.flash('note not found');
		});
	});

	onMount(watchHelp);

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

	const ADOPT_MS = 500;

	let open: string | null = null;
	// A second load would skip the first's wait and restore without its notes.
	let loading = false;
	const load = () => {
		if (loading) return;
		loading = true;
		void notes
			.load()
			.then(async () => {
				// load() resolves on failure too, and init() on an unloaded corpus
				// would drop every restored note pane.
				if (!notes.loaded) return;
				// read before adoption, which forgets empty mints
				const minted = open !== null && isMinted(open);
				// Only at load, because an open skeleton is an empty mint too.
				await Promise.race([holdUndelivered(), new Promise((r) => setTimeout(r, ADOPT_MS))]);
				saves.deliver();
				app.init();
				// A reload's address points at the restored focus, which openNote
				// would move to the leftmost copy of that note.
				const here = app.focused();
				const shown = here?.type === 'note' && here.id === open;
				if (open !== null && !shown) {
					if (notes.byId(open)) app.openNote(open);
					else if (!minted) waiting = open;
				}
				open = null;
			})
			.finally(() => (loading = false));
	};

	onMount(() => {
		open = permalinkId(location.pathname);
		if (phoneShell(new URL(location.href))) {
			void goto(open ? resolve('/m/n/[id]', { id: open }) : resolve('/m'), { replaceState: true });
			return;
		}
		load();
		warmEditor();
		warmHyphens();
		warmDocs();

		const unfollow = notes.follow(ENCRYPTION ? asked : undefined);
		const refresh = () => {
			if (document.visibilityState === 'visible' && notes.loaded) void notes.refresh();
		};
		document.addEventListener('visibilitychange', refresh);
		const stopRefetch = refetchWhileCached(refresh);
		const stopHolding = holdUnsynced();
		const stopTracking = track({
			pending: () => false,
			retry: () => {
				if (!notes.loaded) load();
			}
		});
		const untrackSaves = deliverSaves();
		return () => {
			unfollow();
			document.removeEventListener('visibilitychange', refresh);
			stopRefetch();
			stopTracking();
			untrackSaves();
			stopHolding();
		};
	});

	/** A dropped file would replace the app. Only a note's body takes one. */
	function fileDrag(e: DragEvent) {
		const data = e.dataTransfer;
		const t = e.target instanceof Element ? e.target : null;
		if (data?.types.includes('Files')) {
			e.preventDefault();
			if (!t?.closest('.body[data-note], .raw')) data.dropEffect = 'none';
		}
	}
</script>

<svelte:window
	onkeydown={handleKeydown}
	onpaste={handlePaste}
	onmousedown={releaseField}
	onresize={() => app.setViewport(window.innerWidth, window.innerHeight)}
	ondragover={fileDrag}
	ondrop={fileDrag}
/>

<svelte:head><title>Ash Twin</title></svelte:head>

{#if KeyStrip}
	<KeyStrip fixed open={() => app.openSettings('account')} />
{/if}

<div class="app" class:strip={prefs.nav === 'strip'}>
	<Rail />
	<!-- Gate on app.restored, not notes.loaded, because init waits on
	     undelivered notes after the corpus loads. -->
	{#if app.restored}
		<Stack />
	{:else if notes.error}
		<!-- the default view's one query pane -->
		<div class="blank-pane">
			<div class="bar"></div>
			<LoadError retry={load} />
		</div>
	{/if}
</div>

<Modeline unavailable={waiting !== null} />
<Cmdline />
<Palette />
<Settings />
<Help />
<Hints />
<LineMenu />
<FormatMenu />
<Tour surface={deskWalk} />
<Reporter facts={deskFacts} />

<style>
	.app {
		position: fixed;
		inset: var(--key-strip, 0px) 0 0;
		display: flex;
		/* clip, because hidden makes this a scroll container that a pane's
		   scrollIntoView scrolls sideways while widths animate. hidden is the
		   fallback for Safari before 16. */
		overflow: hidden;
		overflow: clip;
		font-family: var(--sans);
		background: var(--ground);
		color: var(--ink);
	}
	.app.strip {
		flex-direction: column;
	}
	.blank-pane {
		flex: 1;
		background: var(--surface);
		border-right: 1px solid var(--hairline);
	}
	.blank-pane .bar {
		height: var(--barh);
		border-bottom: 1px solid var(--hairline);
	}
</style>
