import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { MONOS, SERIFS } from '$lib/app/prefs.svelte';

import { OUT, renderFontsCss } from '../../../scripts/fonts.mjs';

/** The first family in a stack, which is the one that must be declared. */
const leading = (stack: string) => stack.match(/^'([^']+)'/)?.[1];

describe('fonts.css', () => {
	it('matches what scripts/fonts.mjs generates from the installed packages', async () => {
		expect(readFileSync(OUT, 'utf8')).toBe(await renderFontsCss());
	});

	it('declares every family the settings rows can select', () => {
		const css = readFileSync(OUT, 'utf8');
		const wanted = [
			...SERIFS.map(([, stack]) => leading(stack)),
			...MONOS.map((m) => leading(m.stack)),
			'IBM Plex Sans',
			'IBM Plex Mono'
		].filter((f): f is string => Boolean(f));
		for (const family of new Set(wanted)) {
			expect(css, `no @font-face for ${family}`).toContain(`font-family: '${family}'`);
		}
	});

	it('references woff2 and nothing else', () => {
		const urls = [...readFileSync(OUT, 'utf8').matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]!);
		expect(urls.length).toBeGreaterThan(0);
		expect(urls.filter((u) => !u.endsWith('.woff2'))).toEqual([]);
	});

	it('names files that exist', () => {
		const urls = [...readFileSync(OUT, 'utf8').matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]!);
		const missing = urls.filter(
			(u) =>
				!existsSync(
					u.startsWith('.')
						? resolve(dirname(OUT), u)
						: resolve(dirname(OUT), '../../../node_modules', u)
				)
		);
		expect(missing).toEqual([]);
	});
});
