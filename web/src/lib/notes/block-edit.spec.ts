import { describe, expect, it } from 'vitest';

import {
	blockBounds,
	closeGap,
	deleteBlock,
	joinBlocks,
	removeItem,
	setApart,
	splitBlock,
	splitItem,
	subtreeEnd
} from './edit';

describe('subtreeEnd', () => {
	const lines = ['- a', '  - a1', '    - a1x', '  - a2', '- b', 'para'];

	it('runs to the last line indented deeper than the item', () => {
		expect(subtreeEnd(lines, 0)).toBe(3);
		expect(subtreeEnd(lines, 1)).toBe(2);
		expect(subtreeEnd(lines, 3)).toBe(3);
		expect(subtreeEnd(lines, 4)).toBe(4);
	});

	it('is the line itself for a non-item', () => {
		expect(subtreeEnd(lines, 5)).toBe(5);
	});
});

describe('removeItem', () => {
	it('promotes the children one level when the item simply goes', () => {
		const lines = ['- a', '  - a1', '    - a1x', '- b'];
		removeItem(lines, 0, 0);
		expect(lines).toEqual(['- a1', '  - a1x', '- b']);
	});

	it('lands the children at the depth asked for', () => {
		const lines = ['- p', '  - a', '    - a1', '- b'];
		removeItem(lines, 1, 1);
		expect(lines).toEqual(['- p', '  - a1', '- b']);
	});

	it('never cuts into a marker', () => {
		const lines = ['- a', '  - a1'];
		removeItem(lines, 0, -1);
		expect(lines).toEqual(['- a1']);
	});
});

describe('closeGap', () => {
	it('leaves one blank line between blocks', () => {
		const lines = ['A', '', '', 'C'];
		closeGap(lines, 2);
		expect(lines).toEqual(['A', '', 'C']);
	});

	it('strips a leading or trailing run', () => {
		const head = ['', '', 'A'];
		closeGap(head, 0);
		expect(head).toEqual(['A']);
		const tail = ['A', '', ''];
		closeGap(tail, 3);
		expect(tail).toEqual(['A']);
	});
});

describe('splitItem', () => {
	it('opens the next sibling with the text after the caret', () => {
		expect(splitItem('- hello world\n- b', 0, 6, null)).toEqual({
			body: '- hello \n- world\n- b',
			line: 1,
			at: 0
		});
	});

	it('carries the marker, with the next ordinal', () => {
		expect(splitItem('1. one two', 0, 4, null)).toEqual({
			body: '1. one \n2. two',
			line: 1,
			at: 0
		});
	});

	it("opens a first child under an open parent, with the first child's marker", () => {
		expect(splitItem('- a\n  - a1', 0, 1, 'open')).toEqual({
			body: '- a\n  - \n  - a1',
			line: 1,
			at: 0
		});
		expect(splitItem('- a\n  1. a1', 0, 1, 'open')).toEqual({
			body: '- a\n  1. \n  1. a1',
			line: 1,
			at: 0
		});
	});

	it('opens after the whole subtree of a closed parent', () => {
		expect(splitItem('- a\n  - a1\n    - a1x\n- b', 0, 1, 'closed')).toEqual({
			body: '- a\n  - a1\n    - a1x\n- \n- b',
			line: 3,
			at: 0
		});
	});

	it('continues a todo with an empty box, ticked or not, the caret past it', () => {
		expect(splitItem('- [ ] ab\n- b', 0, 6, null)).toEqual({
			body: '- [ ] ab\n- [ ] \n- b',
			line: 1,
			at: 4
		});
		expect(splitItem('- [x] one two', 0, 8, null).body).toBe('- [x] one \n- [ ] two');
		expect(splitItem('1. [ ] a', 0, 5, null).body).toBe('1. [ ] a\n2. [ ] ');
		expect(splitItem('- [ ]', 0, 3, null).body).toBe('- [ ]\n- [ ] ');
	});

	it('leaves the box with the text after a caret before it', () => {
		expect(splitItem('- [ ] ab', 0, 0, null)).toEqual({ body: '- \n- [ ] ab', line: 1, at: 0 });
	});

	it('keeps a mark whole when the caret is on or beside one of its delimiters', () => {
		expect(splitItem('- see *Arcadia*', 0, 12, null).body).toBe('- see *Arcadia*\n- ');
		expect(splitItem('- **_both_**', 0, 7, null).body).toBe('- **_both_**\n- ');
		expect(splitItem('- *a* b', 0, 2, null).body).toBe('- *a*\n-  b');
		expect(splitItem('- **bold**', 0, 7, null).body).toBe('- **bold**\n- ');
		expect(splitItem('- *Arcadia*', 0, 1, null).body).toBe('- \n- *Arcadia*');
		expect(splitItem('- **_both_**', 0, 3, null).body).toBe('- \n- **_both_**');
	});

	it('clamps the caret into the text', () => {
		expect(splitItem('- ab', 0, 99, null).body).toBe('- ab\n- ');
		expect(splitItem('- ab', 0, -1, null).body).toBe('- \n- ab');
	});
});

