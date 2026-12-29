<!-- It never takes focus and only covers itself, so the user can write while
     it's up. -->
<script lang="ts">
	import {
		codeSpans,
		CREATE,
		FIND,
		FOLLOW,
		HELP,
		HINTS,
		tour,
		type TourSurface
	} from '$lib/app/tour.svelte';
	import { besideText, GAP, GUTTER, RING_X, RING_Y } from '$lib/app/tour-place';

	let { surface }: { surface: TourSurface } = $props();

	$effect(() => tour.attach(surface));
	$effect(() => tour.settle());

	const next = $derived(tour.next);
	const item = $derived(next === null ? null : tour.items[next]);
	const key = $derived.by(() => {
		const k = next === null ? undefined : HINTS[next]?.[0];
		return k === 'click' ? undefined : k;
	});

	let card = $state<HTMLElement>();
	let ring = $state<DOMRect | null>(null);
	let pos = $state<{ top: number; left: number } | null>(null);

	/** A click must leave focus in the editor it came from. */
	const keep = (e: PointerEvent) => e.preventDefault();

	function find(sel: string): HTMLElement | null {
		return document.querySelector<HTMLElement>(sel);
	}

	function lineOf(n: number): HTMLElement | null {
		const id = tour.welcome?.id;
		const it = tour.items[n];
		if (id === undefined || !it) return null;
		const note = `[data-note="${CSS.escape(id)}"]`;
		return find(`${note} .lt[data-line="${it.line}"]`);
	}

	function anchor(i: number): HTMLElement | null {
		const id = tour.welcome?.id;
		if (id === undefined) return null;
		const note = `[data-note="${CSS.escape(id)}"]`;
		if (i === CREATE || i === FIND) return find('[data-tour="search"]');
		if (i === HELP) return find('[data-tour="help"]');
		if (i === FOLLOW) {
			const t = tour.linked;
			const link = t === null ? null : find(`${note} [data-title="${CSS.escape(t)}"]`);
			return link ?? lineOf(i);
		}
		return lineOf(i);
	}

	/** An element's box can be wider than its text. */
	function textBoxes(root: Element): DOMRect[] {
		const out: DOMRect[] = [];
		const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		const range = document.createRange();
		for (let n = walk.nextNode(); n; n = walk.nextNode()) {
			if (!n.textContent?.trim()) continue;
			range.selectNodeContents(n);
			for (const r of range.getClientRects()) if (r.width > 0) out.push(r);
		}
		return out;
	}

	function besideLine(el: HTMLElement, note: Element, seen: DOMRect, cw: number, ch: number) {
		const blocks = [...note.children].map((c) => c.getBoundingClientRect().bottom);
		const checklist = tour.items.flatMap((_, n) => lineOf(n)?.getBoundingClientRect().top ?? []);
		return besideText({
			anchor: seen,
			text: textBoxes(note),
			end: Math.max(seen.bottom, ...blocks),
			checklist: Math.min(seen.top, ...checklist),
			pane: el.closest('.pane')?.getBoundingClientRect() ?? {
				top: 0,
				left: 0,
				right: innerWidth,
				bottom: innerHeight
			},
			card: { width: cw, height: ch },
			view: { width: innerWidth, height: innerHeight }
		});
	}

	function place() {
		if (!card || next === null) return;
		const el = anchor(next);
		const r = el?.getBoundingClientRect();
		const cw = card.offsetWidth;
		const ch = card.offsetHeight;
		const clampX = (x: number) => Math.max(GUTTER, Math.min(x, innerWidth - cw - GUTTER));
		const clampY = (y: number) => Math.max(GUTTER, Math.min(y, innerHeight - ch - GUTTER));
		const seen = r && r.width > 0 && r.bottom > 0 && r.top < innerHeight ? r : null;
		const note = el?.closest('[data-note]');
		ring = seen;
		if (!seen || !el) {
			pos = { top: innerHeight - ch - GUTTER * 4, left: clampX((innerWidth - cw) / 2) };
		} else if (el.closest('[data-tour-beside]')) {
			pos = { top: clampY(seen.top + seen.height / 2 - ch / 2), left: seen.right + GAP };
		} else if (note) {
			pos = besideLine(el, note, seen, cw, ch);
		} else {
			const below = seen.bottom + GAP + ch <= innerHeight - GUTTER;
			pos = {
				top: below ? seen.bottom + GAP : seen.top - GAP - ch,
				left: clampX(seen.left + seen.width / 2 - cw / 2)
			};
		}
	}

	// Anchors mount after the corpus loads and move when panes open, so resize
	// alone isn't enough.
	$effect(() => {
		if (!item || !card) return;
		void next;
		place();
		const id = setInterval(place, 500);
		addEventListener('resize', place);
		return () => {
			clearInterval(id);
			removeEventListener('resize', place);
		};
	});
</script>

{#if item && next !== null}
	{#if ring}
		<div
			class="tour-ring"
			aria-hidden="true"
			style:top="{Math.round(ring.top) - RING_Y}px"
			style:left="{Math.round(ring.left) - RING_X}px"
			style:width="{Math.round(ring.width) + 2 * RING_X}px"
			style:height="{Math.round(ring.height) + 2 * RING_Y}px"
		></div>
	{/if}
	<div
		class="tour"
		bind:this={card}
		role="status"
		style:top={pos ? `${Math.round(pos.top)}px` : undefined}
		style:left={pos ? `${Math.round(pos.left)}px` : undefined}
		style:visibility={pos ? 'visible' : 'hidden'}
	>
		<p>
			{#each codeSpans(item.text) as s, i (i)}{#if s.code}<code>{s.text}</code
					>{:else}{s.text}{/if}{/each}
		</p>
		{#if key}<p class="key"><kbd>{key}</kbd></p>{/if}
		<div class="foot">
			<span class="count">{next + 1} of {tour.steps}</span>
			<button type="button" class="skip" onpointerdown={keep} onclick={() => tour.end()}
				>skip</button
			>
		</div>
	</div>
{/if}

<style>
	.tour {
		position: fixed;
		top: 0;
		left: 0;
		z-index: 600;
		width: min(260px, calc(100vw - 32px));
		padding: var(--space-3) var(--space-4);
		font: 400 calc(14px * var(--ui-scale)) / 1.45 var(--sans);
		color: var(--ink);
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 12px 40px var(--sheet-shadow);
	}
	p {
		margin: 0;
	}
	code {
		font: 400 0.9em var(--mono);
	}
	.key {
		margin-top: var(--space-2);
	}
	kbd {
		font: 500 calc(12px * var(--ui-scale)) var(--mono);
		padding: 1px 6px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
	}
	.foot {
		display: flex;
		align-items: center;
		margin-top: var(--space-2);
	}
	.count {
		flex: 1;
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
	.skip {
		min-height: var(--tap-target);
		padding: 0;
		font: 400 calc(12px * var(--ui-scale)) var(--sans);
		color: var(--muted);
		background: none;
		border: 0;
		text-decoration: underline;
		text-decoration-color: var(--hairline);
		text-underline-offset: 3px;
		cursor: pointer;
	}
	.skip:hover {
		color: var(--ink);
	}
	.skip:focus-visible {
		outline: 1px solid var(--sage);
		outline-offset: 2px;
		border-radius: var(--radius-sm);
	}
	/* not `.ring`, because Tailwind generates that utility, a dark box-shadow,
	   from any class="ring" in the source */
	.tour-ring {
		position: fixed;
		z-index: 599;
		box-sizing: border-box;
		pointer-events: none;
		border: 1px solid var(--sage);
		border-radius: var(--radius-sm);
	}
</style>
