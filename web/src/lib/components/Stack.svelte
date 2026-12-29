<script lang="ts">
	import { onMount } from 'svelte';

	import { dev } from '$app/environment';
	import { dropRejection } from '$lib/app/errors';
	import { chordLabel } from '$lib/app/format';
	import { app, type NotePaneState, type PaneState } from '$lib/app/state.svelte';
	import { prefs } from '$lib/app/prefs.svelte';
	import { selectionBar, watchSelection } from '$lib/app/selection-format.svelte';
	import { notes } from '$lib/notes/store.svelte';
	import { StackGlide } from '$lib/stack/glide.svelte';
	import { SPINE_W } from '$lib/stack/spines';
	import { TAB_H } from '$lib/stack/layout';
	import { TUNE_KEY, cascade, paneWidth, placeAt, squeeze, type Squeeze } from '$lib/stack/scroll';

	import NotePane from './NotePane.svelte';
	import QueryPane from './QueryPane.svelte';

	const layout = $derived(app.layout);
	const N = $derived(app.panes.length);

	// A reorder doesn't move a node, because moving one in the DOM resets its
	// scroll and cancels its transition. So the DOM, and with it Tab and a
	// screen reader, only follows the stack's order until H or L moves a pane.
	let order: PaneState[] = [];
	const drawn = $derived.by(() => {
		const next = order.filter((p) => app.panes.includes(p));
		for (const [i, p] of app.panes.entries()) {
			if (next.includes(p)) continue;
			const right = app.panes.slice(i + 1).find((q) => next.includes(q));
			next.splice(right ? next.indexOf(right) : next.length, 0, p);
		}
		return (order = next);
	});

	const glide = new StackGlide(app);
	let stackEl = $state<HTMLElement>();
	$effect(() => (stackEl ? glide.attach(stackEl) : undefined));
	const gliding = $derived(glide.pos !== null);
	const frame = $derived(glide.pos === null ? null : squeeze(app.stackW, app.stackH, N, glide.pos));

	/** Switching blocks ends one session on mousedown and opens the next on click. */
	const LINGER_MS = 400;
	/** A bar that followed focus would move on mousedown and could appear under
	    the pointer before the click. */
	let barPane = $state.raw<NotePaneState | null>(null);
	$effect(() => {
		const s = app.insert;
		const block = s?.on === 'note' && s.block ? s.pane : null;
		const open = prefs.formatBarOn ? (block ?? selectionBar.shown?.pane ?? null) : null;
		if (open) {
			barPane = open;
			return;
		}
		const t = setTimeout(() => (barPane = null), LINGER_MS);
		return () => clearTimeout(t);
	});

	onMount(watchSelection);

	onMount(() => {
		let tuned = false;
		try {
			tuned = localStorage.getItem(TUNE_KEY) !== null;
		} catch {
			// storage blocked
		}
		if (dev || tuned)
			import('$lib/stack/tune')
				.then((t) => t.install())
				.catch(dropRejection('the dial tuner is a dev aid'));
	});

	function squeezed(idx: number, f: Squeeze) {
		const s = placeAt(f, idx);
		const content = glide.shown.has(idx);
		const marginTop = cascade(layout, idx);
		const folder = s.gut || !content;
		return {
			w: s.w,
			x: s.x,
			dy: s.cascade - marginTop,
			z: s.z,
			content,
			cw: paneWidth(layout),
			face: content && s.face > 0.002 ? s.face : null,
			folder,
			gutLeft: folder && idx < f.at,
			vspines: false,
			hspine: false,
			focused: idx === app.focus && !s.gut,
			castsLeft: s.castsLeft,
			castsRight: s.castsRight,
			marginTop,
			vtab: null
		};
	}

	function placement(idx: number) {
		const { widths, xs, k, ws, vtabs, packL, packR } = layout;
		const w = widths[idx]!;
		const x = xs[idx]!;
		const inWindow = idx >= ws && idx < ws + k;
		const mode = prefs.gutter;
		const rest = {
			w,
			x,
			dy: 0,
			content: inWindow,
			cw: w,
			face: null,
			folder: !inWindow && mode === 'folders',
			gutLeft: !inWindow && idx < ws,
			vspines: !inWindow && mode === 'spines',
			hspine: !inWindow && mode === 'accordion',
			focused: idx === app.focus
		};
		if (inWindow) {
			return {
				...rest,
				// the DOM isn't in stack order, so paint order is set here; the pane
				// H or L is moving paints over both panes it passes
				z: app.panes[idx] === app.carried ? 500 + k : 500 + idx - ws,
				castsLeft: idx === ws && ws > 0,
				castsRight: idx === ws + k - 1 && ws + k < N,
				marginTop: 0,
				vtab: null
			};
		}
		const left = idx < ws;
		const d = left ? ws - idx : idx - (ws + k) + 1;
		const n = left ? ws : N - (ws + k);
		let z = 10;
		let marginTop = 0;
		let vtab: { x: number; top: number; h: number } | null = null;
		if (mode === 'spines') {
			const pk = left ? packL : packR;
			// `pk.pos` is deepest first, and column 0 is the outermost
			const pos = pk!.pos[left ? idx : N - 1 - idx]!;
			const cx = pk!.colX[pos.col]!;
			const sx = left ? cx : w - cx - SPINE_W;
			vtab = { x: sx + 2, top: pos.top + 2, h: Math.max(10, pos.h - 6) };
			z = pos.z;
		} else if (mode === 'folders') {
			const m = Math.min(n, vtabs);
			marginTop = (Math.min(d, m) - 1) * TAB_H;
			// above the window's panes (z 500 to 500 + k), so a pane sliding into
			// the window from the gutter passes under the folder tabs
			z = 600 + Math.min(d, 199);
		}
		return {
			...rest,
			z,
			castsLeft: false,
			castsRight: false,
			marginTop,
			vtab
		};
	}
