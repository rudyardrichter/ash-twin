<script lang="ts">
	import { color } from '$lib/app/color.svelte';
	import { chordLabel } from '$lib/app/format';
	import { prefs } from '$lib/app/prefs.svelte';
	import { app, type QueryPaneState } from '$lib/app/state.svelte';
	import { togglePin } from '$lib/app/surfaces/rail.svelte';
	import NavIcon from '$lib/components/NavIcon.svelte';
	import PaneClose from '$lib/components/PaneClose.svelte';
	import Who from '$lib/components/Who.svelte';
	import { isEscChord, isOverlayChord, type WithTarget } from '$lib/dom';
	import { age } from '$lib/notes/age';
	import { withOwners } from '$lib/notes/author';
	import { now } from '$lib/notes/clock.svelte';
	import { classify, freeText, normalize } from '$lib/notes/query';
	import { notes } from '$lib/notes/store.svelte';

	let { pane }: { pane: QueryPaneState } = $props();

	const hits = $derived(app.hitsOf(pane));
	/** Free text has no results until the index is ready, which isn't the same as no hits. */
	const unanswered = $derived(freeText(classify(pane.q)) !== null && !notes.indexed);
	/** 0 is the query field; a result row `ri` is stop `ri + 1`. */
	const cur = $derived(app.queryCur(pane, hits));
	const isFocused = $derived(app.focused() === pane);
	const editing = $derived(app.insertPane === pane);
	const vim = $derived(prefs.vim === 'on');
	const pinned = $derived(color.pinned(pane.q));

	let rowsEl = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!rowsEl) return;
		// on the field no row is selected, so without this `G` then `gg` would leave
		// the list at the bottom
		if (cur === 0) rowsEl.scrollTop = 0;
		else rowsEl.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
	});

	function initInsert(node: HTMLInputElement) {
		node.value = pane.q;
		node.focus();
		node.selectionStart = node.selectionEnd = app.insert?.caret ?? 0;
		app.lendBuffer(pane, () => node.value);
	}

	/* The query field is a line of the buffer, not vim's cmdline, and Esc never
	   discards an edit anywhere in the app. */
	function insertKeydown(e: WithTarget<KeyboardEvent, HTMLInputElement>) {
		if (!vim && isOverlayChord(e)) return;
		e.stopPropagation();
		if (e.key === 'Enter' || isEscChord(e)) {
			e.preventDefault();
			app.exitEditorOf(pane, e.currentTarget.value);
		}
	}

	/* exitEditorOf, because the mount of the editor that replaced this input can
	   blur it, and that blur must not commit into the new editor. A window or tab
	   switch, where document.hasFocus() is false, must not end the session. */
	function insertBlur(e: WithTarget<FocusEvent, HTMLInputElement>) {
		if (!document.hasFocus()) return;
		app.exitEditorOf(pane, e.currentTarget.value);
	}
</script>

