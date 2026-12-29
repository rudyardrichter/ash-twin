import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { GROUND, MONOS, SERIFS, monoVariations } from './prefs.svelte';

const tokens = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');

function token(name: string): string {
	return tokens.match(new RegExp(`\\n\\t${name}:\\s*([^;]+);`))?.[1]?.trim() ?? '';
}

// A drift between tokens.css's default and the value prefs stamps in only
// shows as a flicker on a cold load.
describe('the defaults tokens.css paints before prefs applies', () => {
	it('sets --mono-edit to the first editor mono', () => {
		expect(token('--mono-edit')).toBe(MONOS[0]!.stack);
	});

	// Reordering `MONOS` to open on Recursive while this stays `normal` paints its
	// MONO=0 default, which is a proportional sans in a monospace editor.
	it('sets --mono-edit-vf to the axes that first mono needs', () => {
		expect(token('--mono-edit-vf')).toBe(monoVariations(MONOS[0]!.stack));
	});

	it('sets --serif to the first note serif', () => {
		expect(token('--serif')).toBe(SERIFS[0]![1]);
	});
});

// The browser's chrome takes its color from the metas, and a ground that
// differs from the page's shows as a band above it.
describe('the ground that the theme-color metas repeat', () => {
	const html = readFileSync(new URL('../../app.html', import.meta.url), 'utf8');

	it('is --ground in tokens.css', () => {
		expect(token('--ground')).toBe(`light-dark(${GROUND.light}, ${GROUND.dark})`);
	});

	it.each(['light', 'dark'] as const)('is the %s meta of app.html', (scheme) => {
		expect(html).toContain(`media="(prefers-color-scheme: ${scheme})" content="${GROUND[scheme]}"`);
	});
});

describe('monoVariations', () => {
	it('pins the MONO axis for Recursive and nothing else', () => {
		for (const m of MONOS) {
			expect(monoVariations(m.stack)).toBe(m.variations ?? 'normal');
		}
		expect(MONOS.filter((m) => m.variations)).toHaveLength(1);
	});

	it('falls back to normal for an unknown stack', () => {
		expect(monoVariations('nonesuch, monospace')).toBe('normal');
	});
});