describe('splitBlock', () => {
	const one = { line: 0, lend: 0 };

	it('makes the text after the caret a paragraph of its own', () => {
		expect(splitBlock('one two\n\ntail', one, 3)).toEqual({ body: 'one\n\ntwo\n\ntail', line: 2 });
		expect(splitBlock('one two', one, 4)).toEqual({ body: 'one\n\ntwo', line: 2 });
	});

	it('leaves a heading above and a paragraph below', () => {
		expect(splitBlock('# one two\n\ntail', one, 5)).toEqual({
			body: '# one\n\ntwo\n\ntail',
			line: 2
		});
	});

	it('sets the lower half apart from a block on the very next line', () => {
		const out = { body: '# one\n\ntwo\n\ntail', line: 2 };
		expect(splitBlock('# one two\ntail', one, 5)).toEqual(out);
		expect(splitBlock('one two\n- item', one, 3)).toEqual({
			body: 'one\n\ntwo\n\n- item',
			line: 2
		});
	});

	it('counts no heading marker as text before the caret', () => {
		for (const at of [0, 1, 2]) expect(splitBlock('# Hello', one, at)).toBeNull();
		expect(splitBlock('## Hello', one, 3)).toBeNull();
		expect(splitBlock('# Hello', one, 3)).toEqual({ body: '# H\n\nello', line: 2 });
		expect(splitBlock('#tag x', one, 1)).toEqual({ body: '#\n\ntag x', line: 2 });
	});

	it('opens below a heading with no text', () => {
		expect(splitBlock('# ', one, 2)).toEqual({ end: 2 });
		expect(splitBlock('## \ntail', one, 1)).toEqual({ end: 3 });
	});

	it('is null on a blank first line above a rule', () => {
		expect(splitBlock('\n---', { line: 0, lend: 1 }, 0)).toBeNull();
	});

	it('cuts no rule and no image, and names their end', () => {
		const img = `![sweep](${'a'.repeat(32)}-642x402.png)`;
		for (const at of [0, 1, 3]) expect(splitBlock('---\n\ntail', one, at)).toEqual({ end: 3 });
		expect(splitBlock(`${img}\n\ntail`, one, 4)).toEqual({ end: img.length });
	});

	it('takes a line break at the caret as the split', () => {
		const two = { line: 0, lend: 1 };
		const out = { body: 'one\n\ntwo\n\ntail', line: 2 };
		expect(splitBlock('one\ntwo\n\ntail', two, 3)).toEqual(out);
		expect(splitBlock('one\ntwo\n\ntail', two, 4)).toEqual(out);
	});

	it('keeps the lines of both halves', () => {
		expect(splitBlock('a\nb c\nd', { line: 0, lend: 2 }, 3)).toEqual({
			body: 'a\nb\n\nc\nd',
			line: 3
		});
	});

	it('keeps a mark whole when the caret is on one of its delimiters', () => {
		expect(splitBlock('*a* b', one, 2)).toEqual({ body: '*a*\n\nb', line: 2 });
		expect(splitBlock('*one*', one, 1)).toBeNull();
		expect(splitBlock('*one*', one, 4)).toEqual({ end: 5 });
	});

	it('is null with no text before the caret', () => {
		expect(splitBlock('one two', one, 0)).toBeNull();
		expect(splitBlock('\n\n  one', { line: 2, lend: 2 }, 2)).toBeNull();
	});

	it('writes nothing with no text after the caret, and names the end of the block', () => {
		expect(splitBlock('one two\n\ntail', one, 7)).toEqual({ end: 7 });
		expect(splitBlock('one  \n\ntail', one, 3)).toEqual({ end: 5 });
		expect(splitBlock('a\nb\n\ntail', { line: 0, lend: 1 }, 3)).toEqual({ end: 3 });
		expect(splitBlock('# head\n\n\ntext', { line: 0, lend: 2 }, 8)).toEqual({ end: 6 });
	});
});

describe('setApart', () => {
	it('writes the lead of a block below the last one', () => {
		expect(setApart('one', 2)).toBe('one\n\n');
		expect(setApart('one\n', 2)).toBe('one\n\n');
		expect(setApart('one\n\n', 2)).toBe('one\n\n');
	});

	it('writes a blank line above a block inside the note, on its own line', () => {
		expect(setApart('one\n\ntwo', 2)).toBe('one\n\n\n\ntwo');
	});

	it('writes one below it too, above a block on the very next line', () => {
		expect(setApart('# one\ntwo', 2)).toBe('# one\n\n\n\ntwo');
	});

	it('writes a blank line below a block above the first one', () => {
		expect(setApart('one\n\ntwo', 0)).toBe('\n\none\n\ntwo');
		expect(setApart('\n\none', 0)).toBe('\n\none');
		expect(setApart('', 0)).toBe('');
	});
});

