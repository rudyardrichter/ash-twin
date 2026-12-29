<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { flushSync } from 'svelte';

	import { search } from '$lib/mobile/search.svelte';
	import { openSettings, shell } from '$lib/mobile/shell.svelte';
	import { tapLight } from '$lib/haptics';

	import PinnedSheet from '$lib/mobile/PinnedSheet.svelte';

	const onList = $derived(page.url.pathname === '/m/notes');
	const onCapture = $derived(page.url.pathname === '/m');

	let pinnedOpen = $state(false);

	function openSearch() {
		void tapLight();
		search.show(page.url.searchParams.get('f'));
		// The bar's input must mount and focus inside the tap's user activation;
		// iOS raises the software keyboard only then.
		flushSync();
		// keepFocus, or the router's focus reset blurs the input and drops the
		// keyboard. The flush unmounted this rail, so `onList` is stale here.
		if (page.url.pathname !== '/m/notes') void goto(resolve('/m/notes'), { keepFocus: true });
	}

	function openPinned() {
		void tapLight();
		pinnedOpen = true;
	}

	function settingsTapped() {
		void tapLight();
		openSettings();
	}
</script>

<nav class="rail" aria-label="Ash Twin">
	<div class="cell home" class:active={onList}>
		<a class="home-main" href={resolve('/m/notes')} aria-label="home">
			<svg
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="1.6"
				stroke-linecap="round"
				stroke-linejoin="round"
			>
				<path
					d="M12 6.5c-1.8-1.6-4.6-2-8-1.2v13.5c3.4-.8 6.2-.4 8 1.2c1.8-1.6 4.6-2 8-1.2v-13.5c-3.4-.8-6.2-.4-8 1.2z"
				/>
				<path d="M12 6.5v13.5" />
			</svg>
			<span>home</span>
		</a>
		<button type="button" class="find" aria-label="search" onclick={openSearch}>
			<svg
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="1.6"
				stroke-linecap="round"
				stroke-linejoin="round"
			>
				<path d="M6.1 4.2L4 7.8l10.85 6.25.5-.9 3.05 1.75 1.05-1.8-3-1.75.5-.9z" />
				<path d="M9.15 5.95L7.05 9.55" />
				<path d="M10.95 11.8L7.35 20.5" />
				<path d="M10.95 11.8l3.6 8.7" />
			</svg>
			<span>search</span>
		</button>
	</div>
	<a href={resolve('/m')} class="cell add" class:active={onCapture} aria-label="new note">
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.6"
			stroke-linecap="round"
			stroke-linejoin="round"
		>
			<path
				d="M12.5 5H6a1.5 1.5 0 0 0-1.5 1.5V18A1.5 1.5 0 0 0 6 19.5h12a1.5 1.5 0 0 0 1.5-1.5v-6.5"
			/>
			<path d="M17.5 3.8l2.7 2.7-8.2 8.2H9.3v-2.7z" />
		</svg>
		<span>new note</span>
	</a>
	<button
		type="button"
		class="cell nav"
		class:active={pinnedOpen}
		onclick={openPinned}
		aria-label="pinned queries"
	>
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.6"
			stroke-linecap="round"
			stroke-linejoin="round"
		>
			<path d="M7 4 H17 V20 L12 15.5 L7 20 Z" />
		</svg>
		<span>pinned</span>
	</button>
	<button
		type="button"
		class="cell nav"
		class:active={shell.settings}
		onclick={settingsTapped}
		aria-label="preferences"
	>
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.6"
			stroke-linecap="round"
			stroke-linejoin="round"
		>
			<path d="M3.5 16.5l13-13 4 4-13 13z" />
			<path d="M6.75 13.25l1.4 1.4" />
			<path d="M10 10l1.4 1.4" />
			<path d="M13.25 6.75l1.4 1.4" />
		</svg>
		<span>prefs</span>
	</button>
</nav>

<PinnedSheet bind:open={pinnedOpen} />

<style>
	.rail {
		flex: none;
		display: flex;
		align-items: stretch;
		background: var(--surface);
		border-top: 1px solid var(--hairline);
		padding-bottom: var(--safe-bottom);
	}
	.cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 4px;
		min-height: 62px;
		border: 0;
		border-left: 1px solid var(--hairline);
		background: none;
		color: var(--muted);
		cursor: pointer;
		text-decoration: none;
		-webkit-tap-highlight-color: transparent;
	}
	.cell:first-child {
		border-left: 0;
	}
	.cell svg {
		width: 24px;
		height: 24px;
	}
	.cell span {
		font: 400 calc(0.625rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	.cell.home,
	.cell.add {
		flex: 2.3;
	}
	.cell.nav {
		flex: 1;
	}
	.cell.active {
		color: var(--ink);
	}
	.cell:active {
		background: var(--cursorbg);
	}
	.cell.home {
		flex-direction: row;
		align-items: stretch;
	}
	.home-main,
	.find {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 4px;
		text-decoration: none;
		-webkit-tap-highlight-color: transparent;
	}
	.home-main {
		color: inherit;
	}
	.find {
		border: 0;
		border-left: 1px solid var(--hairline);
		background: none;
		padding: 0;
		color: var(--muted);
		cursor: pointer;
	}
	.home-main:active,
	.find:active {
		background: var(--cursorbg);
	}
	/* Keep this the only big sage fill. */
	.cell.add {
		background: var(--sage);
		color: var(--ground);
		border-left-color: var(--sage);
	}
	.cell.add.active {
		background: none;
		color: var(--ink);
		border-left-color: var(--hairline);
	}
</style>
