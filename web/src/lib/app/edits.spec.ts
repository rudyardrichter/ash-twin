import { describe, expect, it } from 'vitest';

import { cursorTargets, parseBlocks } from '$lib/notes/md';

import {
	blockSpan,
	deleteLines,
	pasteAt,
	pasteBelow,
	shiftLines,
	subtreeSpan,
	targetRange,
	trimBlankEdges
} from './edits';

const md = [
	'First paragraph',
	'continues here.',
	'',
	'- top a',
	'  - child a1',
	'    - grandchild',
	'  - child a2',
	'- top b',
	'',
	'Tail paragraph.'
].join('\n');

const blocks = parseBlocks(md);
const lines = md.split('\n');
const openAll = () => false;
const closedAll = () => true;

describe('targetRange', () => {
	it('spans all source lines of a paragraph', () => {
		const targets = cursorTargets(blocks, openAll);
		expect(targetRange(blocks, targets[0]!, openAll)).toEqual({ start: 0, end: 1 });
	});

	it('is a single line for a leaf and for an OPEN parent', () => {
		const targets = cursorTargets(blocks, openAll);
		const topA = targets.find((t) => t.line === 3)!;
		const grandchild = targets.find((t) => t.line === 5)!;
		expect(targetRange(blocks, topA, openAll)).toEqual({ start: 3, end: 3 });
		expect(targetRange(blocks, grandchild, openAll)).toEqual({ start: 5, end: 5 });
	});

	it('spans the whole subtree for a CLOSED fold (vim linewise-on-fold)', () => {
		const targets = cursorTargets(blocks, closedAll);
		const topA = targets.find((t) => t.line === 3)!;
		expect(targetRange(blocks, topA, closedAll)).toEqual({ start: 3, end: 6 });
	});

	it('spans a nested closed fold to its own subtree only', () => {
		const isClosed = (foldLine: number) => foldLine === 4;
		const targets = cursorTargets(blocks, isClosed);
		const a1 = targets.find((t) => t.line === 4)!;
		expect(targetRange(blocks, a1, isClosed)).toEqual({ start: 4, end: 5 });
	});
});

describe('blockSpan', () => {
	it('a paragraph owns its trailing blank run (dap flavor)', () => {
		expect(blockSpan(lines, { start: 0, end: 1 })).toEqual({ start: 0, end: 2 });
	});

	it('a document-end paragraph owns its leading blank run instead', () => {
		expect(blockSpan(lines, { start: 9, end: 9 })).toEqual({ start: 8, end: 9 });
	});

	it('list lines own no blanks', () => {
		expect(blockSpan(lines, { start: 7, end: 7 })).toEqual({ start: 7, end: 7 });
		expect(blockSpan(lines, { start: 3, end: 6 })).toEqual({ start: 3, end: 6 });
	});
});

describe('deleteLines + trimBlankEdges', () => {
	it('removes an inclusive range', () => {
		expect(deleteLines('a\nb\nc\nd', { start: 1, end: 2 })).toBe('a\nd');
	});

	it('clamps out-of-range ends', () => {
		expect(deleteLines('a\nb', { start: 1, end: 99 })).toBe('a');
	});

	it('deleting every line leaves the empty body', () => {
		expect(deleteLines('a\nb', { start: 0, end: 1 })).toBe('');
	});

	it('trimBlankEdges strips boundary blanks but keeps inner separators', () => {
		expect(trimBlankEdges(['', 'a', '', 'b', ''])).toEqual(['a', '', 'b']);
		expect(trimBlankEdges(['a'])).toEqual(['a']);
	});
});

