import { describe, expect, it } from 'vitest';

import {
	ACC_HEAD,
	ACC_TAIL,
	GUTTER_RESERVE,
	GUTTER_RENDER_MAX,
	GUTTER_RENDER_MIN,
	PANE_MIN,
	TAB_H,
	accTotal,
	accW,
	clampWindow,
	computeK,
	folderTabs,
	layoutWidths
} from './layout';

const labels = (n: number) => Array.from({ length: n }, (_, i) => `Note ${i} with a title`);

describe('computeK', () => {
	it('always fits at least one pane', () => {
		expect(computeK(320, 5)).toBe(1);
		expect(computeK(0, 1)).toBe(1);
	});

	it('only fits two panes when both panes and both gutters fit', () => {
		// 1208 is 2 * PANE_MIN + 2 * GUTTER_RESERVE
		expect(computeK(1207, 5)).toBe(1);
		expect(computeK(1208, 5)).toBe(2);
	});

	it('skips the gutter allowance when every pane is in the window', () => {
		expect(computeK(1120, 2)).toBe(2);
		expect(computeK(1120, 3)).toBe(1);
	});

	it('never exceeds the pane count', () => {
		expect(computeK(10_000, 3)).toBe(3);
	});
});

describe('clampWindow', () => {
	it('slides right just enough to contain focus', () => {
		expect(clampWindow(0, 4, 10, 2)).toBe(3);
	});

	it('slides left just enough to contain focus', () => {
		expect(clampWindow(5, 2, 10, 2)).toBe(2);
	});

	it('leaves a window already containing focus alone', () => {
		expect(clampWindow(3, 4, 10, 2)).toBe(3);
	});

	it('clamps to the stack bounds', () => {
		expect(clampWindow(9, 9, 10, 2)).toBe(8);
		expect(clampWindow(-1, 0, 10, 2)).toBe(0);
	});
});

describe('layoutWidths (folders)', () => {
	const base = { W: 1400, H: 900, mode: 'folders' as const, tabScale: 1 };

	it('visual footprint covers the stack width exactly', () => {
		// a gutter's covered sheets overlap in one column, so the widths don't sum to W
		const { widths, k, ws } = layoutWidths({ ...base, N: 8, ws: 3, focus: 4, labels: labels(8) });
		const gutL = ws > 0 ? widths[0]! : 0;
		const gutR = ws + k < 8 ? widths[7]! : 0;
		expect(gutL + k * widths[ws]! + gutR).toBeCloseTo(1400, 6);
	});

	it('gutter columns stay within GUTTER_RENDER_MIN..GUTTER_RENDER_MAX', () => {
		const { widths, k, ws } = layoutWidths({ ...base, N: 8, ws: 3, focus: 4, labels: labels(8) });
		for (let i = 0; i < 8; i++) {
			if (i < ws || i >= ws + k) {
				expect(widths[i]).toBeGreaterThanOrEqual(GUTTER_RENDER_MIN);
				expect(widths[i]).toBeLessThanOrEqual(GUTTER_RENDER_MAX);
			} else {
				expect(widths[i]).toBeGreaterThanOrEqual(PANE_MIN - 1);
			}
		}
	});

	it('at a tight two-pane fit, gutters hold GUTTER_RENDER_MIN and panes squeeze', () => {
		const W = 2 * PANE_MIN + 2 * GUTTER_RESERVE;
		const { widths, k, ws } = layoutWidths({
			...base,
			W,
			N: 8,
			ws: 3,
			focus: 4,
			labels: labels(8)
		});
		expect(k).toBe(2);
		expect(widths[0]).toBe(GUTTER_RENDER_MIN);
		expect(widths[7]).toBe(GUTTER_RENDER_MIN);
		expect(widths[ws]).toBeCloseTo((W - 2 * GUTTER_RENDER_MIN) / 2, 6);
		expect(widths[ws]).toBeLessThan(PANE_MIN);
	});

	it('open panes keep a readable floor even in absurdly narrow windows', () => {
		const { widths, ws } = layoutWidths({
			...base,
			W: 300,
			N: 5,
			ws: 2,
			focus: 2,
			labels: labels(5)
		});
		expect(widths[ws]).toBeGreaterThanOrEqual(240);
	});

	it('survives the 40-pane stress test with finite widths', () => {
		const N = 43;
		const { widths } = layoutWidths({ ...base, N, ws: 40, focus: 42, labels: labels(N) });
		expect(widths).toHaveLength(N);
		for (const w of widths) {
			expect(Number.isFinite(w)).toBe(true);
			expect(w).toBeGreaterThan(0);
		}
	});
});

