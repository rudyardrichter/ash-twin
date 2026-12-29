<script module lang="ts">
	import type { ReadersState } from '$lib/api/client';
	import type { Note } from '$lib/notes/types';

	export function readersOf(note: Pick<Note, 'private' | 'shared'>): ReadersState {
		if (!note.private) return 'public';
		return note.shared ? 'shared' : 'private';
	}

	export const READERS: Record<ReadersState, string> = {
		public: 'public',
		private: 'private',
		shared: 'people'
	};

	export { glyph };
</script>

<script lang="ts">
	import { notes } from '$lib/notes/store.svelte';

	let {
		note,
		open,
		phone = false,
		onclick
	}: { note: Note; open: boolean; phone?: boolean; onclick: () => void } = $props();

	const readable = $derived(readersOf(note));
</script>

{#snippet glyph(kind: ReadersState)}
	<svg class="glyph" viewBox="0 0 16 16" aria-hidden="true">
		{#if kind === 'public'}
			<rect x="2.5" y="8" width="9" height="6.5" rx="1.5" />
			<path d="M9 8V4.5a2.75 2.75 0 0 1 5.5 0V6" />
		{:else if kind === 'private'}
			<rect class="filled" x="3" y="7.5" width="10" height="7" rx="1.5" />
			<path d="M5.25 7.5V5a2.75 2.75 0 0 1 5.5 0v2.5" />
		{:else}
			<circle cx="6" cy="5.5" r="2.25" /><path d="M1.75 13.5a4.25 4.25 0 0 1 8.5 0" />
			<circle cx="11.25" cy="6.25" r="1.75" /><path d="M11.5 10a3.5 3.5 0 0 1 3 3.5" />
		{/if}
	</svg>
{/snippet}

{#if notes.owns(note)}
	<button
		type="button"
		class="readers-mark"
		class:phone
		class:on={open}
		class:kept={readable !== 'public'}
		aria-label={READERS[readable]}
		aria-haspopup="dialog"
		aria-expanded={open}
		{onclick}
	>
		{@render glyph(readable)}
	</button>
{/if}

<style>
	/* Set --glyph-size wherever the glyph renders. */
	.glyph {
		flex: none;
		width: var(--glyph-size);
		height: var(--glyph-size);
		fill: none;
		stroke: currentColor;
		stroke-width: var(--glyph-stroke, 1.5);
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.filled {
		fill: currentColor;
	}
	/* The negative block margins keep the mark from making the row taller. */
	.readers-mark {
		--glyph-size: calc(13px * var(--box-scale));
		display: inline-grid;
		place-items: center;
		flex: none;
		width: calc(22px * var(--box-scale));
		height: calc(22px * var(--box-scale));
		min-height: 0;
		margin: calc(-3px * var(--box-scale)) 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		cursor: pointer;
	}
	.readers-mark.on {
		background: color-mix(in srgb, var(--hairline) 55%, transparent);
		color: var(--ink);
	}
	@media (hover: hover) {
		.readers-mark:hover {
			background: color-mix(in srgb, var(--hairline) 55%, transparent);
			color: var(--ink);
		}
	}
	.readers-mark.kept {
		color: var(--ink);
	}
	/* The inline margin ends the box where the dateline starts, and the mark is
	   above the dateline's tap halo, so each takes the taps on its own box. A
	   wash would fill that box, which is twice the row's height. */
	.readers-mark.phone {
		--glyph-size: calc(17px * var(--box-scale));
		position: relative;
		z-index: 1;
		width: var(--tap-target);
		height: var(--tap-target);
		margin: calc(var(--tap-target) / -4) calc(-1 * var(--space-2)) calc(var(--tap-target) / -4) 0;
		background: none;
	}
</style>
