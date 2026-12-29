import { bench, describe } from 'vitest';

import { makeMarkdown } from '$lib/bench/corpus';
import { allFoldLines, foldCounts, parseBlocks, parseBlocksRaw, parseInline } from './md';

describe('md', () => {
	for (const kb of [1, 10, 100]) {
		// parseBlocks memoizes recent bodies, so benching it would measure the memo
		const doc = makeMarkdown(kb * 1024);
		bench(`parseBlocks/body_kb/${kb}`, () => {
			parseBlocksRaw(doc);
		});
	}

	{
		const doc = makeMarkdown(10 * 1024);
		parseBlocks(doc);
		// The memo hit is the per-keystroke path in normal mode.
		bench('parseBlocks/memo_hit', () => {
			parseBlocks(doc);
		});
	}

	const line = (
		'plain **strong *nested em* tail** more [[Bench Note 00001]] and ' +
		'[ext](https://example.com/path) plus `code span` then ~~struck~~ ' +
		'and a bare https://example.com/url word '
	).repeat(40);
	bench('parseInline/heavy_line', () => {
		parseInline(line);
	});

	const blocks = parseBlocks(makeMarkdown(10 * 1024));
	bench('allFoldLines/body_kb/10', () => {
		allFoldLines(blocks);
	});

	// Each fold counts its whole subtree, so a note's cost is this times the
	// nesting depth.
	const lists = blocks.filter((b) => b.kind === 'list');
	bench('foldCounts/body_kb/10', () => {
		for (const b of lists) foldCounts(b.items);
	});
});
