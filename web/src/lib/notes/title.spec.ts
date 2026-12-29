import { describe, expect, it } from 'vitest';

import { cleanTitle, deriveTitle, fieldTitle, heldLabel, linkLine, liveTaken } from './title';
import type { Note } from './types';

const meta = (entries: Record<string, unknown>) => new Map(Object.entries(entries));
const MIRA = { title: 'Tidepools', id: 'n-mira', owner: 'u-mira' };

describe('liveTaken', () => {
	it('answers the title the doc asks for, in any case', () => {
		expect(liveTaken(meta({ title: 'Tidepools', taken: MIRA }))).toEqual(MIRA);
		expect(liveTaken(meta({ title: 'tidepools', taken: MIRA }))).toEqual(MIRA);
	});

	it('is none once a title is committed past it', () => {
		expect(liveTaken(meta({ title: 'Rockpools', taken: MIRA }))).toBeNull();
		expect(liveTaken(meta({ taken: MIRA }))).toBeNull();
	});

	it('is none for a marker it cannot read', () => {
		expect(liveTaken(meta({ title: 'Tidepools' }))).toBeNull();
		expect(liveTaken(meta({ title: 'Tidepools', taken: 'Tidepools' }))).toBeNull();
		expect(liveTaken(meta({ title: 'Tidepools', taken: { title: 'Tidepools' } }))).toBeNull();
	});
});

// Must agree with `held_label` in core/src/docs.rs.
describe('heldLabel', () => {
	it('is the first line of a body with words', () => {
		expect(heldLabel('\nsaw anemones\nmore', 'Tidepools')).toBe('saw anemones');
	});

	it('is the typed title over a body with no words', () => {
		expect(heldLabel('', 'Tidepools')).toBe('Tidepools');
		expect(heldLabel('  \n\n', 'Tidepools')).toBe('Tidepools');
		expect(heldLabel('![](3f7ac09b41d2e8a600112dd15e93b7ce-642x402.png)', 'Tidepools')).toBe(
			'Tidepools'
		);
	});

	it('is untitled with no title either', () => {
		expect(heldLabel('', undefined)).toBe('untitled');
		expect(heldLabel('', '  ')).toBe('untitled');
	});
});

describe('fieldTitle', () => {
	const draft = (title: string, body: string): Note => ({
		id: 'd',
		title,
		titled: false,
		body,
		tags: [],
		created_at: '',
		updated_at: ''
	});

	it('opens empty on the untitled placeholder, and on a held title it wears', () => {
		expect(fieldTitle(draft('untitled', ''))).toBe('');
		expect(fieldTitle(draft('Tidepools', ''))).toBe('Tidepools');
		expect(fieldTitle(draft('saw anemones', 'saw anemones'))).toBe('saw anemones');
	});
});

describe('linkLine', () => {
	it('puts the link in a paragraph of its own', () => {
		expect(linkLine('saw anemones', 'Tidepools')).toBe('\n\n[[Tidepools]]');
		expect(linkLine('saw anemones\n', 'Tidepools')).toBe('\n[[Tidepools]]');
		expect(linkLine('saw anemones\n\n', 'Tidepools')).toBe('[[Tidepools]]');
	});
});

// `derived_titles_match_the_client_grammar` (core/src/docs.rs) tests the
// server's `derived_title` on the same rules.
describe('deriveTitle', () => {
	it('takes the first non-empty line', () => {
		expect(deriveTitle('\n\nan idea about moss\nmore detail')).toBe('an idea about moss');
	});

	it('strips list bullets and inline markdown', () => {
		expect(deriveTitle('- call **the plumber** about [[Kitchen]]')).toBe(
			'call the plumber about Kitchen'
		);
	});

	it('drops a pipe, like every other character a title may not contain', () => {
		expect(deriveTitle('moss | lichen')).toBe('moss lichen');
	});

	it('collapses internal whitespace', () => {
		expect(deriveTitle('a   spaced\tout   thought')).toBe('a spaced out thought');
	});

	it('truncates long lines at a word boundary with an ellipsis', () => {
		const long =
			'a very long opening line that keeps going well past any reasonable title length limit';
		const title = deriveTitle(long);
		expect(title.length).toBeLessThanOrEqual(65);
		expect(title.endsWith('…')).toBe(true);
		expect(title).not.toMatch(/\s…$/);
	});

	it('falls back to untitled when nothing usable remains', () => {
		expect(deriveTitle('')).toBe('untitled');
		expect(deriveTitle('```')).toBe('```');
	});
});

