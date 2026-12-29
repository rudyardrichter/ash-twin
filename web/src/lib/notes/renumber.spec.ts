import { describe, expect, it } from 'vitest';

import {
	nextMarker,
	renumberShift,
	renumberTail,
	setOrd,
	type OpenKind,
	type Renumber
} from './renumber';

describe('nextMarker', () => {
	it('bumps an ordered marker for o and copies it for O', () => {
		const cases: [string, OpenKind, string][] = [
			['1. foo', 'o', '2. '],
			['1) foo', 'o', '2) '],
			['  3. sub', 'o', '  4. '],
			['9. nine', 'o', '10. '],
			// the checkbox is item text, not part of the marker
			['1. [ ] todo', 'o', '2. '],
			['- foo', 'o', '- '],
			['prose', 'o', ''],
			['1. foo', 'O', '1. '],
			['2) foo', 'O', '2) '],
			['- foo', 'O', '- '],
			['prose', 'O', '']
		];
		for (const [line, how, want] of cases) expect(nextMarker(line, how)).toBe(want);
	});
});

describe('setOrd', () => {
	it('only rewrites the digit span, and only on an ordered line', () => {
		expect(setOrd('7. x', 3)).toBe('3. x');
		expect(setOrd('  9) y', 10)).toBe('  10) y');
		expect(setOrd('- x', 5)).toBe('- x');
		expect(setOrd('prose', 5)).toBe('prose');
	});
});

