import { describe, expect, it } from 'vitest';

import type { Splice } from './format';
import { enterInLink, madeBy, type MadeLink, movedBy, typedInLink, unlink } from './made-link';

type Edit = (text: string, at: number, made: MadeLink | null) => Splice | null;

function run(s: string, edit: Edit, was: string | null = ''): string {
	const at = s.indexOf('|');
	const text = s.replace('|', '');
	const sp = edit(text, at, was === null ? null : { from: text.lastIndexOf('[', at - 1), was });
	if (!sp) return 'null';
	const out = text.slice(0, sp.from) + sp.insert + text.slice(sp.to);
	if (sp.anchor === sp.head) return out.slice(0, sp.head) + '|' + out.slice(sp.head);
	return out.slice(0, sp.anchor) + '‹' + out.slice(sp.anchor, sp.head) + '›' + out.slice(sp.head);
}

const typed =
	(key: string): Edit =>
	(text, at, made) =>
		typedInLink(text, at, key, made);

describe('Enter in a web link that the command made', () => {
	const enter = (s: string) => run(s, enterInLink);

	it('goes from the text to an empty address, and out of a finished link', () => {
		expect(enter('a [site|](https://) b')).toBe('a [site](https://|) b');
		expect(enter('a [site](https://ex.com|) b')).toBe('a [site](https://ex.com)| b');
		expect(enter('a [site|](https://ex.com) b')).toBe('a [site](https://ex.com)| b');
	});

	it('leaves the text of the other half where one is empty', () => {
		expect(enter('a [site](https://|) b')).toBe('a site| b');
		expect(enter('a [|](https://ex.com) b')).toBe('a https://ex.com| b');
		expect(enter('a [|](https://) b')).toBe('a | b');
		expect(enter('a [ |](https://ex.com) b')).toBe('a https://ex.com| b');
	});

	it('is null elsewhere, so that Enter splits the block', () => {
		for (const s of ['[site](https://ex.com)|', '[si|te](https://ex.com)', '[](x|)'])
			expect(enter(s), s).toBe('null');
	});

	it('works after a stray backtick, after a !, and on a later line', () => {
		expect(enter('press ` [site](https://ex.com|)')).toBe('press ` [site](https://ex.com)|');
		expect(enter('Wow![|](https://)')).toBe('Wow!|');
		expect(enter('[a](https://a.b)\n[c](https://c.d) [e](https://|)')).toBe(
			'[a](https://a.b)\n[c](https://c.d) e|'
		);
	});
});

describe('Esc in a web link that the command made', () => {
	it('selects the text of a link with an empty half', () => {
		expect(run('a [site](https://|) b', unlink)).toBe('a ‹site› b');
		expect(run('a [|](https://ex.com) b', unlink)).toBe('a ‹https://ex.com› b');
		expect(run('a [site](https://ex.com|) b', unlink)).toBe('null');
	});

	it('gives back a selected URL as it was', () => {
		const back = (url: string, address: string) => run(`[|](${address})`, unlink, url);
		expect(back('https://a.b/c_(d)', 'https://a.b/c_%28d%29')).toBe('‹https://a.b/c_(d)›');
		expect(back('https://a.b/c_%28d%29', 'https://a.b/c_%28d%29')).toBe('‹https://a.b/c_%28d%29›');
		expect(back('https://a.b/c|d', 'https://a.b/c%7Cd')).toBe('‹https://a.b/c|d›');
	});

	it('gives back the parentheses of an address that was typed', () => {
		expect(run('[|](https://a.b/c_%28d%29)', unlink)).toBe('‹https://a.b/c_(d)›');
	});

	it('takes back an empty title too', () => {
		const text = 'a [[|site]] b';
		expect(unlink(text, 4, null)).toMatchObject({ insert: 'site', anchor: 2, head: 6 });
	});
});

describe('a key typed in a web link that the command made', () => {
	it('steps over the link’s own bracket, also inside other parentheses', () => {
		expect(run('a [site|](https://)', typed(']'))).toBe('a [site]|(https://)');
		expect(run('a [site]|(https://)', typed('('))).toBe('a [site](|https://)');
		expect(run('1) (see [x](https://a.b|)', typed(')'))).toBe('1) (see [x](https://a.b)|');
	});

	it('escapes a parenthesis typed in the address', () => {
		expect(run('[x](https://a.b/a_|)', typed('('))).toBe('[x](https://a.b/a_%28|)');
		expect(run('[x](https://a.b/a_%28b|)', typed(')'))).toBe('[x](https://a.b/a_%28b%29|)');
		expect(run('[x](https://a.b/a_%28b%29|)', typed(')'))).toBe('[x](https://a.b/a_%28b%29)|');
	});

	it('drops the first scheme when a second one is typed', () => {
		expect(run('[x](https://http:/|)', typed('/'))).toBe('[x](http://|)');
		expect(run('[x](https://a.b|)', typed('/'))).toBe('null');
	});
});

describe('the link that the command made', () => {
	const made: MadeLink = { from: 4, was: '' };

	it('moves with the text before it', () => {
		expect(movedBy(made, 0, 0, 'abc')).toEqual({ ...made, from: 7 });
		expect(movedBy(made, 4, 4, 'abc')).toEqual({ ...made, from: 7 });
		expect(movedBy(made, 0, 2, '')).toEqual({ ...made, from: 2 });
		expect(movedBy(made, 5, 9, '')).toEqual(made);
	});

	it('gets no help once its [ is deleted, until an undo brings the link back', () => {
		const gone = movedBy(made, 4, 18, 'docs');
		expect(enterInLink('the [docs](https://)', 19, gone)).toBeNull();
		const typed = movedBy(gone, 4, 4, '[');
		expect(enterInLink('the [docs](https://)', 19, typed)).toBeNull();
		const back = movedBy(gone, 4, 8, '[docs](https://)');
		expect(enterInLink('the [docs](https://)', 19, back)).not.toBeNull();
	});

	it('leaves a | escaped in a table', () => {
		const text = '| [](https://a.b/c%7Cd) | b |\n| --- | --- |';
		const sp = unlink(text, 3, { from: 2, was: 'https://a.b/c|d' });
		expect(sp?.insert).toBe('https://a.b/c%7Cd');
	});

	it('is null when the command took a link away', () => {
		const sp = { from: 0, to: 18, insert: 'x', anchor: 0, head: 1 };
		expect(madeBy('[x](https://a.b/c)', sp)).toBeNull();
	});
});

it('leaves a link typed by hand alone, whose ) may be the text’s', () => {
	for (const edit of [enterInLink, unlink, typed(')'), typed('(')])
		expect(run('(see [x](https://|)', edit, null)).toBe('null');
	const other: MadeLink = { from: 0, was: '' };
	expect(enterInLink('see [x](https://a.b)', 19, other)).toBeNull();
});
