import { describe, expect, it } from 'vitest';

import { codeKey, kindAt, rowCells, tableKey, type BlockMove } from './block-keys';
import { parseBlocks } from './md';

/** The text after the move, with `[` and `]` around the selection, or `‸` at
    a caret. */
function show(text: string, move: BlockMove | null): string | null {
	if (!move) return null;
	let out = '';
	let at = 0;
	for (const c of move.changes) {
		out += text.slice(at, c.from) + c.insert;
		at = c.to;
	}
	out += text.slice(at);
	const [a, b] = [Math.min(move.anchor, move.head), Math.max(move.anchor, move.head)];
	if (a === b) return `${out.slice(0, a)}‸${out.slice(a)}`;
	return `${out.slice(0, a)}[${out.slice(a, b)}]${out.slice(b)}`;
}

describe('kindAt', () => {
	it('reads a fence on the first line as code', () => {
		expect(kindAt('```js\nx\n```')).toBe('code');
		expect(kindAt('```\nx')).toBe('code');
	});

	it('reads a delimiter row on the second line as a table', () => {
		expect(kindAt('| a | b |\n|---|---|')).toBe('table');
		expect(kindAt('a | b\n--- | ---\nc | d')).toBe('table');
	});

	it('reads anything else as neither', () => {
		expect(kindAt('one')).toBeNull();
		expect(kindAt('a | b\nc | d')).toBeNull();
		expect(kindAt('| a | b |\n|---|')).toBeNull();
	});
});

describe('rowCells', () => {
	const ROWS = [
		'| a | b |',
		'a | b',
		'| a | b',
		'a | b |',
		'|  |  |',
		'| a |',
		'||',
		'  | x |  y  | z |  ',
		'| `a|b` | c |',
		'|a|b|c|d|'
	];

	it('counts the cells that the parser counts', () => {
		for (const row of ROWS) {
			const n = rowCells(row).length;
			const delim = (k: number) => '|' + '---|'.repeat(k);
			const head = (md: string) => {
				const b = parseBlocks(md)[0];
				return b?.kind === 'table' ? b.head.length : null;
			};
			expect(head(`${row}\n${delim(n)}`), row).toBe(n);
			expect(head(`${row}\n${delim(n + 1)}`), row).toBeNull();
		}
	});

	it('trims the spaces at the edges of a cell', () => {
		const row = '|  x | y y |';
		expect(rowCells(row).map((c) => row.slice(c.from, c.to))).toEqual(['x', 'y y']);
	});
});

