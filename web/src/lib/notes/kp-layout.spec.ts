import { describe, expect, it } from 'vitest';

import { makeHyphenator } from '$lib/kp/hyphen';
import { EN_US } from '$lib/kp/patterns-en';

import { layoutParagraph, type KpLine, type MeasureCtx } from './kp-layout';
import { parseInline, type Inline } from './md';

const CHAR = 10;
const m: MeasureCtx = {
	leaf: (_leaf, s) => s.length * CHAR,
	space: () => CHAR,
	spaceStretch: CHAR / 2,
	spaceShrink: CHAR / 3
};

const layout = (md: string, widthChars: number): KpLine[] =>
	layoutParagraph(parseInline(md), widthChars * CHAR, m)!;

function tokText(toks: Inline[]): string {
	let s = '';
	for (const t of toks) {
		if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del') s += tokText(t.children);
		else if (t.kind === 'link') s += t.text ?? t.title;
		else if (t.kind === 'fnref') s += t.label;
		else s += t.text;
	}
	return s;
}

describe('layoutParagraph', () => {
	it('tiles: lines re-join with single spaces into the display text', () => {
		const md = 'the quick brown fox jumps over the lazy dog again and again today';
		const lines = layout(md, 20);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.map((l) => l.text).join(' ')).toBe(md);
	});

	it('every line matches its token slices and fits the measure', () => {
		const md = 'one two three four five six seven eight nine ten eleven twelve';
		const width = 18;
		const lines = layout(md, width);
		for (const l of lines) {
			expect(tokText(l.toks)).toBe(l.text);
			const spaces = l.text.split(' ').length - 1;
			expect(l.text.length * CHAR).toBeLessThanOrEqual(
				width * CHAR + spaces * m.spaceShrink + 1e-9
			);
		}
	});

	it('justifies exactly: natural width + spacing per gap lands on the measure', () => {
		const md = 'aa bb cc dd ee ff gg hh ii jj kk ll mm nn oo pp';
		const width = 14 * CHAR;
		const lines = layoutParagraph(parseInline(md), width, m)!;
		for (const l of lines.slice(0, -1)) {
			const gaps = l.text.split(' ').length - 1;
			expect(l.text.length * CHAR + l.spacing * gaps).toBeCloseTo(width, 6);
		}
		expect(lines.at(-1)?.spacing).toBeCloseTo(0, 3);
	});

	it('collapses whitespace runs like the browser', () => {
		const lines = layout('a   b\t\tc     d', 40);
		expect(lines.map((l) => l.text).join(' ')).toBe('a b c d');
	});

	it('rebuilds nested styled spans per line', () => {
		const md = 'plain **bold _ital inside_ more bold** tail tail tail tail';
		const lines = layout(md, 12);
		expect(lines.map((l) => l.text).join(' ')).toBe(
			'plain bold ital inside more bold tail tail tail tail'
		);
		const inEm = lines.find((l) => l.text.includes('inside'));
		expect(inEm).toBeDefined();
		const strong = inEm!.toks.find((t) => t.kind === 'strong');
		expect(strong).toBeDefined();
		expect(JSON.stringify(strong)).toContain('"em"');
	});

	it('never splits a code span', () => {
		const lines = layout('start `code span here` and some trailing words', 16);
		const withCode = lines.filter((l) => l.toks.some((t) => t.kind === 'code'));
		expect(withCode.length).toBe(1);
		const code = withCode[0]!.toks.find((t) => t.kind === 'code')!;
		expect(code.kind === 'code' && code.text).toBe('code span here');
	});

	it('never breaks inside a word that crosses a style boundary', () => {
		const lines = layout('aaaa bbbb**cccc** dddd eeee ffff gggg', 9);
		const host = lines.find((l) => l.text.includes('bbbb'));
		expect(host!.text).toContain('bbbbcccc');
	});

	it('splits a wikilink across lines without truncating its target', () => {
		const lines = layout('[[Some Rather Long Note Title Indeed]]', 12);
		expect(lines.length).toBeGreaterThan(1);
		const linkToks = lines.flatMap((l) => l.toks).filter((t) => t.kind === 'link');
		for (const t of linkToks) {
			expect(t.kind === 'link' && t.title).toBe('Some Rather Long Note Title Indeed');
		}
		expect(linkToks.map((t) => (t.kind === 'link' ? t.text : '')).join(' ')).toBe(
			'Some Rather Long Note Title Indeed'
		);
	});

	it('typesets an aliased wikilink at the width of its alias', () => {
		const lines = layout('ask [[Flower Child Imani SL34|Imani]] now', 20);
		expect(lines.map((l) => l.text).join('|')).toBe('ask Imani now');
		const link = lines.flatMap((l) => l.toks).find((t) => t.kind === 'link')!;
		expect(link.kind === 'link' && link.title).toBe('Flower Child Imani SL34');
	});

	it('keeps a blank-aliased wikilink in the line rather than dropping it', () => {
		const lines = layout('a [[Note|  ]] b', 20);
		expect(lines.map((l) => l.text).join('|')).toBe('a Note b');
		expect(lines.flatMap((l) => l.toks).some((t) => t.kind === 'link')).toBe(true);
	});

	it('keeps a footnote ref with its word', () => {
		const lines = layout('word[^1] and more words here to wrap', 10);
		const host = lines.find((l) => l.toks.some((t) => t.kind === 'fnref'));
		expect(host!.text).toContain('word1');
	});

	it('keeps a non-breaking space rigid: no break, no substitution', () => {
		const lines = layout('the mass is 10\u00a0kg exactly as it was weighed today', 10);
		const host = lines.find((l) => l.text.includes('10'));
		expect(host!.text).toContain('10\u00a0kg');
	});

	it('falls back to browser rendering when an atom exceeds the measure', () => {
		expect(
			layoutParagraph(parseInline('run `a rather long code span` now'), 10 * CHAR, m)
		).toBeNull();
	});

	it('falls back when text glued to an atom makes a run wider than the measure', () => {
		expect(layoutParagraph(parseInline('see (`abcdefgh`). now'), 10 * CHAR, m)).toBeNull();
	});

	it('marks trailing fragments of a split link as continuations', () => {
		const lines = layout('[[Some Rather Long Note Title Indeed]]', 12);
		const linkToks = lines.flatMap((l) => l.toks).filter((t) => t.kind === 'link');
		expect(linkToks.length).toBeGreaterThan(1);
		expect(linkToks.map((t) => (t.kind === 'link' ? !!t.cont : null))).toEqual([
			false,
			...Array(linkToks.length - 1).fill(true)
		]);
	});

	it('never sets an empty line for leading or trailing whitespace', () => {
		const lines = layout('  padded with spaces on both ends and enough words to wrap   ', 14);
		for (const l of lines) expect(l.text).not.toBe('');
		expect(lines.map((l) => l.text).join(' ')).toBe(
			'padded with spaces on both ends and enough words to wrap'
		);
	});

	it('returns null when there is nothing to typeset', () => {
		expect(layoutParagraph([], 200, m)).toBeNull();
		expect(layoutParagraph(parseInline('   '), 200, m)).toBeNull();
	});

	it('survives a word wider than the measure', () => {
		const lines = layout('tiny extraordinarilyoverlongword end', 8);
		expect(lines.map((l) => l.text).join(' ')).toBe('tiny extraordinarilyoverlongword end');
	});

	it('never hyphenates unless asked to', () => {
		const lines = layout('the quick brown fox jumps over the lazy dog again today', 12);
		for (const l of lines) expect(l.hyphen).toBeNull();
	});

	it('sets a line ragged when its gaps would be wider than eight spaces', () => {
		const long = 'extraordinarilylong';
		const cursed = layout(`aa bb ${long} end`, 20);
		expect(cursed[0]).toMatchObject({ text: 'aa bb', spacing: 0 });
		const loose = layout(`aaaa bbbb cccc ${long} end`, 19);
		expect(loose[0]!.text).toBe('aaaa bbbb cccc');
		expect(loose[0]!.spacing).toBeCloseTo(25, 6);
	});
});

