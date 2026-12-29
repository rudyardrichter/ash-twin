// The image box comes from the reference, so it must be the same before,
// during and after the bytes arrive. The app's stylesheets are imported in
// +layout.svelte's order; without them the box isn't border-box and
// `--hairline` is undefined, so the measured box isn't the one the app draws.

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { items } from '$lib/blobs/images-db';

import vectorFile from '../../../../docs/blob-name.vectors.json';
import '../../routes/layout.css';
import '$lib/styles/tokens.css';
import '$lib/styles/base.css';

import ImageBlock from './ImageBlock.svelte';
import { parseBlocks, type Block } from './md';
import { notes } from './store.svelte';

/** A real 4x2 PNG, so the loaded box comes from bytes and not from the
    attributes alone. */
const PNG_4X2 = `data:image/png;base64,${vectorFile.vectors[0]!.bytes_b64}`;

const NAME = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-64x32.png';

/** A plaintext note, so its block requests the line's name. */
const NOTE = 'image-block-note';

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

beforeAll(async () => {
	notes.insertLocal({
		id: NOTE,
		title: NOTE,
		body: '',
		tags: [],
		created_at: '2026-11-01T00:00:00.000Z',
		updated_at: '2026-11-01T00:00:00.000Z'
	});
	// With the outbox read first, the block's first render doesn't find an
	// item with the image.
	await items();
});

function render(
	line: string,
	props: { cur?: boolean; attrs?: Record<string, string | number | undefined> } = {},
	width = '400px'
) {
	const block = parseBlocks(line)[0] as Extract<Block, { kind: 'image' }>;
	expect(block.kind).toBe('image');
	target = document.createElement('div');
	target.style.width = width;
	document.body.append(target);
	app = mount(ImageBlock, { target, props: { block, note: NOTE, attrs: {}, ...props } });
	flushSync();
	return {
		wrapper: target.querySelector('.img-block') as HTMLElement,
		img: () => target!.querySelector('img') as HTMLImageElement,
		placeholder: () => target!.querySelector('[role="img"]') as HTMLElement | null
	};
}

/** Loads the fixture bytes instead of a fetch that the test server would 404. */
async function load(img: HTMLImageElement) {
	const done = new Promise((res) => img.addEventListener('load', res, { once: true }));
	img.src = PNG_4X2;
	await done;
	flushSync();
}

afterEach(() => {
	vi.useRealTimers();
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
});