describe('cleanTitle', () => {
	it.each([
		['a [ bracket', 'a bracket'],
		['a ] bracket', 'a bracket'],
		['a | pipe', 'a pipe'],
		['two\nlines', 'twolines']
	])('drops %j, closing the gap it leaves', (typed, kept) => {
		expect(cleanTitle(typed)).toEqual({ title: kept, dropped: true });
	});

	it('drops every offending character in one pass', () => {
		expect(cleanTitle('[[a|b]]\nc')).toEqual({ title: 'abc', dropped: true });
	});

	it('collapses a run of whitespace, without reporting it as dropped', () => {
		expect(cleanTitle('moss  lichen')).toEqual({ title: 'moss lichen', dropped: false });
		expect(cleanTitle('moss\tlichen')).toEqual({ title: 'moss lichen', dropped: false });
	});

	it('leaves the trailing space someone is still typing', () => {
		expect(cleanTitle('moss ')).toEqual({ title: 'moss ', dropped: false });
		expect(cleanTitle(' moss')).toEqual({ title: ' moss', dropped: false });
	});

	it('reports nothing dropped from a title that has none', () => {
		expect(cleanTitle('a plain title')).toEqual({ title: 'a plain title', dropped: false });
		expect(cleanTitle('')).toEqual({ title: '', dropped: false });
	});

	it('drops from the start of the second call too', () => {
		cleanTitle('[a]');
		expect(cleanTitle('[a]')).toEqual({ title: 'a', dropped: true });
	});

	it('leaves the markup deriveTitle strips, which a typed title may contain', () => {
		expect(cleanTitle('*emphatic* `code` #1').dropped).toBe(false);
	});
});

describe('parity with the server', () => {
	it('counts the cap in code points, not UTF-16 units', () => {
		const emoji = '🌱'.repeat(50);
		expect(deriveTitle(emoji)).toBe(emoji);
		const over = '🌱'.repeat(65);
		expect([...deriveTitle(over)]).toHaveLength(65);
		expect(deriveTitle(over).endsWith('…')).toBe(true);
	});

	it('never cuts a surrogate pair in half', () => {
		const cut = deriveTitle('🌱'.repeat(80));
		expect(cut).not.toMatch(/[\uD800-\uDBFF]…$/);
	});

	it('only strips a bullet when whitespace follows the dash', () => {
		expect(deriveTitle('- listed')).toBe('listed');
		expect(deriveTitle('-not-a-bullet')).toBe('-not-a-bullet');
	});

	it('skips a whole-line image reference like a blank line', () => {
		const name = '3f7ac09b41d2e8a600112dd15e93b7ce-642x402.png';
		expect(deriveTitle(`![teglon sweep](${name})\n\nthe sweep, annotated`)).toBe(
			'the sweep, annotated'
		);
		expect(deriveTitle(`![](${name})`)).toBe('untitled');
		expect(deriveTitle(`before ![](${name})`)).toBe(`before !(${name})`);
	});
});

// JS's `\s` and Rust's `char::is_whitespace` differ on two characters. The
// server's `js_space` (core/src/links.rs) matches `\s`.
describe('whitespace, where the two languages disagree by default', () => {
	it('treats a byte-order mark as whitespace', () => {
		expect(deriveTitle('\ufeff hello')).toBe('hello');
	});

	it('does not treat NEL as whitespace', () => {
		expect(deriveTitle('one\u0085two')).toBe('one\u0085two');
	});

	it('trims the cut with the same class', () => {
		expect(deriveTitle('a'.repeat(63) + '\u0085' + 'b'.repeat(10))).toBe(
			'a'.repeat(63) + '\u0085…'
		);
		expect(deriveTitle('a'.repeat(63) + '\ufeff' + 'b'.repeat(10))).toBe('a'.repeat(63) + '…');
	});
});