describe('renumberTail', () => {
	const cases: { name: string; body: string[]; seam: number; want: Partial<Renumber>[] }[] = [
		{
			name: 'canonicalizes the tail after an insert',
			body: ['1. one', '2. x', '2. two', '3. three'],
			seam: 2,
			want: [
				{ line: 2, text: '3. two', span: { from: 0, to: 1 }, num: '3' },
				{ line: 3, text: '4. three', span: { from: 0, to: 1 }, num: '4' }
			]
		},
		{
			name: 'closes the gap after a delete',
			body: ['1. one', '3. three'],
			seam: 1,
			want: [{ line: 1, text: '2. three', span: { from: 0, to: 1 }, num: '2' }]
		},
		{
			name: 'a run head keeps its own ordinal: a deliberate 7. start survives',
			body: ['7. a', '8. b'],
			seam: 0,
			want: []
		},
		{
			name: 'a seam on the head chains the tail off the head, untouched',
			body: ['7. a', '7. b'],
			seam: 0,
			want: [{ line: 1, text: '8. b', num: '8' }]
		},
		{
			name: 'deleting item 1 leaves 2. 3. — the new head is not pulled to 1',
			body: ['2. b', '3. c'],
			seam: 0,
			want: []
		},
		{
			name: 'a bullet breaks the run: the list past it is not reached',
			body: ['1. a', '1. b', '- x', '5. c'],
			seam: 1,
			want: [{ line: 1, text: '2. b', num: '2' }]
		},
		{
			name: 'a delimiter change breaks the run',
			body: ['1. a', '1. b', '1) c'],
			seam: 1,
			want: [{ line: 1, text: '2. b', num: '2' }]
		},
		{
			name: 'nested items are children, not run members: their depth is untouched',
			body: ['1. a', '  1. a1', '  1. a2', '2. b', '2. c'],
			seam: 3,
			want: [{ line: 4, text: '3. c', num: '3' }]
		},
		{
			name: 'a seam on a nested item renumbers within the child run only',
			body: ['1. a', '  1. x', '  1. y', '2. b'],
			seam: 2,
			want: [{ line: 2, text: '  2. y', span: { from: 2, to: 3 }, num: '2' }]
		},
		{
			name: 'children at a skipped indent and at one level are separate runs',
			body: ['1. a', '    1. x', '    1. y', '  1. p', '  1. q'],
			seam: 3,
			want: [{ line: 4, text: '  2. q', span: { from: 2, to: 3 }, num: '2' }]
		},
		{
			name: '9. grows to 10.: splices are line-based, width may change',
			body: ['9. a', '9. b'],
			seam: 1,
			want: [{ line: 1, text: '10. b', span: { from: 0, to: 1 }, num: '10' }]
		},
		{
			name: 'a zero-padded marker already at its ordinal is left alone',
			body: ['1. a', '02. b', '2. c'],
			seam: 1,
			want: [{ line: 2, text: '3. c', num: '3' }]
		},
		{
			name: 'a rewritten ordinal is plain digits, never re-padded',
			body: ['08. a', '08. b'],
			seam: 1,
			want: [{ line: 1, text: '9. b', num: '9' }]
		},
		{
			name: 'an ordered task item renumbers like any other: the checkbox is text',
			body: ['1. [ ] a', '1. [x] b'],
			seam: 1,
			want: [{ line: 1, text: '2. [x] b', num: '2' }]
		},
		{
			name: 'a 4-space sub-list the parser flattened into the sibling array breaks the run',
			body: ['1. one', '    1. sub-a', '    2. sub-b', '2. two'],
			seam: 0,
			want: []
		},
		{
			name: 'a seam inside a flattened sub-list stays inside it: the outer tail is untouched',
			body: ['1. one', '2. x', '    1. sub-a', '    2. sub-b', '2. two'],
			seam: 2,
			want: []
		},
		{ name: 'a seam on a bullet item is a no-op', body: ['- a', '- b'], seam: 0, want: [] },
		{ name: 'a seam on prose is a no-op', body: ['prose', '1. a'], seam: 0, want: [] },
		{ name: 'a seam on a blank line is a no-op', body: ['1. a', '', '1. b'], seam: 1, want: [] },
		{ name: 'a seam past the end is a no-op', body: ['1. a'], seam: 5, want: [] },
		{
			name: 'an already-canonical tail yields no entries',
			body: ['1. a', '2. b', '3. c'],
			seam: 1,
			want: []
		},
		{
			name: 'an ordered marker inside a fenced code block is not an item',
			body: ['```', '1. a', '1. b', '```'],
			seam: 1,
			want: []
		}
	];

	for (const c of cases) {
		it(c.name, () => {
			const got = renumberTail(c.body.join('\n'), c.seam);
			expect(got.length).toBe(c.want.length);
			for (const [i, w] of c.want.entries()) expect(got[i]).toMatchObject(w);
		});
	}

	it('only returns changed lines, ascending, with spans naming the old digits', () => {
		const body = ['1. a', '5. b', '5. c', '10. d'].join('\n');
		const got = renumberTail(body, 1);
		expect(got.map((r) => r.line)).toEqual([1, 2, 3]);
		expect(got.map((r) => r.num)).toEqual(['2', '3', '4']);
		expect(got.map((r) => r.text)).toEqual(['2. b', '3. c', '4. d']);
		expect(got[2]!.span).toEqual({ from: 0, to: 2 });
	});
});