describe('tableKey', () => {
	const T = '| a | b |\n|---|---|\n| c | d |\n| e | f |';
	const at = (s: string) => T.indexOf(s);

	it('Tab in a header cell selects the next one', () => {
		expect(show(T, tableKey(T, at('a'), 'tab'))).toBe(
			'| a | [b] |\n|---|---|\n| c | d |\n| e | f |'
		);
	});

	it('Tab in the last header cell skips the delimiter row', () => {
		expect(show(T, tableKey(T, at('b') + 1, 'tab'))).toBe(
			'| a | b |\n|---|---|\n| [c] | d |\n| e | f |'
		);
	});

	it('Tab in the last cell adds a row and puts the caret in its first cell', () => {
		expect(show(T, tableKey(T, at('f'), 'tab'))).toBe(
			'| a | b |\n|---|---|\n| c | d |\n| e | f |\n| ‸ |  |'
		);
	});

	it('Enter goes to the same column of the next row', () => {
		expect(show(T, tableKey(T, at('d'), 'enter'))).toBe(
			'| a | b |\n|---|---|\n| c | d |\n| e | [f] |'
		);
	});

	it('Enter on the last row adds a row, caret in the same column', () => {
		expect(show(T, tableKey(T, at('f'), 'enter'))).toBe(
			'| a | b |\n|---|---|\n| c | d |\n| e | f |\n|  | ‸ |'
		);
	});

	it('Shift+Tab in the first body cell selects the last header cell', () => {
		expect(show(T, tableKey(T, at('c'), 'back'))).toBe(
			'| a | [b] |\n|---|---|\n| c | d |\n| e | f |'
		);
	});

	it('Shift+Tab in the first cell of a row selects the last cell of the row above', () => {
		expect(show(T, tableKey(T, at('e'), 'back'))).toBe(
			'| a | b |\n|---|---|\n| c | [d] |\n| e | f |'
		);
	});

	it('Shift+Tab in the first header cell does nothing', () => {
		expect(tableKey(T, at('a'), 'back')).toBeNull();
		expect(tableKey(T, 0, 'back')).toBeNull();
	});

	it('Tab in a table with no body row adds one after the delimiter row', () => {
		const t = '| a | b |\n|---|---|';
		expect(show(t, tableKey(t, t.indexOf('b'), 'tab'))).toBe('| a | b |\n|---|---|\n| ‸ |  |');
	});

	it('on the delimiter row goes below with Tab and Enter, and to the header with Shift+Tab', () => {
		const d = at('---');
		expect(show(T, tableKey(T, d, 'tab'))).toBe('| a | b |\n|---|---|\n| [c] | d |\n| e | f |');
		expect(show(T, tableKey(T, d, 'enter'))).toBe('| a | b |\n|---|---|\n| [c] | d |\n| e | f |');
		expect(show(T, tableKey(T, d, 'back'))).toBe('| a | [b] |\n|---|---|\n| c | d |\n| e | f |');
		const t = '| a | b |\n|---|---|';
		expect(show(t, tableKey(t, t.indexOf('-'), 'enter'))).toBe('| a | b |\n|---|---|\n| ‸ |  |');
	});

	it('puts the caret after the first space of an empty cell, and writes nothing', () => {
		const t = '| a | b |\n|---|---|\n|  | x |';
		const move = tableKey(t, t.indexOf('a'), 'enter');
		expect(move?.changes).toEqual([]);
		expect(show(t, move)).toBe('| a | b |\n|---|---|\n| ‸ | x |');
	});

	it('Enter into a shorter row goes to its last cell', () => {
		const t = '| a | b |\n|---|---|\n| c |';
		expect(show(t, tableKey(t, t.indexOf('b'), 'enter'))).toBe('| a | b |\n|---|---|\n| [c] |');
	});

	it('takes the cell before a pipe that the caret is at', () => {
		expect(show(T, tableKey(T, at('a') + 2, 'tab'))).toBe(
			'| a | [b] |\n|---|---|\n| c | d |\n| e | f |'
		);
	});

	it('writes a new row with outer pipes under a row with none', () => {
		const t = 'a | b\n--- | ---\nc | d';
		const move = tableKey(t, t.indexOf('d'), 'tab');
		expect(show(t, move)).toBe('a | b\n--- | ---\nc | d\n| ‸ |  |');
	});

	it('writes a row that the parser reads as one more row of the same table', () => {
		for (const t of [T, 'a | b | c\n--- | --- | ---\nc | d | e', '| a |\n|---|']) {
			const move = tableKey(t, t.length, 'tab')!;
			const [c] = move.changes;
			const after = t + c!.insert;
			const before = parseBlocks(t);
			const blocks = parseBlocks(after);
			expect(blocks).toHaveLength(1);
			const [b, a] = [blocks[0]!, before[0]!];
			if (b.kind !== 'table' || a.kind !== 'table') throw new Error('not a table');
			expect(b.rows).toHaveLength(a.rows.length + 1);
			expect(rowCells(after.slice(after.lastIndexOf('\n') + 1))).toHaveLength(b.head.length);
		}
	});

	it('would read a row of empty cells with no outer pipes as one cell', () => {
		expect(rowCells('   |   ')).toHaveLength(1);
	});
});

describe('codeKey', () => {
	it('Tab with no selection inserts two spaces at the caret', () => {
		const c = '```\nx\n```';
		expect(show(c, codeKey(c, 5, 5, false))).toBe('```\nx  ‸\n```');
	});

	it('Tab with a selection indents each line it touches', () => {
		const c = '```\na\nb\n```';
		expect(show(c, codeKey(c, 4, 7, false))).toBe('```\n  [a\n  b]\n```');
	});

	it('Shift+Tab takes the indent back', () => {
		const c = '```\n  a\n  b\n```';
		expect(show(c, codeKey(c, 6, 11, true))).toBe('```\n[a\nb]\n```');
	});

	it('Shift+Tab removes a single space', () => {
		const c = '```\n a\n```';
		expect(show(c, codeKey(c, 6, 6, true))).toBe('```\na‸\n```');
	});

	it('Shift+Tab removes at most two spaces', () => {
		const c = '```\n    a\n```';
		expect(show(c, codeKey(c, 4, 4, true))).toBe('```\n‸  a\n```');
	});

	it('does nothing on a fence line', () => {
		const c = '```\na\n```';
		expect(codeKey(c, 1, 1, false)).toBeNull();
		expect(codeKey(c, 4, 7, false)).toBeNull();
		expect(codeKey(c, 2, 5, true)).toBeNull();
	});

	it('does not count the line where a selection ends at its start', () => {
		const c = '```\na\nb\n```';
		expect(show(c, codeKey(c, 4, 6, false))).toBe('```\n  [a\n]b\n```');
	});

	it('treats every line after an unclosed fence as code', () => {
		const c = '```\na';
		expect(show(c, codeKey(c, 5, 5, false))).toBe('```\na  ‸');
	});

	it('keeps the direction of the selection', () => {
		const c = '```\na\nb\n```';
		const move = codeKey(c, 7, 4, false)!;
		expect(move.anchor).toBeGreaterThan(move.head);
	});
});
