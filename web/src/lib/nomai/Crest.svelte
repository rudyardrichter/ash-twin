<!-- Position it with a `position: relative; overflow: hidden` parent; the crest
     covers that box and is behind the parent's content (which takes z-index 2).
     The visible title stays in the parent, since a band's height comes from its
     heading and an `<input>` can't size itself to its value. -->
<script lang="ts">
	import { untrack, type Snippet } from 'svelte';

	import { prefs } from '$lib/app/prefs.svelte';
	import type { Author } from '$lib/notes/author';

	import { inkOf, paint, pathsOf, UNOWNED } from './paint';
	import { bandOf, branchesOf, POLE_INSET, POLE_X, poleX, trunk } from './scene';

	let {
		seed,
		title,
		body = '',
		created = null,
		author = null,
		intensity = 1,
		width,
		sizer
	}: {
		seed: string;
		title: string;
		body?: string;
		/**
		 * With no creation time and no author nothing is fixed, and the body doesn't
		 * draw any branches.
		 */
		created?: string | null;
		author?: Author | null;
		intensity?: number;
		/** The width the parent settles at. */
		width?: number;
		/**
		 * A hidden copy of the title, in the same markup and class as the visible one.
		 * Its width is the plateau's width. Omit it and the fade is a bare ramp from
		 * the left border.
		 */
		sizer?: Snippet;
	} = $props();

	let canvas = $state<HTMLCanvasElement>();
	let w = $state(0);
	let h = $state(0);
	let osDark = $state(false);
	const dark = $derived(prefs.theme === 'dark' || (prefs.theme === 'system' && osDark));

	// Branches take milliseconds to place, so the body is laid after a pause in
	// typing. A new seed skips the wait, so a crest moved to another note lays
	// its body at once.
	let settled = $state(untrack(() => ({ seed, body })));
	$effect(() => {
		const next = { seed, body };
		const id = setTimeout(() => (settled = next), 250);
		return () => clearTimeout(id);
	});
	const laid = $derived(settled.seed === seed ? settled.body : body);

	const fixed = $derived([author?.name, created].filter(Boolean).join('\n'));
	const blank = $derived(!title.trim() && !body.trim());
	const band = $derived(bandOf(width ?? w));
	const shown = $derived(!blank && band > 0 && h > 0);
	const stem = $derived(shown ? [trunk({ fixed, title }, seed, band, h)] : []);
	const twigs = $derived(shown ? branchesOf(fixed, laid, seed, band, h) : []);
	const threads = $derived([...stem, ...twigs]);
	const paths = $derived(pathsOf(threads));
	// With `width`, the pole is painted at POLE_X and the canvas's `left` moves it
	// to poleX of the box's width, so nothing is laid out again as the box tweens.
	const dx = $derived(width === undefined ? poleX(w) - poleX(band) : POLE_X - poleX(band));

	$effect(() => {
		if (canvas && w && h)
			paint(canvas, w, h, dx, paths, inkOf(author?.color ?? UNOWNED, dark), intensity);
	});

	$effect(() => {
		const el = canvas;
		if (!el) return;
		const ro = new ResizeObserver((entries) => {
			const r = entries[0]?.contentRect;
			if (!r) return;
			w = r.width;
			h = r.height;
		});
		ro.observe(el);
		const mq = matchMedia('(prefers-color-scheme: dark)');
		osDark = mq.matches;
		const onScheme = () => (osDark = mq.matches);
		mq.addEventListener('change', onScheme);
		return () => {
			ro.disconnect();
			mq.removeEventListener('change', onScheme);
		};
	});
</script>

<!-- At least `width` wide, so the canvas keeps its size while the box widens to
     `width`. -->