</script>

<div
	id="stack"
	bind:this={stackEl}
	class:scrub={app.scrub || gliding}
	class:past={frame !== null && frame.shift < 0}
>
	{#if !N}
		<div class="empty-stack">
			<div class="empty-hints">
				{#if prefs.vim === 'on'}<span><kbd>`</kbd> nav</span>{/if}
				<span><kbd>{chordLabel({ key: 'k' })}</kbd> search or create</span>
				{#if prefs.vim === 'on'}<span><kbd>/</kbd> search</span>{/if}
			</div>
		</div>
	{/if}
	{#each drawn as pane (pane)}
		{@const idx = app.panes.indexOf(pane)}
		{@const p = frame ? squeezed(idx, frame) : placement(idx)}
		{@const label = app.labelOf(pane)}
		{@const draft = pane.type === 'note' && notes.isDraft(pane.id)}
		<div
			class="pane"
			class:query={pane.type === 'query'}
			class:focused={p.focused}
			class:folder={p.folder}
			class:gut-left={p.gutLeft}
			class:vspines={p.vspines}
			class:hspine={p.hspine}
			class:casts-left={p.castsLeft}
			class:casts-right={p.castsRight}
			data-idx={idx}
			style:width="{p.w}px"
			style:transform={p.dy ? `translateX(${p.x}px) translateY(${p.dy}px)` : `translateX(${p.x}px)`}
			style:z-index={p.z}
			style:margin-top={p.marginTop ? p.marginTop + 'px' : null}
			onmousedown={() => app.setFocus(idx)}
			role="presentation"
		>
			{#if p.content}
				{#if pane.type === 'query'}
					<QueryPane {pane} />
				{:else}
					<NotePane {pane} width={p.cw} bar={pane === barPane} />
				{/if}
				{#if p.face !== null}
					<div class="face" style:opacity={p.face}>
						<div class="tab" class:draft-label={draft}>{label}</div>
					</div>
				{/if}
			{:else if prefs.gutter === 'accordion'}
				{#if p.w >= 15}<div class="spine-title" class:draft-label={draft}>{label}</div>{/if}
			{:else if p.vtab}
				<div
					class="vtab"
					class:draft-label={draft}
					style:left="{p.vtab.x}px"
					style:top="{p.vtab.top}px"
					style:height="{p.vtab.h}px"
				>
					{label}
				</div>
			{:else}
				<div class="tab" class:draft-label={draft}>{label}</div>
			{/if}
		</div>
	{/each}
</div>

<style>
	#stack {
		flex: 1;
		display: flex;
		min-width: 0;
		min-height: 0;
		align-items: stretch;
		position: relative;
	}
	/* Past the last pane the stack shifts left, over the rail. Clipped only then,
	   because at rest the leftmost sheet casts its shadow on the rail. */
	#stack.past {
		overflow-x: clip;
	}
	#stack.scrub .pane {
		transition: none;
	}

	.empty-stack {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
	}
	.empty-hints {
		display: flex;
		gap: 22px;
		font-family: var(--mono);
		font-size: var(--text-xs);
		font-weight: 400;
		color: var(--muted);
		opacity: 0.75;
	}
	.empty-hints kbd {
		font: inherit;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		padding: 1px 5px;
		margin-right: var(--space-1);
	}

	.pane {
		/* Placed at its computed x with `transform`, not by the flow, so a pane's
		   position doesn't depend on its neighbors' widths mid-transition. */
		position: absolute;
		top: 0;
		bottom: 0;
		left: 0;
		/* `clip`, because a pane must never scroll; `hidden` is the fallback */
		overflow: hidden;
		overflow: clip;
		background: var(--surface);
		border-right: 1px solid var(--hairline);
		transition:
			transform 0.18s ease,
			width 0.18s ease,
			margin-top 0.18s ease;
		display: flex;
		flex-direction: column;
	}
	.pane.focused::before {
		content: '';
		position: absolute;
		left: 0;
		top: 0;
		bottom: 0;
		width: 3px;
		background: var(--electric);
		z-index: 6;
	}

	/* The second shadow is the window's shadow on the gutter, inset on the edge
	   that faces the window, because the sheet is above the window's panes in z
	   and covers their outset shadow (.casts-left/.casts-right). */
	/* A sheet paints above the window's panes, so only its tab gets pointer
	   events. Otherwise, while a pane moves from the gutter into the window, a
	   mousedown on it would focus the sheet over it and step the window again. */
	.pane.folder {
		--cast-x: 7px;
		pointer-events: none;
		border: 1px solid var(--hairline);
		border-bottom: 0;
		border-top-left-radius: var(--radius-md);
		border-top-right-radius: var(--radius-md);
		box-shadow:
			0 -6px 14px -6px var(--sheet-shadow),
			inset var(--cast-x) 0 14px -5px var(--sheet-shadow);
	}
	.pane.folder.gut-left {
		--cast-x: -7px;
	}
	.face {
		position: absolute;
		inset: 0;
		z-index: 5;
		background: var(--surface);
		pointer-events: none;
	}
	.pane.folder .tab,
	.face .tab {
		pointer-events: auto;
		cursor: pointer;
		height: 26px;
		line-height: 25px;
		flex: none;
		padding: 0 10px;
		font-size: calc(12.5px * var(--ui-scale));
		color: var(--muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		border-bottom: 1px solid var(--hairline);
	}
	.pane.folder:not(.query) .tab,
	.pane:not(.query) .face .tab {
		font-family: var(--serif-t);
	}
	.pane.folder.query .tab,
	.pane.query .face .tab {
		font-family: var(--mono);
		font-size: calc(11px * var(--ui-scale));
	}

	.pane.vspines {
		background: transparent;
		border: 0;
		pointer-events: none;
	}
	.pane.vspines .vtab {
		pointer-events: auto;
		position: absolute;
		width: 26px;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		cursor: pointer;
		box-shadow: 0 2px 8px -3px var(--sheet-shadow);
		writing-mode: vertical-rl;
		padding: 8px 0 8px 1px;
		font-size: calc(12px * var(--ui-scale));
		color: var(--muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.pane.vspines:not(.query) .vtab {
		font-family: var(--serif-t);
	}
	.pane.vspines.query .vtab {
		font-family: var(--mono);
		font-size: calc(11px * var(--ui-scale));
	}

	/* accordion gutter mode: side-by-side strips, width decaying with
	   distance, full-height vertical titles reading from the top */
	.pane.hspine {
		cursor: pointer;
	}
	.pane.hspine .spine-title {
		writing-mode: vertical-rl;
		padding: 14px 0;
		font-size: calc(13px * var(--ui-scale));
		color: var(--muted);
		white-space: nowrap;
		overflow: hidden;
		max-height: 100%;
		margin: 0 auto;
	}
	.pane.hspine:not(.query) .spine-title {
		font-family: var(--serif-t);
	}
	.pane.hspine.query .spine-title {
		font-family: var(--mono);
		font-size: calc(11px * var(--ui-scale));
	}
	/* Two custom properties, because box-shadow has no longhands, so with two
	   declarations a pane with both classes (k === 1, a gutter on each side) would
	   only keep the later one. */
	.pane.casts-left,
	.pane.casts-right {
		box-shadow: var(--cast-left, 0 0 transparent), var(--cast-right, 0 0 transparent);
	}
	.pane.casts-left {
		--cast-left: -7px 0 14px -5px var(--sheet-shadow);
	}
	.pane.casts-right {
		--cast-right: 7px 0 14px -5px var(--sheet-shadow);
	}
</style>
