<!-- A row the client can't fill yet is left out, never drawn pending. -->
<script lang="ts">
	import { onMount } from 'svelte';

	import { noteMeta } from '$lib/api/client';
	import { dropRejection } from '$lib/app/errors';
	import { day, stamp } from '$lib/notes/age';
	import { authorOf } from '$lib/notes/author';
	import { isMinted } from '$lib/notes/minted';
	import { notes } from '$lib/notes/store.svelte';
	import type { Note, NoteMeta } from '$lib/notes/types';

	let { note, onclose }: { note: Note; onclose?: () => void } = $props();

	let meta = $state<NoteMeta | null>(null);
	let card = $state<HTMLElement>();

	onMount(() => {
		const id = note.id;
		// meta for a note whose create hasn't reached the server is a 404
		if (!isMinted(id))
			noteMeta(id).then((m) => {
				if (note.id === id) meta = m;
			}, dropRejection('page meta; the card keeps what the client holds'));
	});

	const rows = $derived.by(() => {
		const out: [string, string][] = [];
		const author = authorOf(note)?.name;
		if (author) out.push(['author', author]);
		out.push(['created', stamp(note.created_at)]);
		const found = meta?.found;
		if (found?.from) out.push(['found', `${day(found.at)}, through "${found.from.title}"`]);
		const inbound = notes.backlinksOf(note).length + notes.stubsTo(note).length;
		out.push(['links', `${notes.outlinkCount(note)} out, ${inbound} in`]);
		if (meta) out.push(['edits', String(meta.edits)]);
		return out;
	});

	/* a tap outside the card and its trigger closes it; the trigger toggles */
	function away(e: PointerEvent) {
		const scope = card?.parentElement;
		if (scope && e.target instanceof Node && !scope.contains(e.target)) onclose?.();
	}
</script>

<svelte:window onpointerdown={away} />

<dl class="meta-card" bind:this={card}>
	{#each rows as [k, v] (k)}
		<dt>{k}</dt>
		<dd>{v}</dd>
	{/each}
</dl>

<style>
	.meta-card {
		position: absolute;
		top: calc(100% + 6px);
		right: 0;
		z-index: 5;
		display: grid;
		grid-template-columns: max-content auto;
		column-gap: 3ch;
		row-gap: 2px;
		box-sizing: border-box;
		width: max-content;
		/* each host sets --column to the width of its tag row */
		max-width: var(--column);
		margin: 0;
		padding: 8px 12px;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 8px 24px var(--sheet-shadow);
		font: 400 calc(11px * var(--ui-scale)) / 1.6 var(--mono);
		color: var(--ink);
		white-space: normal;
		text-align: left;
		cursor: default;
	}
	/* keeps the pointer inside the card on its way down from the timestamp */
	.meta-card::before {
		content: '';
		position: absolute;
		inset: -7px 0 100%;
	}
	dt {
		color: var(--muted);
	}
	dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
</style>