describe('pasteAt', () => {
	it('inserts list lines between list lines with no separator', () => {
		const r = pasteAt('- a\n- c', 1, ['- b']);
		expect(r.body).toBe('- a\n- b\n- c');
		expect(r.firstLine).toBe(1);
	});

	it('separates an inserted paragraph from paragraph neighbors', () => {
		const r = pasteAt('above\n\nbelow', 3, ['pasted']);
		expect(r.body).toBe('above\n\nbelow\n\npasted');
		expect(r.firstLine).toBe(4);
	});

	it('separates a paragraph from a list neighbor', () => {
		const r = pasteAt('- a\n- b', 2, ['para']);
		expect(r.body).toBe('- a\n- b\n\npara');
		expect(r.firstLine).toBe(3);
	});

	it('count > 1 repeats paragraphs with separators, list lines without', () => {
		expect(pasteAt('', 0, ['p1'], 2).body).toBe('p1\n\np1\n');
		expect(pasteAt('', 0, ['- x'], 2).body).toBe('- x\n- x\n');
	});

	it('pastes into an empty body without stray separators', () => {
		const r = pasteAt('', 0, ['hello']);
		expect(r.body).toBe('hello\n');
		expect(r.firstLine).toBe(0);
	});

	it('is a no-op when there is nothing to paste', () => {
		for (const [register, count] of [
			[[], 1],
			[[], 9],
			[['x'], 0],
			[['x'], -1]
		] as [string[], number][]) {
			expect(pasteAt('a\nb', 1, register, count)).toEqual({ body: 'a\nb', firstLine: 1 });
			expect(pasteAt('hello world', 0, register, count).body).toBe('hello world');
		}
	});
});

describe('blockSpan never eats a blank that is holding two blocks apart', () => {
	it('leaves the separator when the block above it has none of its own', () => {
		const body = 'Intro line\n> a quote\n\nNext para';
		const span = blockSpan(body.split('\n'), { start: 1, end: 1 });
		expect(span).toEqual({ start: 1, end: 1 });
		expect(deleteLines(body, span)).toBe('Intro line\n\nNext para');
	});

	it('still takes it when the block above ends in a blank of its own', () => {
		const body = 'Intro line\n\n> a quote\n\nNext para';
		const span = blockSpan(body.split('\n'), { start: 2, end: 2 });
		expect(span).toEqual({ start: 2, end: 3 });
		expect(deleteLines(body, span)).toBe('Intro line\n\nNext para');
	});

	it('leaves it under a list line, which owns no blank below it', () => {
		const body = '- z\n- a\n\n- b';
		expect(blockSpan(body.split('\n'), { start: 1, end: 1 })).toEqual({ start: 1, end: 1 });
	});

	it('takes it under the first block, list line or not: nothing above needs it', () => {
		for (const body of ['- a\n\n- b', '- a\n\n\nb', 'a\n\n\n- b']) {
			const span = blockSpan(body.split('\n'), { start: 0, end: 0 });
			expect(deleteLines(body, span)).toBe(body.split('\n').at(-1));
		}
	});
});

describe('a block flanked by blank runs leaves ONE separator, not two', () => {
	// Only a list reaches this; a paragraph's span includes its trailing blank run.
	const md2 = 'para\n\n- a\n  - a1\n\npara2';

	it('takes one of the two blanks that surround it', () => {
		const span = blockSpan(md2.split('\n'), { start: 2, end: 3 });
		expect(span).toEqual({ start: 2, end: 4 });
		expect(deleteLines(md2, span)).toBe('para\n\npara2');
	});

	it('so dd/dw then P round-trips the body exactly, as on a paragraph', () => {
		const lines = md2.split('\n');
		const span = blockSpan(lines, { start: 2, end: 3 });
		const rest = deleteLines(md2, span);
		const register = trimBlankEdges(lines.slice(span.start, span.end + 1));
		const at = blockSpan(rest.split('\n'), { start: 2, end: 2 }).start;
		expect(pasteAt(rest, at, register).body).toBe(md2);
	});

	it('leaves a lone separator alone: no blank above means none to spare', () => {
		const body = 'para\n- a\n  - a1\n\npara2';
		expect(blockSpan(body.split('\n'), { start: 1, end: 2 })).toEqual({ start: 1, end: 2 });
	});
});

