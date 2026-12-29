import { describe, expect, it } from 'vitest';

import {
	flatStops,
	motionTarget,
	operatorRange,
	type Motion,
	type OperatorMotion
} from './motions';

const stops = (depths: string) => [...depths].map((d) => ({ depth: Number(d) }));

//   0  intro para  depth 0     4    - a2   depth 1
//   1  - a         depth 0     5  - b      depth 0
//   2    - a1      depth 1     6    - b1   depth 1
//   3      - a1x   depth 2     7  outro    depth 0
const TREE = stops('00121010');

const to = (cur: number, motion: Motion, count: number | null = null) =>
	motionTarget(TREE, cur, motion, count);
const range = (cur: number, motion: OperatorMotion, count: number | null = null) =>
	operatorRange(TREE, cur, motion, count);

describe('motionTarget', () => {
	it('j/k step by stops and clamp at the buffer ends', () => {
		expect(to(0, 'j')).toBe(1);
		expect(to(0, 'j', 3)).toBe(3);
		expect(to(3, 'k', 2)).toBe(1);
		expect(to(7, 'j')).toBe(7);
		expect(to(0, 'k')).toBe(0);
	});

	it('gg/G read a count as an absolute stop, and are the ends without one', () => {
		expect(to(4, 'gg')).toBe(0);
		expect(to(4, 'G')).toBe(7);
		expect(to(4, 'gg', 3)).toBe(2);
		expect(to(4, 'G', 3)).toBe(2);
		expect(to(4, 'G', 99)).toBe(7);
	});

	it('w hops to the next stop at the same or shallower depth, skipping subtrees', () => {
		expect(to(0, 'w')).toBe(1);
		expect(to(1, 'w')).toBe(5);
		expect(to(2, 'w')).toBe(4);
		expect(to(3, 'w')).toBe(4);
		expect(to(6, 'w')).toBe(7);
	});

	it('w parks on the last stop when nothing lies ahead at its depth', () => {
		expect(to(7, 'w')).toBe(7);
		expect(to(5, 'w', 9)).toBe(7);
	});

	it('b hops back to a previous sibling, or out to the parent', () => {
		expect(to(7, 'b')).toBe(5);
		expect(to(5, 'b')).toBe(1);
		expect(to(4, 'b')).toBe(2);
		expect(to(3, 'b')).toBe(2);
		expect(to(0, 'b')).toBe(0);
	});

	it('e lands on the end of the current subtree, else of the next one', () => {
		expect(to(1, 'e')).toBe(4);
		expect(to(2, 'e')).toBe(3);
		expect(to(4, 'e')).toBe(6);
		expect(to(0, 'e')).toBe(4);
		expect(to(7, 'e')).toBe(7);
	});

	it('e repeats subtree by subtree', () => {
		expect(to(1, 'e', 2)).toBe(6);
		expect(to(1, 'e', 3)).toBe(7);
	});

	it('% bounces between a subtree root and its end', () => {
		expect(to(1, '%')).toBe(4);
		expect(to(2, '%')).toBe(3);
		expect(to(4, '%')).toBe(1);
		expect(to(3, '%')).toBe(2);
	});

	it('% degrades to j on a depth-0 leaf, which has no pair', () => {
		expect(to(0, '%')).toBe(1);
		expect(to(0, '%', 3)).toBe(1);
		expect(to(7, '%')).toBe(7);
	});

	it('% walks a run of plain paragraphs block by block', () => {
		const prose = stops('000');
		expect(motionTarget(prose, 0, '%', null)).toBe(1);
		expect(motionTarget(prose, 1, '%', null)).toBe(2);
		expect(motionTarget(prose, 2, '%', null)).toBe(2);
	});

	it('resolves in time linear in the buffer, however absurd the count', () => {
		for (const m of ['w', 'b', 'e', 'j', 'k'] as const) expect(to(3, m, 1e9)).toBeTypeOf('number');
	});

	it('is a no-op on an empty buffer', () => {
		expect(motionTarget([], 0, 'w', null)).toBe(0);
	});
});

describe('motionTarget over a flat buffer (query panes)', () => {
	const flat = flatStops(4);
	it('degrades w/e/% to j and b to k', () => {
		expect(motionTarget(flat, 1, 'w', null)).toBe(2);
		expect(motionTarget(flat, 1, 'e', null)).toBe(2);
		expect(motionTarget(flat, 1, 'b', null)).toBe(0);
		expect(motionTarget(flat, 1, '%', null)).toBe(2);
		expect(motionTarget(flat, 1, 'G', null)).toBe(3);
	});
});

describe('operatorRange', () => {
	it('dd takes the cursor stop, [count]dd the stops below it', () => {
		expect(range(1, 'line')).toEqual({ from: 1, to: 1 });
		expect(range(1, 'line', 3)).toEqual({ from: 1, to: 3 });
		expect(range(6, 'line', 9)).toEqual({ from: 6, to: 7 });
	});

	it('dw stops short of the next word start — so dw on a parent takes its subtree', () => {
		expect(range(1, 'w')).toEqual({ from: 1, to: 4 });
		expect(range(2, 'w')).toEqual({ from: 2, to: 3 });
		expect(range(0, 'w', 2)).toEqual({ from: 0, to: 4 });
	});

	it('dw at the end of the buffer takes what is left, as vim does at end of line', () => {
		expect(range(7, 'w')).toEqual({ from: 7, to: 7 });
		expect(range(6, 'w', 9)).toEqual({ from: 6, to: 7 });
	});

	it('db excludes the stop under the cursor; de and d% include it', () => {
		expect(range(5, 'b')).toEqual({ from: 1, to: 4 });
		expect(range(0, 'e')).toEqual({ from: 0, to: 4 });
		expect(range(1, '%')).toEqual({ from: 1, to: 4 });
		expect(range(4, '%')).toEqual({ from: 1, to: 4 });
		expect(range(0, '%')).toEqual({ from: 0, to: 1 });
	});

	it('dj and dk take both endpoint stops', () => {
		expect(range(0, 'j')).toEqual({ from: 0, to: 1 });
		expect(range(0, 'j', 2)).toEqual({ from: 0, to: 2 });
		expect(range(3, 'k', 2)).toEqual({ from: 1, to: 3 });
	});

	it('dG / dgg sweep to the buffer end, or to the counted stop', () => {
		expect(range(5, 'G')).toEqual({ from: 5, to: 7 });
		expect(range(5, 'gg')).toEqual({ from: 0, to: 5 });
		expect(range(5, 'G', 2)).toEqual({ from: 1, to: 5 });
		expect(range(1, 'gg', 4)).toEqual({ from: 1, to: 3 });
	});

	it('a motion that cannot move aborts its operator, rather than acting like dd', () => {
		expect(range(7, 'j')).toBeNull();
		expect(range(0, 'k')).toBeNull();
		expect(range(0, 'b')).toBeNull();
		expect(range(7, '%')).toBeNull();
	});

	it('is null on an empty buffer, for every motion', () => {
		for (const m of ['line', 'j', 'w', 'e', '%', 'G'] as const)
			expect(operatorRange([], 0, m, null)).toBeNull();
	});
});
