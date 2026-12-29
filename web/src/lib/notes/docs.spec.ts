import { describe, expect, it } from 'vitest';

import { diffSplice } from './docs.svelte';

function applied(old: string, next: string): string {
	const { at, del, insert } = diffSplice(old, next);
	return old.slice(0, at) + insert + old.slice(at + del);
}

describe('diffSplice', () => {
	it('finds the minimal single splice', () => {
		expect(diffSplice('', 'new')).toEqual({ at: 0, del: 0, insert: 'new' });
		expect(diffSplice('old', '')).toEqual({ at: 0, del: 3, insert: '' });
		expect(diffSplice('abc', 'axc')).toEqual({ at: 1, del: 1, insert: 'x' });
		expect(diffSplice('one three', 'one two three')).toEqual({ at: 5, del: 0, insert: 'wo t' });
		expect(diffSplice('same', 'same')).toEqual({ at: 4, del: 0, insert: '' });
	});

	it('never double-counts an overlapping prefix and suffix', () => {
		expect(applied('aa', 'aaa')).toBe('aaa');
		expect(applied('aaa', 'aa')).toBe('aa');
		expect(applied('abab', 'ab')).toBe('ab');
	});

	it('reconstructs the target across arbitrary edits', () => {
		const cases: Array<[string, string]> = [
			['hello world', 'hello brave world'],
			['hello brave world', 'hello world'],
			['- a\n- b\n- c', '- a\n- c'],
			['x', 'y'],
			['café au lait', 'cafè au lait']
		];
		for (const [old, next] of cases) expect(applied(old, next)).toBe(next);
	});

	it('never splits a surrogate pair in either string', () => {
		// 𝄞 and 𝄢 share a high surrogate, so a code-unit prefix would stop
		// between the halves.
		const old = 'a𝄞b';
		const next = 'a𝄢b';
		const { at, del, insert } = diffSplice(old, next);
		expect(applied(old, next)).toBe(next);
		expect(at).toBe(1);
		expect(del).toBe(2);
		expect(insert).toBe('𝄢');
	});
});