describe('layoutParagraph with hyphenation', () => {
	const hyphenate = makeHyphenator(EN_US);
	const layoutH = (md: string, widthChars: number): KpLine[] =>
		layoutParagraph(parseInline(md), widthChars * CHAR, m, { hyphenate })!;

	/** The display text, rejoined as the clipboard does it, with no space after
	    a hyphenated line. */
	const rejoin = (lines: KpLine[]) =>
		lines.map((l, i) => l.text + (l.hyphen || i + 1 === lines.length ? '' : ' ')).join('');

	const PROSE =
		'typography is the art of arranging letters beautifully and legibly, and ' +
		'hyphenation is what separates a paragraph from a ransom note';

	it('breaks words to tighten the rag', () => {
		const lines = layoutH(PROSE, 14);
		expect(lines.some((l) => l.hyphen === 'soft')).toBe(true);
	});

	it('tiles: the lines still rebuild the display text exactly', () => {
		for (const width of [10, 14, 18, 25, 40]) {
			expect(rejoin(layoutH(PROSE, width))).toBe(PROSE);
		}
	});

	it('leaves the drawn hyphen out of the text, which CSS supplies instead', () => {
		const soft = layoutH(PROSE, 14).filter((l) => l.hyphen === 'soft');
		expect(soft.length).toBeGreaterThan(0);
		for (const l of soft) expect(l.text.endsWith('-')).toBe(false);
	});

	it('charges the hyphen its width, so a broken line still fits the measure', () => {
		const width = 14;
		for (const l of layoutH(PROSE, width)) {
			const shown = l.text.length + (l.hyphen === 'soft' ? 1 : 0);
			const spaces = l.text.split(' ').length - 1;
			expect(shown * CHAR).toBeLessThanOrEqual(width * CHAR + spaces * m.spaceShrink + 1e-9);
		}
	});

	it('breaks after a hyphen the author wrote, adding no second one', () => {
		// neither half of "well-known" has a pattern break, so the word can only
		// split at its hyphen
		const lines = layoutH('aaaa well-known bbbb cccc dddd eeee', 8);
		const hard = lines.find((l) => l.hyphen === 'hard');
		expect(hard).toBeDefined();
		expect(hard!.text.endsWith('well-')).toBe(true);
		expect(rejoin(lines)).toBe('aaaa well-known bbbb cccc dddd eeee');
	});

	it('never hyphenates a word split by a style boundary', () => {
		const lines = layoutH('aaaa bbbb beauti**ful** cccc dddd eeee ffff', 9);
		expect(lines.some((l) => l.text.includes('beautiful'))).toBe(true);
		expect(rejoin(lines)).toBe('aaaa bbbb beautiful cccc dddd eeee ffff');
	});

	it('never breaks at a non-breaking space, beside a hyphen or not', () => {
		const cases = [
			'the payload weighs 10\u00a0kilograms exactly as it was measured between\u00a0pages',
			'the range 1999\u00a0-\u00a02001 covers everything that was written back then',
			'see figure\u00a03 and table\u00a04 for the beautifully typeset comparison'
		];
		for (const src of cases) {
			for (const width of [8, 12, 16]) {
				const lines = layoutH(src, width);
				for (const l of lines) {
					expect(l.text.startsWith('\u00a0')).toBe(false);
					expect(l.text.endsWith('\u00a0')).toBe(false);
				}
				expect(rejoin(lines)).toBe(src);
			}
		}
	});

	it('never hyphenates a styled word, whose hyphen the line could not match', () => {
		for (const md of [
			'aaaa **beautifully typeset** bbbb cccc dddd eeee ffff',
			'aaaa _beautifully typeset_ bbbb cccc dddd eeee ffff',
			'aaaa ~~beautifully typeset~~ bbbb cccc dddd eeee ffff',
			'aaaa [[Beautifully Typeset Note]] bbbb cccc dddd eeee'
		]) {
			const lines = layoutH(md, 10);
			for (const l of lines) expect(l.hyphen).not.toBe('soft');
		}
		// the same words unstyled do break, so the fixtures are wide enough
		const bare = layoutH('aaaa beautifully typeset bbbb cccc dddd eeee ffff', 10);
		expect(bare.some((l) => l.hyphen === 'soft')).toBe(true);
	});

	it('never hyphenates inside an atom', () => {
		const lines = layoutH('start `beautiful typography` and hyphenation follows', 20);
		const code = lines.flatMap((l) => l.toks).filter((t) => t.kind === 'code');
		expect(code.length).toBe(1);
		const c = code[0]!;
		expect(c.kind === 'code' && c.text).toBe('beautiful typography');
	});

	// The paragraph terminator is a flagged penalty too.
	it('never marks the last line hyphenated', () => {
		for (const width of [8, 12, 14, 20]) {
			const lines = layoutH(PROSE, width);
			expect(lines.at(-1)?.hyphen).toBeNull();
		}
	});

	it('keeps every line an exact slice of its own tokens', () => {
		for (const l of layoutH(PROSE, 12)) expect(tokText(l.toks)).toBe(l.text);
	});
});

