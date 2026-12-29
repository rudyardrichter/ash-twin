/**
 *   node scripts/favicon.mjs static/favicon.svg
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ash, ember, sandColumn } from '../src/lib/twins.js';

const S = 512;
export const GROUND = '#F6F2E9';
const ASH = '#5C6E55';
const EMBER = '#A8763E';
const SAND = '#BC9459';

// No prefers-color-scheme block, and every color is a literal. An SVG loaded as
// an icon can't read the page's tokens, and an OS-level media query would
// contradict the theme the user picked in prefs.svelte.ts.
//
// Pass `radius` 0 for the full-bleed icons a platform masks itself.
export function twinsSvg({ pad = 0.12, radius = 114 } = {}) {
	const lo = ash.c - ash.r,
		hi = ember.c + ember.r;
	const k = (S - 2 * S * pad) / (hi - lo);
	const at = (v) => (S * pad + (v - lo) * k).toFixed(2);
	const u = Math.SQRT1_2;
	const pt = (c, along, across) =>
		`${at(c + (along - across) * u)},${at(c + (along + across) * u)}`;
	const column = sandColumn(ash.r, ember.r, (ember.c - ash.c) / u, 0, (x, y) => pt(ash.c, x, y));
	const planet = (p, fill) =>
		`<circle cx="${at(p.c)}" cy="${at(p.c)}" r="${(p.r * k).toFixed(2)}" fill="${fill}"/>`;

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${S}" height="${S}">
<title>Ash Twin</title>
<rect width="${S}" height="${S}" rx="${radius}" ry="${radius}" fill="${GROUND}"/>
<path fill="${SAND}" d="${column}"/>
${planet(ash, ASH)}
${planet(ember, EMBER)}
</svg>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const out = process.argv[2];
	if (!out) throw new Error('usage: node scripts/favicon.mjs <out.svg>');
	const svg = twinsSvg();
	writeFileSync(out, svg);
	console.log(`${out}  ${Buffer.byteLength(svg)} B`);
}
