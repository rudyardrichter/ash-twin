<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	import { search } from '$lib/mobile/search.svelte';
	import { tapLight } from '$lib/haptics';
	import { notes } from '$lib/notes/store.svelte';
	import { tagCounts } from '$lib/notes/tags';

	const filter = $derived(page.url.searchParams.get('f'));

	// alphabetical, not ranked, so the order is stable
	const tags = $derived(
		tagCounts(notes.all)
			.map(({ tag }) => tag)
			.sort()
	);
	const shown = $derived(search.open ? search.searchChips(tags) : tags);

	function keepFocus(e: MouseEvent) {
		e.preventDefault();
	}

	function tap(t: string) {
		void tapLight();
		search.tapTag(t);
	}
</script>

<!-- The href starts with a literal resolve() because the
     no-navigation-without-resolve lint rejects a ternary over the whole URL. -->
{#if shown.length}
	<div class="chips">
		{#each shown as t (t)}
			{#if search.open}
				<button
					type="button"
					class="slip chip"
					class:on={search.runTags.includes(t)}
					onmousedown={keepFocus}
					onclick={() => tap(t)}
				>
					{t}
				</button>
			{:else}
				<a
					class="slip chip"
					class:on={filter === t}
					href="{resolve('/m/notes')}{filter === t ? '' : `?f=${encodeURIComponent(t)}`}"
					data-sveltekit-replacestate
					data-sveltekit-noscroll
					data-sveltekit-keepfocus
				>
					{t}
				</a>
			{/if}
		{/each}
	</div>
{/if}

<style>
	.chips {
		display: flex;
		gap: var(--space-2);
		/* room for the fold's 1px overshoot and the slip's shadow */
		padding: 2px 0 4px;
		overflow: auto hidden;
		scrollbar-width: none;
	}
	.chip {
		flex: none;
		display: inline-flex;
		align-items: center;
		font: 400 calc(0.75rem * var(--ui-scale)) var(--mono);
		padding: 4px var(--space-3);
		text-decoration: none;
		white-space: nowrap;
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	/* base.css's tap-target floor would make the search rail taller than the list's */
	button.chip {
		min-height: 0;
	}
	.chip.on {
		color: var(--sage);
		border-color: color-mix(in srgb, var(--sage) 50%, var(--hairline));
		background: color-mix(in srgb, var(--sage) 12%, var(--surface));
	}
	.chip.on::after {
		background: linear-gradient(
			225deg,
			color-mix(in srgb, var(--sage) 50%, var(--hairline)),
			color-mix(in srgb, var(--sage) 18%, var(--surface))
		);
	}
</style>