describe('renumberShift', () => {
	const settle = (before: string[], after: string[]) => {
		const lines = [...after];
		for (const ch of renumberShift(before.join('\n'), after.join('\n'))) lines[ch.line] = ch.text;
		return lines;
	};

	const cases: { name: string; before: string[]; after: string[]; want: string[] }[] = [
		{
			name: '>> starts a new sublist at 1 and closes the gap it left',
			before: ['1. a', '2. b', '3. c'],
			after: ['1. a', '  2. b', '3. c'],
			want: ['1. a', '  1. b', '2. c']
		},
		{
			name: '>> continues a sublist already there',
			before: ['1. a', '  1. x', '  2. y', '2. b', '3. c'],
			after: ['1. a', '  1. x', '  2. y', '  2. b', '3. c'],
			want: ['1. a', '  1. x', '  2. y', '  3. b', '2. c']
		},
		{
			name: '<< takes the next number in the outer list and pushes the rest down',
			before: ['1. a', '  1. x', '2. b'],
			after: ['1. a', '1. x', '2. b'],
			want: ['1. a', '2. x', '3. b']
		},
		{
			name: 'a subtree moved with its item keeps its own numbering',
			before: ['1. a', '2. b', '  1. x', '  2. y', '3. c'],
			after: ['1. a', '  2. b', '    1. x', '    2. y', '3. c'],
			want: ['1. a', '  1. b', '    1. x', '    2. y', '2. c']
		},
		{
			name: 'two moved siblings chain from the first',
			before: ['1. a', '2. b', '3. c', '4. d'],
			after: ['1. a', '  2. b', '  3. c', '4. d'],
			want: ['1. a', '  1. b', '  2. c', '2. d']
		},
		{
			name: 'one moved line joins the children above it at their tail',
			before: ['1. a', '2. b', '  1. x', '3. c'],
			after: ['1. a', '2. b', '  1. x', '  3. c'],
			want: ['1. a', '2. b', '  1. x', '  2. c']
		},
		{
			name: 'children left behind by a one-line move become its siblings and follow it',
			before: ['1. a', '2. b', '  1. x', '  2. y'],
			after: ['1. a', '  2. b', '  1. x', '  2. y'],
			want: ['1. a', '  1. b', '  2. x', '  3. y']
		},
		{
			name: 'an outdented last child continues the parent run',
			before: ['1. a', '  1. x', '  2. y'],
			after: ['1. a', '  1. x', '2. y'],
			want: ['1. a', '  1. x', '2. y']
		},
		{
			name: 'an item landing above a run with no run above takes the run’s start, as O does',
			before: ['- z', '  1. L', '5. p', '6. q'],
			after: ['- z', '1. L', '5. p', '6. q'],
			want: ['- z', '5. L', '6. p', '7. q']
		},
		{
			name: 'a neighbor with the other delimiter is no run: fresh 1, own delimiter kept',
			before: ['1. a', '  3) x'],
			after: ['1. a', '3) x'],
			want: ['1. a', '1) x']
		},
		{
			name: 'a bullet neighbor is no run either',
			before: ['- a', '2. b'],
			after: ['- a', '  2. b'],
			want: ['- a', '  1. b']
		},
		{
			name: 'a bullet moved out from between two runs fuses them',
			before: ['1. a', '- b', '1. c'],
			after: ['1. a', '  - b', '1. c'],
			want: ['1. a', '  - b', '2. c']
		},
		{
			name: 'siblings an outdent leaves behind become its children and restart at 1',
			before: ['1. a', '  1. x', '  2. y', '  3. z', '  4. w'],
			after: ['1. a', '  1. x', '2. y', '  3. z', '  4. w'],
			want: ['1. a', '  1. x', '2. y', '  1. z', '  2. w']
		},
		{
			name: 'left-behind siblings after the outdented item’s own children continue them',
			before: ['1. a', '  1. x', '    1. c', '  2. y'],
			after: ['1. a', '1. x', '  1. c', '  2. y'],
			want: ['1. a', '2. x', '  1. c', '  2. y']
		},
		{
			name: 'an indent change that keeps the depth renumbers nothing',
			before: [' 5. a', ' 6. b'],
			after: ['5. a', ' 6. b'],
			want: ['5. a', ' 6. b']
		},
		{
			name: 'a moved item after a moved item of another run leads its own',
			before: ['1. Q', '    1. R', '  1. P', '2. L'],
			after: ['1. Q', '    1. R', '    1. P', '  2. L'],
			want: ['1. Q', '    1. R', '    2. P', '  1. L']
		},
		{
			name: 'a moved line that is not a list item renumbers nothing',
			before: ['para', '1. a'],
			after: ['  para', '1. a'],
			want: ['  para', '1. a']
		}
	];

	for (const c of cases) it(c.name, () => expect(settle(c.before, c.after)).toEqual(c.want));

	it('spans the digits of the moved line where it now stands', () => {
		const got = renumberShift(['1. a', '2. b'].join('\n'), ['1. a', '  2. b'].join('\n'));
		expect(got).toEqual([{ line: 1, text: '  1. b', span: { from: 2, to: 3 }, num: '1' }]);
	});
});
