import { describe, expect, it } from 'vitest';

import { parseBlocks } from './md';
import { moveBlock } from './move';

const move = (body: string, line: number, dir: 1 | -1) =>
	moveBlock(body, parseBlocks(body), line, dir);

describe('moveBlock', () => {
	it('swaps a paragraph with the one above', () => {
		const r = move('A.\n\nB.\n\nC.', 2, -1)!;
		expect(r.body).toBe('B.\n\nA.\n\nC.');
		expect(r.line).toBe(0);
		expect([0, 1, 2, 3, 4].map(r.map)).toEqual([2, 1, 0, 3, 4]);
	});

	it('swaps a paragraph with the one below', () => {
		const r = move('A.\n\nB.\n\nC.', 2, 1)!;
		expect(r.body).toBe('A.\n\nC.\n\nB.');
		expect(r.line).toBe(4);
	});

	it('does not move the first block up or the last down', () => {
		expect(move('A.\n\nB.\n\nC.', 0, -1)).toBeNull();
		expect(move('A.\n\nB.\n\nC.', 4, 1)).toBeNull();
	});

	it('moves a list item with its children', () => {
		const r = move('- a\n  - a1\n- b', 2, -1)!;
		expect(r.body).toBe('- b\n- a\n  - a1');
		expect(r.line).toBe(0);
		expect([0, 1, 2].map(r.map)).toEqual([1, 2, 0]);
	});

	it('moves an item with its children down', () => {
		const r = move('- a\n  - a1\n- b', 0, 1)!;
		expect(r.body).toBe('- b\n- a\n  - a1');
		expect(r.line).toBe(1);
	});

	it('does not move the first child of a parent up', () => {
		expect(move('- a\n  - a1\n- b', 1, -1)).toBeNull();
	});

	it('does not move a child out of its parent', () => {
		expect(move('- a\n  - a1\n- b', 1, 1)).toBeNull();
	});

	it('keeps the numbers of an ordered list in place', () => {
		const r = move('1. a\n2. b', 1, -1)!;
		expect(r.body).toBe('1. b\n2. a');
		expect(move('1. a\n2. b\n3. c', 1, 1)!.body).toBe('1. a\n2. c\n3. b');
	});

	it('moves a paragraph below a list above the whole list', () => {
		const r = move('A.\n\n- x\n- y\n\nB.', 5, -1)!;
		expect(r.body).toBe('A.\n\nB.\n\n- x\n- y');
		expect(r.line).toBe(2);
	});

	it('does not move the first item of a list out of the list', () => {
		expect(move('A.\n\n- x\n- y', 2, -1)).toBeNull();
	});

	it('moves a shut parent to the line the map gives', () => {
		const r = move('- a\n  - a1\n- b', 2, -1)!;
		expect(r.map(0)).toBe(1);
		const shut = parseBlocks(r.body).flatMap((b) => (b.kind === 'list' ? b.items : []));
		expect(shut.find((it) => it.line === r.map(0))?.foldLine).toBe(1);
	});

	it('keeps the lines between two siblings between them', () => {
		const r = move('A.\n\n\nB.', 3, -1)!;
		expect(r.body).toBe('B.\n\n\nA.');
		expect([0, 1, 2, 3].map(r.map)).toEqual([3, 1, 2, 0]);
	});

	it('writes a blank line where a moved top-level block would touch another', () => {
		const r = move('# H\nText.\n\nC.', 1, 1)!;
		expect(r.body).toBe('# H\n\nC.\n\nText.');
		expect(r.line).toBe(4);
		expect([0, 1, 2, 3].map(r.map)).toEqual([0, 4, 3, 2]);
	});

	it('moves a multi-line paragraph as one unit', () => {
		const r = move('A.\n\nB1\nB2', 2, -1)!;
		expect(r.body).toBe('B1\nB2\n\nA.');
		expect(r.line).toBe(0);
		expect([0, 1, 2, 3].map(r.map)).toEqual([3, 2, 0, 1]);
	});
});
