// The format bar calls these once a frame while the selection moves.

import { bench, describe } from 'vitest';

import { kindOf, marksAt, toggleMark } from './format';

describe('format', () => {
	const para = (
		'plain **strong _nested em_ tail** more [[Bench Note 00001]] and ' +
		'[ext](https://example.com/path) plus `code span` then ~~struck~~ ' +
		'and a bare https://example.com/url word '
	).repeat(16);
	const mid = para.length >> 1;

	bench('formats/heavy_paragraph', () => {
		marksAt(para, mid, mid);
		kindOf(para);
	});

	bench('toggleMark/heavy_paragraph', () => {
		toggleMark(para, mid, mid + 12, 'strong');
	});
});
