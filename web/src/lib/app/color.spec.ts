import { describe, expect, it } from 'vitest';

import { inkOf } from '$lib/nomai/paint';

import { allowed, defaultHue, hueHex, MACHINERY, PALETTE } from './color.svelte';
import vector from './hue-hex.json';

describe('PALETTE', () => {
	it('only holds hues the server accepts', () => {
		for (const [, h] of PALETTE) expect(allowed(h), `hue ${h}`).toBe(true);
	});
});

describe('allowed', () => {
	it('refuses the machinery band, its edges included, and anything out of range', () => {
		for (const h of [MACHINERY.from, 230, MACHINERY.to, 360, -1, 12.5])
			expect(allowed(h)).toBe(false);
		for (const h of [0, MACHINERY.from - 1, MACHINERY.to + 1, 359]) expect(allowed(h)).toBe(true);
	});
});

describe('defaultHue', () => {
	it('is a palette hue and the same for the same handle', () => {
		const hues = PALETTE.map(([, h]) => h);
		for (const handle of ['ada', 'bob', '', 'x'.repeat(64)]) {
			expect(hues).toContain(defaultHue(handle));
			expect(defaultHue(handle)).toBe(defaultHue(handle));
		}
	});
});

describe('hueHex', () => {
	it('agrees with the server, which stamps presence with the same vector', () => {
		for (const [h, hex] of Object.entries(vector)) expect(hueHex(Number(h)), `hue ${h}`).toBe(hex);
	});

	it('round-trips through the crest as the same hue', () => {
		for (const [, h] of PALETTE) {
			const ink = inkOf(hueHex(h), false).line;
			const got = Number(/hsl\((\d+)/.exec(ink)![1]);
			// Eight bits a channel cost a degree or two.
			expect(Math.min(Math.abs(got - h), 360 - Math.abs(got - h))).toBeLessThanOrEqual(2);
		}
	});
});
