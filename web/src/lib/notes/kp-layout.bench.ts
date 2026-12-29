// The measurer here is arithmetic, so these time the layout without DOM
// measurement.

import { bench, describe } from 'vitest';

import { layoutText, scanMarks } from '$lib/app/para-editor';
import { Breaker } from '$lib/kp/breaker';
import { makeHyphenator } from '$lib/kp/hyphen';
import type { Measure } from '$lib/kp/measure';
import { EN_US } from '$lib/kp/patterns-en';

import { parseInline } from './md';
import { layoutParagraph, type Leaf, type MeasureCtx } from './kp-layout';

const measure: MeasureCtx = {
	leaf: (leaf: Leaf, s: string) => s.length * 7.2 + (leaf.atom ? 8 : 0),
	space: () => 3.6,
	spaceStretch: 1.8,
	spaceShrink: 1.2
};

const sentence =
	'the quick **brown fox** jumps over the *lazy dog* near [[Bench Note 00001]] with `code` inline ';

describe('kp-layout', () => {
	for (const words of [40, 400]) {
		const inline = parseInline(sentence.repeat(Math.ceil(words / 16)));
		bench(`layoutParagraph/words/${words}`, () => {
			layoutParagraph(inline, 560, measure);
		});
	}

	// parseBlocks returns new Inline objects on any body change, so ticking one
	// checkbox lays out every row in the note again.
	const row = parseInline(sentence.split(' ').slice(0, 10).join(' '));
	bench('layoutParagraph/list-row', () => {
		layoutParagraph(row, 240, measure);
	});

	// The paragraph editor scans its marks and sets its source again on every
	// key.
	const source = sentence.repeat(25);
	const plain: Measure = (s) => s.length * 7.2;
	const bold: Measure = (s) => s.length * 7.8;
	const measures = [plain, bold, plain, bold, (s: string) => s.length * 7.5];
	const breaker = new Breaker();
	bench('layoutText/marked/words/400', () => {
		const face = new Uint8Array(source.length);
		scanMarks(source, 0, [], face);
		layoutText(source, 560, plain, breaker, null, true, { at: face, measures });
	});

	// Hyphenation gives the breaker several times the breakpoints. Only the
	// 'kp-hyphen' justify setting has that cost.
	const hyphenate = makeHyphenator(EN_US);
	for (const words of [40, 400]) {
		const inline = parseInline(sentence.repeat(Math.ceil(words / 16)));
		bench(`layoutParagraph/hyphenated/words/${words}`, () => {
			layoutParagraph(inline, 560, measure, { hyphenate });
		});
	}
});