describe('pasteBelow', () => {
	const at = (body: string, end: number) => pasteBelow(body.split('\n'), end);

	it('is directly under a list line, blank below or not', () => {
		expect(at('- a\n\n- b', 0)).toBe(1);
		expect(at('head\n\n- x\n\ntail', 2)).toBe(3);
	});

	it('is past the blank run any other block owns', () => {
		expect(at('# H\n\n- a', 0)).toBe(2);
		expect(at('para\n\n\npara', 0)).toBe(3);
		expect(at('# h\npara', 0)).toBe(1);
	});

	it('stops short of the final newline', () => {
		expect(at('x\n\ny\n', 2)).toBe(3);
		expect(at('x\n\n', 0)).toBe(2);
	});
});

describe('pasteAt scales to an absurd count', () => {
	it('does not overflow the argument stack', () => {
		const register = Array.from({ length: 12 }, (_, i) => `- l${i}`);
		const { body } = pasteAt('- x', 1, register, 9999);
		expect(body.split('\n').length).toBe(9999 * 12 + 1);
	});
});

describe('dd + p block round-trips', () => {
	function dd(body: string, range: { start: number; end: number }) {
		const lines = body.split('\n');
		const span = blockSpan(lines, range);
		const rest = deleteLines(body, span);
		return { rest, register: trimBlankEdges(lines.slice(span.start, span.end + 1)), span };
	}

	it('paragraph dd takes its separator; P before the next block restores exactly', () => {
		const { rest, register } = dd(md, { start: 0, end: 1 });
		expect(rest.split('\n')[0]).toBe('- top a');
		expect(register).toEqual(['First paragraph', 'continues here.']);
		expect(pasteAt(rest, 0, register).body).toBe(md);
	});

	it('closed-fold dd then paste-after another item restores the subtree intact', () => {
		const { rest, register } = dd(md, { start: 3, end: 6 });
		expect(register).toEqual(['- top a', '  - child a1', '    - grandchild', '  - child a2']);
		const r = pasteAt(rest, 4, register);
		expect(r.body.split('\n').slice(3, 8)).toEqual([
			'- top b',
			'- top a',
			'  - child a1',
			'    - grandchild',
			'  - child a2'
		]);
		expect(r.firstLine).toBe(4);
	});

	it('pasting a paragraph after a paragraph keeps the blocks separate', () => {
		const two = 'first para\n\nsecond para';
		const { rest, register } = dd(two, { start: 0, end: 0 });
		expect(rest).toBe('second para');
		const r = pasteAt(rest, 1, register);
		expect(r.body).toBe('second para\n\nfirst para');
		expect(parseBlocks(r.body)).toHaveLength(2);
	});

	it("document-end paragraph dd doesn't leave trailing blanks, and round-trips", () => {
		const { rest, register } = dd(md, { start: 9, end: 9 });
		expect(rest.endsWith('- top b')).toBe(true);
		const r = pasteAt(rest, rest.split('\n').length, register);
		expect(r.body).toBe(md);
	});
});

describe('a body ending in a newline', () => {
	const cut = (body: string, range: { start: number; end: number }) => {
		const lines = body.split('\n');
		const span = blockSpan(lines, range);
		const register = trimBlankEdges(lines.slice(span.start, span.end + 1));
		return { rest: deleteLines(body, span), register, at: span.start };
	};

	it('keeps it when the last paragraph is cut, and P puts the paragraph back exactly', () => {
		const body = 'x\n\ny\n';
		const { rest, register, at } = cut(body, { start: 2, end: 2 });
		expect(rest).toBe('x\n');
		expect(pasteAt(rest, at, register).body).toBe(body);
	});

	it('keeps it when the last list is cut, with no blank left behind', () => {
		const body = 'x\n\n- a\n';
		const { rest, register, at } = cut(body, { start: 2, end: 2 });
		expect(rest).toBe('x\n');
		expect(pasteAt(rest, at, register).body).toBe(body);
	});

	it('keeps it when p pastes after the last block', () => {
		const lines = 'x\n\ny\n'.split('\n');
		const at = blockSpan(lines, { start: 2, end: 2 }).end + 1;
		expect(pasteAt('x\n\ny\n', at, ['z']).body).toBe('x\n\ny\n\nz\n');
	});
});

