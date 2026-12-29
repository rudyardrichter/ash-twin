import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import { PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';

import Crest from './Crest.svelte';

const BODY = Array.from({ length: 12 }, (_, i) => `Sentence ${i} of the body runs on.`).join(' ');

const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
let mounted: { host: HTMLElement; comp: ReturnType<typeof mount> }[] = [];

function crest(boxW: number, width?: number) {
	const host = document.createElement('div');
	host.style.cssText = `position:relative;overflow:hidden;width:${boxW}px;height:44px`;
	document.body.append(host);
	const comp = mount(Crest, {
		target: host,
		props: {
			seed: 'crest-spec',
			title: 'A title',
			body: BODY,
			created: '2026-01-01T00:00:00Z',
			author: { name: 'dev', color: '#3366cc' },
			width
		}
	});
	mounted.push({ host, comp });
	return host;
}

/** The alpha of every device pixel of the box, read off the crest's canvas. */
function alpha(host: HTMLElement) {
	const canvas = host.querySelector('canvas')!;
	const box = canvas.getBoundingClientRect();
	const scale = canvas.width / box.width;
	const x = Math.round((host.getBoundingClientRect().left - box.left) * scale);
	const w = Math.round(host.clientWidth * scale);
	const data = canvas.getContext('2d')!.getImageData(x, 0, w, canvas.height).data;
	return data.filter((_, i) => i % 4 === 3);
}

afterEach(() => {
	for (const { host, comp } of mounted) {
		void unmount(comp);
		host.remove();
	}
	mounted = [];
});

describe('a crest on the dark ground', () => {
	afterEach(() => prefs.set('theme', PREF_DEFAULTS.theme));

	it('glows in its author hue, by a filter on the canvas', () => {
		prefs.set('theme', 'dark');
		const canvas = crest(470, 470).querySelector('canvas')!;
		expect(canvas.style.getPropertyValue('--author')).toBe('#3366cc');
		expect(getComputedStyle(canvas).filter).toContain('drop-shadow');
		prefs.set('theme', 'light');
		flushSync();
		expect(getComputedStyle(canvas).filter).toBe('none');
	});
});

describe('a crest given the width its box settles at', () => {
	// The tweening boxes are in the same 64px band as 470, so both crests lay out alike.
	for (const [boxW, width] of [
		[300, 300],
		[470, 470],
		[700, 700],
		[455, 470],
		[500, 470]
	] as const)
		it(`paints a ${boxW}px box that settles at ${width}px as a crest that measures the box does`, async () => {
			const given = crest(boxW, width);
			const measured = crest(boxW);
			for (let i = 0; i < 3; i++) await frame();
			const a = alpha(given);
			const b = alpha(measured);
			expect(a.length).toBe(b.length);
			const ink = b.filter((v) => v > 0).length;
			const off = b.filter((v, i) => Math.abs(v - a[i]!) > 8).length;
			expect(ink).toBeGreaterThan(500);
			expect(off).toBe(0);
		});
});