<canvas
	bind:this={canvas}
	class:glow={dark}
	style:--author={author?.color ?? UNOWNED}
	aria-hidden="true"
	style:left={width === undefined
		? null
		: `calc(min(${POLE_X}px, 100% - ${POLE_INSET}px) - ${POLE_X}px)`}
	style:width={width === undefined ? null : `max(100%, ${POLE_X + POLE_INSET}px, ${width}px)`}
></canvas>
<div class="fade" aria-hidden="true">
	<div class="plateau">{@render sizer?.()}</div>
	<div class="ramp"></div>
</div>

<style>
	canvas {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		display: block;
		pointer-events: none;
	}
	/* The halo is a filter and not a canvas shadow, so a keystroke paints no more
	   for it. */
	canvas.glow {
		filter: drop-shadow(0 0 3px hsl(from var(--author) h 60% 62% / 0.9))
			drop-shadow(0 0 7px hsl(from var(--author) h 60% 62% / 0.5));
	}

	/* The plateau is as wide as the title, so every letter has the same cover.
	   Surfaces tune the fade through the --teg-fade-* properties. */
	.fade {
		position: absolute;
		inset: 0;
		z-index: 1;
		display: flex;
		pointer-events: none;
		/* soften the top and bottom, or a wide plateau reads as a rectangle */
		-webkit-mask-image: linear-gradient(
			to bottom,
			rgb(0 0 0 / 0.72) 0,
			#000 26%,
			#000 74%,
			rgb(0 0 0 / 0.72) 100%
		);
		mask-image: linear-gradient(
			to bottom,
			rgb(0 0 0 / 0.72) 0,
			#000 26%,
			#000 74%,
			rgb(0 0 0 / 0.72) 100%
		);
	}

	.plateau {
		flex: 0 1 auto;
		min-width: 0;
		/* `max-width` must include the padding, or the lead can shrink the ramp to a
		   sliver */
		box-sizing: border-box;
		/* the tail of a title wider than this is over the ramp, with less cover */
		max-width: calc(100% - var(--teg-fade-min-ramp, 25%));
		display: flex;
		align-items: center;
		overflow: hidden;
		white-space: nowrap;
		padding-left: var(--teg-fade-lead, var(--space-4));
		background: color-mix(
			in srgb,
			var(--teg-fade-paper, var(--ground)) var(--teg-fade-mix, 50%),
			transparent
		);
	}
	/* not `display: none`, which gives the plateau no width, or `opacity: 0`,
	   which still catches the caret */
	.plateau > :global(*) {
		visibility: hidden;
		margin: 0;
		flex: none;
	}

	/* 1 − smoothstep (sampled at eighths), so the alpha has no corner to show as a
	   line. Its percentages are of the ramp's width, so --teg-fade-return
	   doesn't depend on the title's length. */
	.ramp {
		flex: 1 1 0;
		min-width: 0;
		--r: var(--teg-fade-return, 33.333%);
		--p: var(--teg-fade-paper, var(--ground));
		--m: var(--teg-fade-mix, 50%);
		background: linear-gradient(
			to right,
			color-mix(in srgb, var(--p) var(--m), transparent) 0%,
			color-mix(in srgb, var(--p) calc(var(--m) * 0.957), transparent) calc(var(--r) * 0.125),
			color-mix(in srgb, var(--p) calc(var(--m) * 0.844), transparent) calc(var(--r) * 0.25),
			color-mix(in srgb, var(--p) calc(var(--m) * 0.684), transparent) calc(var(--r) * 0.375),
			color-mix(in srgb, var(--p) calc(var(--m) * 0.5), transparent) calc(var(--r) * 0.5),
			color-mix(in srgb, var(--p) calc(var(--m) * 0.316), transparent) calc(var(--r) * 0.625),
			color-mix(in srgb, var(--p) calc(var(--m) * 0.156), transparent) calc(var(--r) * 0.75),
			color-mix(in srgb, var(--p) calc(var(--m) * 0.043), transparent) calc(var(--r) * 0.875),
			transparent var(--r),
			transparent 100%
		);
	}
</style>