describe('subtreeSpan', () => {
	it('takes the deeper run after the span, and stops at the first sibling', () => {
		expect(subtreeSpan(blocks, lines, { start: 4, end: 4 })).toEqual({ start: 4, end: 5 });
		expect(subtreeSpan(blocks, lines, { start: 3, end: 3 })).toEqual({ start: 3, end: 6 });
	});

	it('measures the extent from the SHALLOWEST item, not the span’s last line', () => {
		expect(subtreeSpan(blocks, lines, { start: 3, end: 4 })).toEqual({ start: 3, end: 6 });
		expect(subtreeSpan(blocks, lines, { start: 4, end: 5 })).toEqual({ start: 4, end: 5 });
	});

	it('leaves a leaf, a last item, and a non-list line alone', () => {
		expect(subtreeSpan(blocks, lines, { start: 5, end: 5 })).toEqual({ start: 5, end: 5 });
		expect(subtreeSpan(blocks, lines, { start: 7, end: 7 })).toEqual({ start: 7, end: 7 });
		expect(subtreeSpan(blocks, lines, { start: 0, end: 1 })).toEqual({ start: 0, end: 1 });
	});
});

describe('shiftLines', () => {
	const at = (body: string, n: number) => body.split('\n')[n];
	const shift = (b: string, range: { start: number; end: number }, dir: 1 | -1) =>
		shiftLines(parseBlocks(b), b, range, dir);

	it('indents under the previous sibling, moving the whole span by one level', () => {
		expect(at(shift(md, { start: 6, end: 6 }, 1), 6)).toBe('    - child a2');
		const span = shift(md, { start: 6, end: 7 }, 1);
		expect(span.split('\n').slice(6, 8)).toEqual(['    - child a2', '  - top b']);
	});

	it('dedents by one level, keeping the depths inside the span', () => {
		const out = shift(md, { start: 4, end: 5 }, -1);
		expect(out.split('\n').slice(4, 6)).toEqual(['- child a1', '  - grandchild']);
	});

	it('indents under an item deeper than itself: the level above it is still free', () => {
		expect(at(shift(md, { start: 7, end: 7 }, 1), 7)).toBe('  - top b');
	});

	it('refuses an indent that would skip a level, having no parent for it', () => {
		expect(shift(md, { start: 3, end: 6 }, 1)).toBe(md);
		expect(shift(md, { start: 4, end: 5 }, 1)).toBe(md);
	});

	it('refuses a dedent at depth 0, and either way on a span with no list line', () => {
		expect(shift(md, { start: 3, end: 6 }, -1)).toBe(md);
		expect(shift(md, { start: 0, end: 1 }, 1)).toBe(md);
		expect(shift(md, { start: 0, end: 1 }, -1)).toBe(md);
	});

	// shifting the rest would change the depths inside the span, since it must
	// move together as one outline
	it('reads the guard off the first list line, not the first line', () => {
		expect(shift(md, { start: 0, end: 7 }, 1)).toBe(md);
		const overIndented = 'intro\n\n  - deep\n    - deeper';
		expect(shift(overIndented, { start: 0, end: 3 }, -1).split('\n').slice(2)).toEqual([
			'- deep',
			'  - deeper'
		]);
	});

	// The second list's first item has no parent to take the indent.
	it('stops at the end of the run, never reaching a later list', () => {
		const two = ['- a', '- b', '', 'para', '', '- second top', '  - its child'].join('\n');
		expect(shift(two, { start: 1, end: 6 }, 1).split('\n').slice(5)).toEqual([
			'- second top',
			'  - its child'
		]);
	});

	it('leaves a list-looking line inside a fenced code block alone', () => {
		const fenced = ['- a', '- b', '```yaml', '- x', '  - y', '```'].join('\n');
		const out = shift(fenced, { start: 1, end: 5 }, 1);
		expect(out.split('\n')).toEqual(['- a', '  - b', '```yaml', '- x', '  - y', '```']);
		expect(shift(fenced, { start: 3, end: 4 }, 1)).toBe(fenced);
	});
});
