<script lang="ts">
	import { surfaceError } from '$lib/app/errors';
	import { isEscChord, isOverlayChord, targetEl } from '$lib/dom';
	import { prefs } from '$lib/app/prefs.svelte';
	import { app } from '$lib/app/state.svelte';
	import { notice } from '$lib/app/notice.svelte';
	import NoticeText from '$lib/components/NoticeText.svelte';
	import Who from '$lib/components/Who.svelte';
	import { CREATE, FIND, tour } from '$lib/app/tour.svelte';
	import { ownersShown } from '$lib/notes/author';
	import { createPrivate } from '$lib/notes/create';
	import { newNoteId } from '$lib/notes/minted';
	import { notes } from '$lib/notes/store.svelte';
	import { takeFieldTitle } from '$lib/notes/title-field';
	import Crest from '$lib/nomai/Crest.svelte';

	type Act = 'open' | 'create' | 'private' | 'search';

	const LABEL: Record<Act, string> = {
		open: 'open ↵',
		create: 'create ↵',
		private: 'create private ↵',
		search: 'search all notes ↵'
	};

	const open = $derived(app.overlay === 'palette');
	const PLACEHOLDER = 'search or create';

	let q = $state('');
	let sel = $state(0);
	// Only the crest uses this id.
	let seed = $state(newNoteId());
	let qEl = $state<HTMLInputElement>();

	const asked = $derived(q.trim());
	const hits = $derived.by(() => {
		const needle = asked.toLowerCase();
		return notes.all.filter((n) => n.title.toLowerCase().includes(needle));
	});
	/** The stub's row opens it, because a title-only create of a held title
	    returns the existing note. */
	const stub = $derived(asked ? notes.stubByTitle(asked) : undefined);
	const acts = $derived.by((): Act[] => {
		if (!asked) return [];
		const needle = asked.toLowerCase();
		const same = hits.filter((n) => n.titled !== false && n.title.toLowerCase() === needle);
		const first: Act[] = stub ? ['open'] : same.length === 0 ? ['create'] : [];
		const mine = same.some((n) => n.private && notes.owns(n));
		return [...first, ...(mine ? [] : (['private'] as const)), 'search'];
	});
	const owners = $derived(ownersShown(stub ? [...hits, stub] : hits));
	const count = $derived(hits.length + acts.length);

	$effect(() => {
		if (open) {
			notice.clear();
			return;
		}
		q = '';
		sel = 0;
		seed = newNoteId();
	});

	function init(node: HTMLInputElement) {
		node.focus();
	}

	function enter(i: number) {
		// Closing clears the query, and every row is derived from it.
		const title = asked;
		const hit = hits[i];
		const act = acts[i - hits.length];
		app.overlay = null;
		if (hit) {
			tour.did(FIND);
			app.openNote(hit.id);
		} else if (act === 'search') {
			app.openQuery(q);
		} else if (act) {
			const made = act === 'private' ? createPrivate(title) : notes.create({ title });
			void made.then((note) => {
				tour.did(act === 'open' ? FIND : CREATE);
				app.openNote(note.id);
				const p = app.focused();
				// modeless has no `i`, and a blank note's body has no line to click
				if (prefs.vim === 'off' && p?.type === 'note' && note.body === '') app.editBlock(p, 0, 0);
			}, surfaceError("couldn't create note"));
		}
	}

	function away(e: PointerEvent) {
		if (open && !targetEl(e)?.closest('#palette')) app.overlay = null;
	}

	function keydown(e: KeyboardEvent) {
		e.stopPropagation();
		if (e.key === 'Enter') enter(sel);
		else if (isEscChord(e)) {
			e.preventDefault();
			app.overlay = null;
		} else if (e.key === 'ArrowDown' || (e.ctrlKey && (e.key === 'n' || e.key === 'j'))) {
			e.preventDefault();
			sel = Math.min(sel + 1, count - 1);
		} else if (e.key === 'ArrowUp' || (e.ctrlKey && (e.key === 'p' || e.key === 'k'))) {
			e.preventDefault();
			sel = Math.max(sel - 1, 0);
		} else if (isOverlayChord(e)) e.preventDefault();
	}
</script>

<svelte:window onpointerdown={away} />

{#if open}
	<div id="palette">
		<div class="qbox">
			<Crest {seed} title={q} intensity={0.7}>
				{#snippet sizer()}<span class="qtext">{q || PLACEHOLDER}</span>{/snippet}
			</Crest>
			<input
				use:init
				bind:this={qEl}
				bind:value={() => q, (typed) => (q = takeFieldTitle(qEl, typed))}
				oninput={() => (sel = 0)}
				onkeydown={keydown}
				placeholder={PLACEHOLDER}
				spellcheck="false"
				aria-label={PLACEHOLDER}
			/>
		</div>
		<div class="results">
			{#each hits as n, i (n.id)}
				{@const by = owners.get(n.id)}
				<button
					type="button"
					class="pr"
					class:sel={i === sel}
					class:draft-label={n.titled === false}
					onclick={() => enter(i)}
					>{n.title}{#if by}&nbsp;<Who id={by} />{/if}</button
				>
			{/each}
			{#each acts as act, k (act)}
				{@const i = hits.length + k}
				{@const held = act === 'open' ? stub : undefined}
				{@const by = held && owners.get(held.id)}
				<button type="button" class="pr" class:sel={i === sel} onclick={() => enter(i)}>
					{held ? held.title : q}{#if by}&nbsp;<Who id={by} />{/if}
					<span class={act === 'search' ? 'find' : 'create'}>{LABEL[act]}</span>
				</button>
			{/each}
			{#if !count}
				<div class="pr empty">Type a title to create your first note.</div>
			{/if}
		</div>
		<!-- The modeline, which shows notices elsewhere, is hidden while an overlay is up. -->
		{#if notice.text}
			<div class="notice" role="status"><NoticeText /></div>
		{/if}
	</div>
{/if}

<style>
	#palette {
		position: fixed;
		top: 12vh;
		left: 50%;
		transform: translateX(-50%);
		width: min(480px, 90vw);
		z-index: 600;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 12px 40px var(--sheet-shadow);
		overflow: hidden;
	}
	.qbox {
		--teg-fade-paper: var(--surface);
		--teg-fade-lead: 14px;
		position: relative;
		overflow: hidden;
		padding: 0 14px;
		border-bottom: 1px solid var(--hairline);
	}
	input {
		width: 100%;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--ink);
		position: relative;
		z-index: 2;
	}
	/* the sizer must render the same glyphs at the same metrics as the input, or the
	   plateau stops somewhere other than the last letter */
	input,
	.qtext {
		font: 400 calc(14px * var(--ui-scale)) var(--sans);
		padding: 12px 0;
	}
	.results {
		max-height: 40vh;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 4px 0;
	}
	.pr {
		--who-size: calc(12.5px * var(--ui-scale));
		display: flex;
		width: 100%;
		padding: 6px 14px;
		font-size: calc(13.5px * var(--ui-scale));
		cursor: pointer;
		gap: 8px;
		align-items: baseline;
		background: none;
		border: 0;
		color: inherit;
		font-family: inherit;
		text-align: left;
		min-height: 0;
	}
	.pr.sel {
		background: var(--cursorbg);
	}
	.pr.empty {
		color: var(--muted);
		cursor: default;
	}
	.pr .create {
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--sage);
	}
	.pr .find {
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
	.notice {
		border-top: 1px solid var(--hairline);
		padding: 6px 14px;
		font: italic 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
</style>