describe('ImageBlock', () => {
	it('reserves the box from the reference and asks for the bytes lazily', () => {
		const { img } = render(`![teglon sweep](${NAME})`);
		expect(img()).toMatchObject({
			alt: 'teglon sweep',
			loading: 'lazy',
			decoding: 'async'
		});
		expect(img().getAttribute('src')).toBe(`/api/blobs/${NAME}`);
		expect(img().getAttribute('width')).toBe('64');
		expect(img().getAttribute('height')).toBe('32');
	});

	it("carries the source line and the renderer's own addressing", () => {
		const line = `![teglon sweep](${NAME})`;
		const { wrapper } = render(line, { cur: true, attrs: { 'data-stop': 3 } });
		expect(wrapper.dataset.md).toBe(line);
		expect(wrapper.dataset.stop).toBe('3');
		expect(wrapper.classList.contains('blk-cur')).toBe(true);
	});

	it('draws the placeholder at the loaded image box', async () => {
		const { wrapper, img, placeholder } = render(`![sweep](${NAME})`);
		await load(img());
		expect(placeholder()).toBeNull();
		const loaded = img().getBoundingClientRect();
		// the reference's dims; under the app's border-box the hairline is
		// drawn inside them
		expect([loaded.width, loaded.height]).toEqual([64, 32]);
		const tall = wrapper.getBoundingClientRect().height;

		img().dispatchEvent(new Event('error'));
		flushSync();
		const missing = placeholder()!.getBoundingClientRect();
		expect([missing.width, missing.height]).toEqual([loaded.width, loaded.height]);
		// stops are measured on the wrapper, so it must not move
		expect(wrapper.getBoundingClientRect().height).toBe(tall);
	});

	// Two ratio sources round apart when the measure scales the image down,
	// and the box would move a pixel when the bytes load.
	it('keeps the two states identical when the measure shrinks the image', async () => {
		const { img, placeholder } = render(`![sweep](${'a'.repeat(32)}-642x402.png)`, {}, '640px');
		await load(img());
		const loaded = img().getBoundingClientRect();
		expect(loaded.width).toBe(640);

		img().dispatchEvent(new Event('error'));
		flushSync();
		const missing = placeholder()!.getBoundingClientRect();
		expect([missing.width, missing.height]).toEqual([loaded.width, loaded.height]);
	});

	// The server serves the object by hash alone, so a reference's dims can
	// disagree with its bytes.
	it('keeps the reference box when the bytes disagree with it', async () => {
		// the fixture is 4x2, so 64x20 is a ratio the bytes don't have
		const { img } = render(`![sweep](${'a'.repeat(32)}-64x20.png)`);
		const reserved = img().getBoundingClientRect();
		expect([reserved.width, reserved.height]).toEqual([64, 20]);
		await load(img());
		const after = img().getBoundingClientRect();
		expect([after.width, after.height]).toEqual([reserved.width, reserved.height]);
	});

	it('labels the placeholder with the alt, or the word image without one', () => {
		const withAlt = render(`![teglon sweep](${NAME})`);
		withAlt.img().dispatchEvent(new Event('error'));
		flushSync();
		expect(withAlt.placeholder()?.getAttribute('aria-label')).toBe('teglon sweep');
		void unmount(app!);
		app = null;
		target!.remove();

		const bare = render(`![](${NAME})`);
		bare.img().dispatchEvent(new Event('error'));
		flushSync();
		expect(bare.placeholder()?.getAttribute('aria-label')).toBe('image');
	});

	// A rendered alt would add caret positions to a block that has no text.
	// The mobile tap resolver discards the template whitespace under a div.
	it("doesn't render any text of its own, loaded or not", () => {
		const { wrapper, img } = render(`![teglon sweep](${NAME})`);
		const texts = () => {
			const walk = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
			const out: string[] = [];
			for (let t = walk.nextNode(); t; t = walk.nextNode()) out.push(t.nodeValue ?? '');
			return out;
		};
		expect(texts().every((t) => !t.trim())).toBe(true);
		img().dispatchEvent(new Event('error'));
		flushSync();
		expect(texts().every((t) => !t.trim())).toBe(true);
	});

	// A reference can sync before its bytes, so the block retries on its own.
	// The src doesn't change, so a retry requests the same cached URL.
	it('retries a missing image on a doubling backoff, without touching the src', () => {
		vi.useFakeTimers();
		const { img } = render(`![sweep](${NAME})`);
		const first = img();
		first.dispatchEvent(new Event('error'));
		flushSync();

		vi.advanceTimersByTime(4999);
		flushSync();
		expect(img()).toBe(first);

		vi.advanceTimersByTime(1);
		flushSync();
		const second = img();
		expect(second).not.toBe(first);
		expect(second.getAttribute('src')).toBe(`/api/blobs/${NAME}`);

		second.dispatchEvent(new Event('error'));
		flushSync();
		vi.advanceTimersByTime(9999);
		flushSync();
		expect(img()).toBe(second);
		vi.advanceTimersByTime(1);
		flushSync();
		expect(img()).not.toBe(second);
	});

	// The next retry waits for a real failure, not a timer; otherwise a large
	// image over a slow link is torn down mid-download.
	it('never tears down a retry that has not failed yet', () => {
		vi.useFakeTimers();
		const { img } = render(`![sweep](${NAME})`);
		img().dispatchEvent(new Event('error'));
		flushSync();
		vi.advanceTimersByTime(5000);
		flushSync();
		const retrying = img();

		vi.advanceTimersByTime(10 * 60_000);
		flushSync();
		expect(img()).toBe(retrying);
		expect(vi.getTimerCount()).toBe(0);
	});

	// Bytes that loaded once are on the server, so a later failure shouldn't
	// wait out the previous run's longer backoff.
	it('restarts the backoff at five seconds after a load', async () => {
		const { img, placeholder } = render(`![sweep](${NAME})`);
		img().dispatchEvent(new Event('error'));
		flushSync();
		await load(img());
		expect(placeholder()).toBeNull();

		vi.useFakeTimers();
		const healed = img();
		healed.dispatchEvent(new Event('error'));
		flushSync();
		vi.advanceTimersByTime(5000);
		flushSync();
		expect(img()).not.toBe(healed);
	});

	// Otherwise a screen reader announces two images with the same label.
	it('takes the failed image out of the accessibility tree', () => {
		const { img, placeholder } = render(`![teglon sweep](${NAME})`);
		expect(img().getAttribute('aria-hidden')).toBeNull();
		img().dispatchEvent(new Event('error'));
		flushSync();
		expect(img().getAttribute('aria-hidden')).toBe('true');
		expect(placeholder()?.getAttribute('aria-label')).toBe('teglon sweep');
	});

	it('stops retrying once unmounted', () => {
		vi.useFakeTimers();
		const { img } = render(`![sweep](${NAME})`);
		img().dispatchEvent(new Event('error'));
		flushSync();
		void unmount(app!);
		app = null;
		expect(vi.getTimerCount()).toBe(0);
	});
});