describe('joinBlocks', () => {
	it('joins an item into the item above, caret after its text and the space', () => {
		const r = joinBlocks('- a\n- b', { line: 1, lend: 1 }, { line: 0, lend: 0 });
		expect(r.body).toBe('- a b');
		expect(r.caret).toBe(4);
	});

	it("nests the joined item's children under the item above", () => {
		const r = joinBlocks('- a\n- b\n  - b1', { line: 1, lend: 1 }, { line: 0, lend: 0 });
		expect(r.body).toBe('- a b\n  - b1');
	});

	it('joins a paragraph into the paragraph above, keeping its own newlines', () => {
		const r = joinBlocks('one\ntwo\n\nthree\nfour', { line: 3, lend: 4 }, { line: 0, lend: 1 });
		expect(r.body).toBe('one\ntwo three\nfour');
		expect(r.caret).toBe('one\ntwo '.length);
	});

	it("lifts an item's children to the top level under a paragraph", () => {
		const r = joinBlocks('para\n\n- a\n  - a1', { line: 2, lend: 2 }, { line: 0, lend: 0 });
		expect(r.body).toBe('para a\n\n- a1');
		expect(r.caret).toBe(5);
	});

	it("doesn't take a separator when either side is empty", () => {
		const r = joinBlocks('- \n- b', { line: 1, lend: 1 }, { line: 0, lend: 0 });
		expect(r.body).toBe('- b');
		expect(r.caret).toBe(2);
	});

	it("drops a todo's box with its marker, keeping the box of the line above", () => {
		const r = joinBlocks('- [x] a\n- [ ] b', { line: 1, lend: 1 }, { line: 0, lend: 0 });
		expect(r.body).toBe('- [x] a b');
		expect(r.caret).toBe('- [x] a '.length);
		expect(joinBlocks('para\n\n- [ ] b', { line: 2, lend: 2 }, { line: 0, lend: 0 }).body).toBe(
			'para b'
		);
	});

	it("keeps a todo's box when the item above is empty, and doesn't add a space after an empty box", () => {
		expect(joinBlocks('- \n- [ ] b', { line: 1, lend: 1 }, { line: 0, lend: 0 }).body).toBe(
			'- [ ] b'
		);
		const r = joinBlocks('- [ ] \n- [ ] b', { line: 1, lend: 1 }, { line: 0, lend: 0 });
		expect(r.body).toBe('- [ ] b');
		expect(r.caret).toBe('- [ ] '.length);
	});

	it('closes the doubled gap the removal leaves', () => {
		const r = joinBlocks('A\n\nB\n\nC', { line: 2, lend: 2 }, { line: 0, lend: 0 });
		expect(r.body).toBe('A B\n\nC');
	});

	it('closes up the list a paragraph between two items joins into', () => {
		const r = joinBlocks('- a\n\nb\n\n- c', { line: 2, lend: 2 }, { line: 0, lend: 0 });
		expect(r.body).toBe('- a b\n- c');
		expect(r.caret).toBe(4);
		expect(joinBlocks('- a\n\nb\n\npara', { line: 2, lend: 2 }, { line: 0, lend: 0 }).body).toBe(
			'- a b\n\npara'
		);
		expect(joinBlocks('- a\n\n- b\n- c', { line: 2, lend: 2 }, { line: 0, lend: 0 }).body).toBe(
			'- a b\n\n- c'
		);
	});
});

describe('deleteBlock', () => {
	it('removes an emptied paragraph and the gap with it', () => {
		expect(deleteBlock('A\n\n\n\nC', { line: 2, lend: 2 })).toBe('A\n\nC');
	});

	it('removes an empty item and promotes its children', () => {
		expect(deleteBlock('- \n  - a1\n- b', { line: 0, lend: 0 })).toBe('- a1\n- b');
	});

	it('strips the trailing gap when the last block goes', () => {
		expect(deleteBlock('A\n\nB', { line: 2, lend: 2 })).toBe('A');
	});
});

describe('blockBounds', () => {
	it("spans the block's lines and measures its marker", () => {
		expect(blockBounds('para\n\n- [ ] task\nx', { line: 2, lend: 2 })).toEqual({
			from: 6,
			to: 16,
			prefix: 2
		});
	});

	it('covers a multi-line paragraph, marker-free', () => {
		expect(blockBounds('a\nb\n\nc', { line: 0, lend: 1 })).toEqual({ from: 0, to: 3, prefix: 0 });
	});
});
