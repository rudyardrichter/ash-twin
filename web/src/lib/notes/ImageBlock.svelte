<!-- Both renderers key their block loop by index, so a caller must wrap this
     in `{#key block.name}` or an instance given a different reference keeps
     the old one's failures. -->
<script lang="ts">
	import { onDestroy, untrack } from 'svelte';

	import { draw, drawNow } from '$lib/blobs/draw';
	import { onItems } from '$lib/blobs/images-db';
	import { imageLineText } from '$lib/blobs/name';
	import { onKeys } from '$lib/keys/state.svelte';

	import type { Block } from './md';
	import { notes } from './store.svelte';

	let {
		block,
		note,
		cur = false,
		attrs
	}: {
		block: Extract<Block, { kind: 'image' }>;
		/** The id of the note that has the line. */
		note: string;
		cur?: boolean;
		attrs: Record<string, string | number | undefined>;
	} = $props();

	/** A reference often syncs ahead of its bytes, and the image must appear
	    without reopening the pane. */
	const RETRY_FIRST_MS = 5_000;
	const RETRY_CAP_MS = 120_000;

	/** Waiting on `attempt` instead would let the next tick tear down a retry
	    still downloading, so a slow image could never finish. */
	let failures = $state(0);
	let attempt = $state(0);
	const missing = $derived(failures > 0);

	interface Shown {
		src: string;
		own: boolean;
	}

	const row = $derived(notes.byId(note));
	const plain = $derived(row !== undefined && row.encrypted !== true && row.refused === undefined);
	const refused = $derived(row?.refused !== undefined);
	const known = $derived(row !== undefined);
	/** The value of an image entry doesn't change, so the names are enough. */
	const entries = $derived(
		Object.keys(row?.images ?? {})
			.sort()
			.join()
	);
	let nudges = $state(0);
	const request = (): Shown => ({ src: `/api/blobs/${block.name}`, own: false });
	// Set in the first render, so a note the server can read requests its
	// image without waiting for the outbox.
	let shown = $state.raw<Shown | null>(
		untrack(() => (drawNow(block.name, plain) === 'request' ? request() : null))
	);

	$effect(() => {
		const stop = [
			onItems((name, item) => {
				if (name === block.name && item?.notes[note]) nudges++;
			}),
			onKeys((event) => {
				if (event === 'key') nudges++;
			})
		];
		return () => stop.forEach((f) => f());
	});

	$effect(() => {
		// Only read so that a change of each starts a try.
		void [attempt, nudges, refused, entries, known];
		const name = block.name;
		const facts = { plain, images: untrack(() => row?.images) };
		// The bytes of a name are the same from every place.
		if (untrack(() => shown?.own)) return;
		let stale = false;
		draw(note, name, facts).then(
			(drawn) => {
				if (stale) return;
				if (drawn === 'request') shown = untrack(() => (shown?.own === false ? shown : request()));
				else if (drawn) shown = { src: URL.createObjectURL(drawn), own: true };
				else {
					shown = null;
					failures++;
				}
			},
			() => {
				if (!stale) failures++;
			}
		);
		return () => {
			stale = true;
		};
	});

	onDestroy(() => {
		if (shown?.own) URL.revokeObjectURL(shown.src);
	});

	$effect(() => {
		if (!failures) return;
		const wait = Math.min(RETRY_CAP_MS, RETRY_FIRST_MS * 2 ** (failures - 1));
		const timer = setTimeout(() => attempt++, wait);
		return () => clearTimeout(timer);
	});
</script>

<div
	class="img-block"
	class:blk-cur={cur}
	{...attrs}
	data-md={imageLineText(block)}
	style:--box-w="{block.w}px"
	style:--box-ratio="{block.w} / {block.h}"
>
	{#if shown}
		<!-- The src of a request stays exact; a cache-busting parameter would
		     miss the cached bytes forever. -->
		{#key shown.own || attempt}
			<img
				class:retry={missing}
				src={shown.src}
				width={block.w}
				height={block.h}
				alt={block.alt}
				aria-hidden={missing || undefined}
				loading="lazy"
				decoding="async"
				onload={() => (failures = 0)}
				onerror={() => failures++}
			/>
		{/key}
	{:else if !missing}
		<div class="hold"></div>
	{/if}
	{#if missing}
		<!-- CSS draws the label; never write it into the DOM. An image block
		     doesn't render any source characters, and a mobile tap places its
		     caret by walking the text nodes. -->
		<div class="ph" role="img" aria-label={block.alt || 'image'}></div>
	{/if}
</div>

<style>
	.img-block {
		/* anchors the retrying image, which must not take the placeholder's space */
		position: relative;
	}
	/* With an `auto` ratio the decoded bytes would size the box and reflow the
	   page. */
	.img-block img,
	.hold,
	.ph {
		width: var(--box-w);
		max-width: 100%;
		height: auto;
		aspect-ratio: var(--box-ratio);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
	}
	.img-block img {
		display: block;
	}
	/* Missing bytes are a fact about the image, not an error the reader has to
	   act on. */
	.ph {
		display: flex;
		align-items: center;
		justify-content: center;
		overflow: hidden;
		background:
			repeating-linear-gradient(
				45deg,
				transparent 0 14px,
				color-mix(in srgb, var(--hairline) 20%, transparent) 14px 15px
			),
			var(--ground);
	}
	.ph::after {
		content: attr(aria-label);
		min-width: 0;
		padding: 0 8px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font: 400 calc(11.5px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
	.img-block img.retry {
		position: absolute;
		top: 0;
		left: 0;
		opacity: 0;
		pointer-events: none;
	}
</style>