describe('layoutWidths (xs)', () => {
	const base = { W: 1400, H: 900, mode: 'folders' as const, tabScale: 1 };

	it('tiles the window panes edge to edge from the left gutter', () => {
		const { widths, xs, k, ws } = layoutWidths({
			...base,
			N: 8,
			ws: 3,
			focus: 4,
			labels: labels(8)
		});
		expect(xs[ws]).toBeCloseTo(widths[0]!, 6);
		for (let i = 1; i < k; i++) expect(xs[ws + i]).toBeCloseTo(xs[ws + i - 1]! + widths[ws]!, 6);
	});

	it('stacks every sheet of a gutter at the one column x', () => {
		const { widths, xs, k, ws } = layoutWidths({
			...base,
			N: 8,
			ws: 3,
			focus: 4,
			labels: labels(8)
		});
		for (let i = 0; i < ws; i++) expect(xs[i]).toBe(0);
		const colR = xs[ws]! + k * widths[ws]!;
		for (let i = ws + k; i < 8; i++) expect(xs[i]).toBeCloseTo(colR, 6);
	});

	it('lays accordion strips side by side', () => {
		const N = 10;
		const { widths, xs } = layoutWidths({
			...base,
			mode: 'accordion',
			N,
			ws: 7,
			focus: 8,
			labels: labels(N)
		});
		for (let i = 1; i < N; i++) expect(xs[i]).toBeCloseTo(xs[i - 1]! + widths[i - 1]!, 6);
	});

	// Folders only, since `packSpines` sizes a spines gutter by the whole label set.
	it('splicing a pane in leaves the right gutter where it was', () => {
		const N = 7;
		const ws = 2;
		const focus = ws;
		const before = layoutWidths({ ...base, N, ws, focus, labels: labels(N) });
		const after = layoutWidths({ ...base, N: N + 1, ws, focus: focus + 1, labels: labels(N + 1) });
		expect(before.k).toBeGreaterThan(1);
		expect(before.ws).toBe(ws);
		expect(after.ws).toBe(ws);
		for (let i = 0; i <= focus; i++) expect(after.xs[i]).toBeCloseTo(before.xs[i]!, 6);
		const sheets = ws + before.k;
		expect(sheets).toBeLessThan(N);
		for (let i = sheets; i < N; i++) expect(after.xs[i + 1]).toBeCloseTo(before.xs[i]!, 6);
	});
});

describe('folderTabs', () => {
	it('cascades tabs down the whole column, not a fixed prefix of it', () => {
		expect(folderTabs(900)).toBe(34);
		expect(folderTabs(1440)).toBe(55);
	});

	it('never lets the last tab overflow the column', () => {
		for (const H of [0, 13, 26, 27, 100, 874, 1414, 4000]) {
			expect((folderTabs(H) - 1) * TAB_H + TAB_H).toBeLessThanOrEqual(Math.max(H, TAB_H));
		}
	});

	it('always yields at least one tab, even in a degenerate column', () => {
		expect(folderTabs(0)).toBe(1);
		expect(folderTabs(-50)).toBe(1);
		expect(folderTabs(TAB_H - 1)).toBe(1);
	});
});

describe('layoutWidths (vtabs)', () => {
	it('reports a usable capacity even with no panes', () => {
		const { vtabs } = layoutWidths({
			W: 1400,
			H: 874,
			N: 0,
			ws: 0,
			focus: 0,
			mode: 'folders',
			tabScale: 1,
			labels: []
		});
		expect(vtabs).toBe(folderTabs(874));
	});
});

describe('layoutWidths (accordion)', () => {
	it('strip widths decay with distance across the head strips', () => {
		const { widths, ws, k } = layoutWidths({
			W: 1400,
			H: 900,
			N: 10,
			ws: 7,
			focus: 8,
			mode: 'accordion',
			tabScale: 1,
			labels: labels(10)
		});
		for (let i = Math.max(1, ws - ACC_HEAD + 1); i < ws; i++) {
			expect(widths[i]).toBeGreaterThanOrEqual(widths[i - 1]! - 1e-9);
		}
		expect(k).toBeGreaterThanOrEqual(1);
	});

	it('accTotal caps the head and adds a fixed tail', () => {
		expect(accTotal(0)).toBe(0);
		expect(accTotal(ACC_HEAD + 5)).toBeCloseTo(accTotal(ACC_HEAD) + ACC_TAIL, 6);
	});

	it('deep strips share the tail without vanishing', () => {
		expect(accW(ACC_HEAD + 1, ACC_HEAD + 20)).toBeGreaterThan(0);
	});
});

describe('layoutWidths window clamping', () => {
	it('returns the clamped ws it laid out for', () => {
		const { ws } = layoutWidths({
			W: 1400,
			H: 900,
			N: 10,
			ws: 0,
			focus: 9,
			mode: 'folders',
			tabScale: 1,
			labels: labels(10)
		});
		expect(ws).toBeGreaterThan(0);
		expect(ws).toBeLessThanOrEqual(9);
	});
});
