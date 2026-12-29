import { describe, expect, it } from 'vitest';

import { COL_STRIP, SPINE_COLS, SPINE_W, packSpines } from './spines';

const labels = (n: number) => Array.from({ length: n }, (_, i) => `Pane number ${i} title text`);

describe('packSpines', () => {
	const H = 900;

	it('positions exactly the first `count` tabs', () => {
		const { pos } = packSpines(labels(10), H, 4);
		for (let i = 0; i < 4; i++) expect(pos[i]).toBeDefined();
		for (let i = 4; i < 10; i++) expect(pos[i]).toBeUndefined();
	});

	it('is prefix-stable: paging the window never moves a surviving tab', () => {
		const ls = labels(30);
		const a = packSpines(ls, H, 12);
		const b = packSpines(ls, H, 13);
		for (let i = 0; i < 12; i++) {
			expect(b.pos[i]!.top).toBeCloseTo(a.pos[i]!.top, 6);
			expect(b.pos[i]!.h).toBeCloseTo(a.pos[i]!.h, 6);
			expect(b.pos[i]!.col).toBe(a.pos[i]!.col);
		}
	});

	it('buys a scaled title the room it needs', () => {
		const one = packSpines(labels(3), H, 3).pos;
		const big = packSpines(labels(3), H, 3, 1.5).pos;
		for (let i = 0; i < 3; i++) expect(big[i]!.h).toBeGreaterThan(one[i]!.h);
	});

	it('bottom-anchors each column: the deepest tab sits on the floor', () => {
		const { pos } = packSpines(labels(6), H, 6);
		const floor = pos.filter((p) => p.col === 0).reduce((max, p) => Math.max(max, p.top + p.h), 0);
		expect(floor).toBeCloseTo(H, 6);
	});

	it('tabs in a column never overlap', () => {
		const { pos, ncols } = packSpines(labels(25), H, 25);
		for (let c = 0; c < ncols; c++) {
			const col = pos.filter((p) => p?.col === c).sort((a, b) => a.top - b.top);
			for (let i = 1; i < col.length; i++) {
				expect(col[i]!.top).toBeGreaterThanOrEqual(col[i - 1]!.top + col[i - 1]!.h - 1e-6);
			}
		}
	});

	it('collapses deeper columns to peeking strips', () => {
		const many = packSpines(labels(60), H, 60);
		expect(many.ncols).toBeGreaterThan(SPINE_COLS);
		expect(many.gutW).toBeLessThanOrEqual(
			SPINE_COLS * SPINE_W + (many.ncols - SPINE_COLS) * COL_STRIP
		);
		for (let c = 1; c < many.ncols; c++) {
			expect(many.colX[c]).toBeGreaterThanOrEqual(many.colX[c - 1]!);
		}
	});

	it('caps tab height at a third of the viewport', () => {
		const long = ['x'.repeat(500)];
		const { pos } = packSpines(long, H, 1);
		expect(pos[0]!.h).toBeLessThanOrEqual(H / 3 + 1e-6);
	});
});
