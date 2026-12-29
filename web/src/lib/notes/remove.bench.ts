// One key over a selection of rendered text runs one of these on the note's
// body: a remove, a typed character, a mark, or the map of one end.

import { bench, describe } from 'vitest';

import { markRange } from './format';
import { removeRange } from './remove';
import { lineSpan, segments, sourceStart } from './segments';

const P = 'The **north shelf** is dry at low tide, see [[Old pier]] and the rest of the line.';

describe('selection', () => {
	for (const [name, size] of [
		['1kb', 1_000],
		['100kb', 100_000]
	] as const) {
		const n = Math.ceil(size / (P.length + 2));
		const body = Array.from({ length: n }, () => P).join('\n\n');
		const mid = n >> 1;
		const start = mid * (P.length + 2);
		const from = start + P.indexOf('dry');
		const to = start + P.length + 2 + P.indexOf('low');

		bench(`remove/${name}`, () => {
			removeRange(body, from, to, '', []);
		});

		bench(`type/${name}`, () => {
			removeRange(body, from, to, 'x', []);
		});

		bench(`mark/${name}`, () => {
			markRange(body, from, to, 'strong');
		});

		bench(`map/${name}`, () => {
			sourceStart(segments(body, lineSpan(body, mid * 2, mid * 2), true), 8);
		});
	}
});
