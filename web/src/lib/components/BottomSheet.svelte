<!--
  Only the handle takes the drag, so the content can scroll.
-->
<script lang="ts">
	import { session } from '$lib/auth/session.svelte';
	import type { Snippet } from 'svelte';
	import { isEscChord, type WithTarget } from '$lib/dom';
	import { springs, uiSpring } from '$lib/motion';

	import { setSheetLift } from './sheet-lift.svelte';

	let {
		open = $bindable(false),
		children
	}: {
		open?: boolean;
		children: Snippet;
	} = $props();

	/** px/ms */
	const FLICK = 0.5;

	let sheetEl = $state<HTMLElement>();
	let height = $state(0);
	let dragging = $state(false);

	// Offset in px below the open position.
	const y = uiSpring(0, springs.sheet);

	const shown = $derived(height > 0 && y.current < height - 1);

	// Lifts the mobile notice above this edge.
	const lift = Symbol();
	$effect(() => setSheetLift(lift, height ? height - y.current : 0));
	$effect(() => () => setSheetLift(lift, 0));

	let startPointerY = 0;
	let startOffset = 0;
	let lastPointerY = 0;
	let lastTime = 0;
	let velocity = 0;

	// Content gated on `open` or on live data resizes the sheet while it's parked, and a
	// stale height leaves the difference showing above the screen edge.
	$effect(() => {
		if (!sheetEl) return;
		const el = sheetEl;
		const ro = new ResizeObserver(() => {
			const h = el.offsetHeight;
			if (h === height) return;
			const first = height === 0;
			height = h;
			if (dragging) return;
			if (first) void y.set(open ? 0 : h, { instant: true });
			else if (!open) void y.set(h, { instant: true });
		});
		// The keys change the foot's safe-area padding without moving the content
		// box, which a content-box observer would miss.
		ro.observe(el, { box: 'border-box' });
		return () => ro.disconnect();
	});

	// Content gated on `open` mounts in the same flush that opens the sheet, before the
	// ResizeObserver runs, so measure here.
	$effect(() => {
		if (!sheetEl || !height || dragging) return;
		if (open) {
			// The sheet resizes under a keyboard while it's open, and re-parking an open
			// sheet would close it at once.
			const parked = y.current >= height;
			const h = sheetEl.offsetHeight;
			if (h !== height) {
				height = h;
				if (parked) void y.set(h, { instant: true });
			}
			y.target = 0;
		} else {
			y.target = height;
		}
	});

	function onpointerdown(e: WithTarget<PointerEvent, HTMLDivElement>) {
		dragging = true;
		startPointerY = lastPointerY = e.clientY;
		startOffset = y.current;
		lastTime = e.timeStamp;
		velocity = 0;
		e.currentTarget.setPointerCapture(e.pointerId);
	}

	function onpointermove(e: PointerEvent) {
		if (!dragging) return;
		const dt = e.timeStamp - lastTime;
		if (dt > 0) velocity = (e.clientY - lastPointerY) / dt;
		lastPointerY = e.clientY;
		lastTime = e.timeStamp;
		void y.set(Math.max(0, startOffset + (e.clientY - startPointerY)), { instant: true });
	}

	function onpointerup() {
		if (!dragging) return;
		dragging = false;
		if (velocity > FLICK) open = false;
		else if (velocity < -FLICK) open = true;
		else open = y.current < height / 2;
		y.target = open ? 0 : height;
	}

	function onkeydown(e: KeyboardEvent) {
		if (open && isEscChord(e) && !session.required) open = false;
	}

	// A click fires after a drag that ends where it started, so an onclick
	// on the handle would close the sheet on a nudge-and-release.
	function onhandlekey(e: KeyboardEvent) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			open = false;
		}
	}
</script>

<svelte:window {onkeydown} />

<div
	class="backdrop"
	class:visible={shown}
	style:opacity={height ? 1 - y.current / height : 0}
	onclick={() => (open = false)}
	aria-hidden="true"
></div>

<section
	bind:this={sheetEl}
	class="sheet"
	class:shown
	role={open ? 'dialog' : undefined}
	aria-modal={open ? 'true' : undefined}
	inert={!open}
	style:transform="translate3d(0, {y.current}px, 0)"
	style:visibility={height ? 'visible' : 'hidden'}
>
	<div
		class="handle"
		role="button"
		tabindex="0"
		aria-label="close"
		{onpointerdown}
		{onpointermove}
		{onpointerup}
		onpointercancel={onpointerup}
		onkeydown={onhandlekey}
	>
		<div class="grabber"></div>
	</div>
	{@render children()}
</section>

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		z-index: var(--z-overlay);
		background: rgb(0 0 0 / 0.4);
		pointer-events: none;
	}
	.backdrop.visible {
		pointer-events: auto;
	}

	/* While the keys are up, the containing block is the mobile shell
	   (mobile/keyboard.ts), fitted to the strip above the keys, so `bottom: 0`
	   is their top edge and 100% is the strip's height. */
	.sheet {
		position: fixed;
		inset-inline: 0;
		bottom: 0;
		z-index: var(--z-overlay);
		max-height: min(85dvh, calc(100% - var(--safe-top)));
		display: flex;
		flex-direction: column;
		background: var(--surface);
		border-radius: var(--radius-lg) var(--radius-lg) 0 0;
		/* the home indicator's inset is under the keys while they're up */
		padding-bottom: var(--safe-foot, var(--safe-bottom));
		will-change: transform;
	}
	/* A parked sheet is just below the screen, where its shadow would fall
	   on the rail. */
	.sheet.shown {
		box-shadow: 0 -12px 40px var(--sheet-shadow);
	}
	.handle {
		touch-action: none;
		cursor: grab;
		padding: var(--space-3) 0;
		min-height: var(--tap-target);
		display: grid;
		place-items: center;
	}
	.grabber {
		width: 36px;
		height: 5px;
		border-radius: var(--radius-full);
		background: var(--hairline);
	}
</style>
