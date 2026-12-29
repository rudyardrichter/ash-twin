import { describe, expect, it } from 'vitest';

import { diffEdits, editsOnto, rebase, type Splice } from './diff';

function apply(old: string, edits: Splice[]): string {
	let out = old;
	for (const e of [...edits].reverse())
		out = out.slice(0, e.at) + e.insert + out.slice(e.at + e.del);
	return out;
}

const cases: [string, string, string][] = [
	['nothing', 'a\nb', 'a\nb'],
	['a word', 'one two\nthree', 'one 2\nthree'],
	['two far lines', 'a\nb\nc\nd\ne', 'A\nb\nc\nd\nE'],
	['a new line', 'a\nc', 'a\nb\nc'],
	['a new first line', 'a', 'z\na'],
	['a new last line', 'a', 'a\nb'],
	['a trailing newline', 'a', 'a\n'],
	['from empty', '', 'a\nb'],
	['to empty', 'a\nb', ''],
	['a deleted line', 'a\nb\nc', 'a\nc'],
	['repeated lines', 'x\n\ny\n\nz', 'x\n\nnew\n\ny\n\nz'],
	['a surrogate pair', 'a😀b', 'a😁b']
];

describe('diffEdits', () => {
	it.each(cases)('turns one body into the other: %s', (_, old, next) => {
		expect(apply(old, diffEdits(old, next))).toBe(next);
	});

	it('keeps text between two changes out of every splice', () => {
		const edits = diffEdits('a\nkeep this\nc', 'A\nkeep this\nC');
		expect(edits).toEqual([
			{ at: 0, del: 1, insert: 'A' },
			{ at: 12, del: 1, insert: 'C' }
		]);
	});

	it('trims a changed line to the characters that differ', () => {
		expect(diffEdits('the quick fox', 'the slow fox')).toEqual([{ at: 4, del: 5, insert: 'slow' }]);
	});

	it('inserts around a word it keeps, never retyping it', () => {
		expect(diffEdits('the quick fox', 'the fast quick fox, jumping')).toEqual([
			{ at: 4, del: 0, insert: 'fast ' },
			{ at: 13, del: 0, insert: ', jumping' }
		]);
	});

	it('is empty for equal bodies', () => {
		expect(diffEdits('same\nbody', 'same\nbody')).toEqual([]);
	});
});

describe('editsOnto', () => {
	it('keeps text between two changes out of every splice, with no base', () => {
		expect(editsOnto('a\nkeep this\nc', 'A\nkeep this\nC')).toEqual([
			{ at: 0, del: 1, insert: 'A' },
			{ at: 12, del: 1, insert: 'C' }
		]);
	});
});

describe('rebase', () => {
	const moved = (from: string, mine: string, onto: string) =>
		apply(onto, rebase(diffEdits(from, mine), from, onto));

	it.each([
		['the same text', 'a\nb', 'a\nB', 'a\nb', 'a\nB'],
		['their change elsewhere', 'a\nb\nc', 'A\nb\nc', 'a\nb\nC', 'A\nb\nC'],
		['text only the base has, written again', 'x\nA\ny', 'x\nA\ny\nZ', 'x\ny', 'x\ny\nZ'],
		['a delete of text they deleted too', 'a b c', 'a c', 'a c', 'a c'],
		['a delete around their insert', 'a b c', 'a c', 'a b! c', 'a !c'],
		[
			'an insert inside text they replaced',
			'the quick fox',
			'the quiXck fox',
			'the slow fox',
			'the slowX fox'
		],
		['an insert where they inserted', 'ab', 'aYb', 'aXb', 'aXYb'],
		['to and from empty', '', 'new', 'theirs', 'theirsnew']
	])('keeps both sides: %s', (_, from, mine, onto, want) => {
		expect(moved(from, mine, onto)).toBe(want);
	});
});