describe('a newline in the text', () => {
	it('ends a line, ragged, and marks it', () => {
		const lines = layout('aa bb\ncc dd ee ff gg hh ii jj kk ll', 14);
		expect(lines[0]).toMatchObject({ text: 'aa bb', hyphen: null, nl: true });
		expect(lines[0]!.spacing).toBeCloseTo(0, 3);
		expect(lines.slice(1).every((l) => !l.nl)).toBe(true);
		expect(
			lines
				.slice(1)
				.map((l) => l.text)
				.join(' ')
		).toBe('cc dd ee ff gg hh ii jj kk ll');
	});

	it('repeats a span it falls in on both lines', () => {
		const lines = layout('**aa\nbb** cc', 20);
		expect(lines.map((l) => l.toks)).toEqual([
			[{ kind: 'strong', children: [{ kind: 'text', text: 'aa' }] }],
			[
				{ kind: 'strong', children: [{ kind: 'text', text: 'bb' }] },
				{ kind: 'text', text: ' cc' }
			]
		]);
	});

	it("doesn't set a line for a run with nothing in it, and still justifies the rest", () => {
		const lines = layout('**aa bb cc dd ee ff gg hh ii\n**', 14);
		expect(lines.map((l) => l.text).join(' ')).toBe('aa bb cc dd ee ff gg hh ii');
		expect(lines.some((l) => 'nl' in l)).toBe(false);
	});

	it('marks no line in a paragraph without one', () => {
		expect(layout('aa bb cc dd ee ff gg hh ii jj kk ll', 14).some((l) => 'nl' in l)).toBe(false);
	});
});