<header data-stop="0" class:cur={vim && isFocused && cur === 0 && !editing}>
	<span class="prompt">/</span>
	{#if editing}
		<input
			class="q"
			spellcheck="false"
			aria-label="query"
			use:initInsert
			onkeydown={insertKeydown}
			onblur={insertBlur}
		/>
	{:else}
		<!-- aria-label, not the text, because the everything-query is blank and a
		     button without a name is invisible to a screen reader -->
		<button type="button" class="q" aria-label="edit query" onclick={() => app.editQuery(pane)}
			>{pane.q}</button
		>
	{/if}
	{#if !unanswered}<span class="count">{hits.length} results</span>{/if}
	<!-- the everything-query is the nav's `all`; the hidden pin keeps the count in place -->
	<button
		type="button"
		class="pin"
		class:reserved={!pane.q}
		disabled={!pane.q || !color.canToggle(pane.q)}
		aria-label={pinned ? 'unpin query' : 'pin query'}
		aria-pressed={pinned}
		onclick={() => togglePin(pane.q)}
	>
		<NavIcon name="pin" />
	</button>
	<PaneClose reserved={vim} onclick={() => app.closePaneOf(pane)} />
</header>
<div class="rows" bind:this={rowsEl}>
	<!-- keyed by id, because a click that commits an edited query re-runs the search
	     before the click fires, and a row must not then open another hit -->
	{#each withOwners(hits) as hit, ri (hit.id)}
		<button
			type="button"
			class="row"
			class:sel={vim && ri + 1 === cur}
			data-stop={ri + 1}
			onclick={(e) => app.openHit(pane, hit.id, e.shiftKey)}
		>
			<div class="l1">
				<span class="t" class:draft-label={hit.draft}>{hit.title}</span>
				<span class="age"
					>{#if hit.by}<Who id={hit.by} />&nbsp;{/if}{age(hit.updated_at, now())}</span
				>
			</div>
			<div class="l2">{hit.snippet}</div>
		</button>
	{:else}
		{#if !unanswered}
			<!-- normalize, not trim(); trim() strips a non-breaking space, and a query
			     of one is a real search that found nothing -->
			<div class="empty">
				{normalize(pane.q)
					? 'No notes match.'
					: `Press ${chordLabel({ key: 'k' })} to write your first note.`}
			</div>
		{/if}
	{/each}
</div>

<style>
	header {
		flex: none;
		height: var(--barh);
		padding: 0 0 0 20px;
		border-bottom: 1px solid var(--hairline);
		display: flex;
		align-items: center;
		gap: 6px;
		white-space: nowrap;
	}
	header.cur {
		background: var(--cursorbg);
	}
	header .prompt {
		flex: none;
		font: 400 calc(13px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
	/* the button and the input must match, or the text moves when one replaces the other */
	header .q {
		flex: 1;
		min-width: 0;
		/* stretch, or the button is only as tall as its text, and the
		   everything-query has none */
		align-self: stretch;
		font: 400 calc(13px * var(--ui-scale)) var(--mono);
		color: var(--ink);
		text-align: left;
		background: none;
		border: 0;
		outline: 0;
		padding: 0;
		margin: 0;
		min-height: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	header button.q {
		display: flex;
		align-items: center;
		cursor: text;
	}
	header .count {
		flex: none;
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
	header .pin {
		--icon-size: 16px;
		display: grid;
		place-items: center;
		flex: none;
		width: 22px;
		height: 22px;
		min-height: 0;
		padding: 3px;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		cursor: pointer;
	}
	header .pin[aria-pressed='true'] {
		color: var(--ink);
	}
	header .pin[aria-pressed='true'] :global(svg) {
		fill: currentColor;
	}
	header .pin.reserved {
		visibility: hidden;
	}
	header .pin:hover {
		color: var(--ink);
		background: var(--cursorbg);
	}

	.rows {
		flex: 1;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 6px 0;
	}
	.empty {
		padding: var(--space-6) var(--space-4);
		text-align: center;
		font: 400 var(--text-xs) var(--sans);
		color: var(--muted);
	}
	.row {
		display: block;
		width: 100%;
		max-width: 680px;
		margin: 0 auto;
		padding: 7px 20px 8px;
		position: relative;
		cursor: pointer;
		text-align: left;
		background: none;
		border: 0;
		color: inherit;
		font: inherit;
		min-height: 0;
	}
	.row:hover {
		background: color-mix(in srgb, var(--hairline) 20%, transparent);
	}
	.row.sel {
		background: var(--cursorbg);
	}
	.row .l1 {
		display: flex;
		align-items: baseline;
		gap: 8px;
	}
	.row .l1 .t {
		font-family: var(--list-face);
		font-size: calc(14px * var(--list-scale));
		font-weight: 600;
		flex: 0 1 auto;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	:global(html[data-list-titles='serif']) .row .l1 .t {
		font-size: calc(15px * var(--list-scale));
	}
	.row .l1 .age {
		--who-size: calc(11.5px * var(--list-scale));
		flex: none;
		margin-left: auto;
		font: 400 calc(11px * var(--list-scale)) var(--mono);
		color: var(--muted);
	}
	.row .l2 {
		font-size: calc(12.5px * var(--list-scale));
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		margin-top: 1px;
	}
</style>
