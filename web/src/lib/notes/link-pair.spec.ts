import { describe, expect, it } from 'vitest';

import type { Splice } from './format';
import { pairBackspace, pairTyped } from './link-pair';

/** `|` in `text` is the caret. Returns the line after the edit, caret marked. */
function run(text: string, edit: (line: string, at: number) => Splice | null): string | null {
	const at = text.indexOf('|');
	const line = text.replace('|', '');
	const e = edit(line, at);
	if (!e) return null;
	const out = line.slice(0, e.from) + e.insert + line.slice(e.to);
	expect(e.anchor).toBe(e.head);
	return out.slice(0, e.head) + '|' + out.slice(e.head);
}

const typed = (text: string, key: string, first = text.replace('|', '')) =>
	run(text, (line, at) => pairTyped(line, at, key, first));

describe('a typed [', () => {
	it('closes a link opened with [[', () => {
		expect(typed('[|', '[')).toBe('[[|]]');
		expect(typed('see [|', '[')).toBe('see [[|]]');
	});

	it('closes it before whitespace or punctuation', () => {
		expect(typed('[| tail', '[')).toBe('[[|]] tail');
		expect(typed('([|)', '[')).toBe('([[|]])');
		expect(typed('[|.', '[')).toBe('[[|]].');
	});

	it('adds nothing before a word', () => {
		expect(typed('[|word', '[')).toBeNull();
	});

	it('adds nothing where ]] already follows', () => {
		expect(typed('[|]]', '[')).toBeNull();
	});

	it('adds nothing after any other character', () => {
		expect(typed('a|', '[')).toBeNull();
		expect(typed('|', '[')).toBeNull();
	});

	it('adds nothing in a code span', () => {
		expect(typed('`[|', '[')).toBeNull();
		expect(typed('`a` [|', '[')).toBe('`a` [[|]]');
	});

	it('adds nothing in a fenced code block', () => {
		expect(typed('[|', '[', '```')).toBeNull();
		expect(typed('[|', '[', '```ts')).toBeNull();
		expect(typed('[|', '[', 'para')).toBe('[[|]]');
	});
});

describe('a typed ]', () => {
	it('steps over the closing pair of an open link', () => {
		expect(typed('[[Ever|]]', ']')).toBe('[[Ever]|]');
		expect(typed('[[Ever]|]', ']')).toBe('[[Ever]]|');
		expect(typed('[[|]]', ']')).toBe('[[]|]');
	});

	it('inserts as typed outside an open link', () => {
		expect(typed('a|]', ']')).toBeNull();
		expect(typed('[[a]] b|]', ']')).toBeNull();
		expect(typed('[[Ever|', ']')).toBeNull();
	});

	it('inserts as typed in code', () => {
		expect(typed('`a[[0|]]`', ']')).toBeNull();
		expect(typed('a[[0|]]', ']', '```js')).toBeNull();
	});
});

describe('Backspace', () => {
	const back = (text: string) => run(text, pairBackspace);

	it('takes an empty pair back to one [', () => {
		expect(back('[[|]]')).toBe('[|');
		expect(back('see [[|]] tail')).toBe('see [| tail');
	});

	it('leaves a pair with a title alone', () => {
		expect(back('[[a|]]')).toBeNull();
		expect(back('[[|a]]')).toBeNull();
		expect(back('[|]]')).toBeNull();
	});
});
