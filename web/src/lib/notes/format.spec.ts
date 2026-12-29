import { describe, expect, it } from 'vitest';

import {
	aliasText,
	formatsOf,
	kindOf,
	kindRange,
	markRange,
	markSplice,
	marksAt,
	selectionFormats,
	setBlockKind,
	toggleLink,
	toggleMark,
	wrapTyped,
	type BlockKind,
	type Mark,
	type MarkDir,
	type Reselected,
	type Splice
} from './format';
import { parseInline } from './md';

/** `‹a›` is a selection and `|` a caret, in and out. */
function sel(s: string): [string, number, number] {
	const caret = s.indexOf('|');
	if (!s.includes('‹')) return [s.replace('|', ''), caret, caret];
	const a = s.indexOf('‹');
	const b = s.indexOf('›') - 1;
	return [s.replace('‹', '').replace('›', ''), a, b];
}

function show(text: string, sp: Splice | null): string {
	if (!sp) return 'null';
	const t = text.slice(0, sp.from) + sp.insert + text.slice(sp.to);
	const [a, b] = [Math.min(sp.anchor, sp.head), Math.max(sp.anchor, sp.head)];
	return a === b
		? t.slice(0, a) + '|' + t.slice(a)
		: t.slice(0, a) + '‹' + t.slice(a, b) + '›' + t.slice(b);
}

const mark = (s: string, m: Mark) => {
	const [t, a, b] = sel(s);
	return show(t, toggleMark(t, a, b, m));
};

describe('toggleMark', () => {
	it('wraps a selection, and unwraps it on the second press', () => {
		expect(mark('the ‹whole loop› runs', 'strong')).toBe('the **‹whole loop›** runs');
		expect(mark('the **‹whole loop›** runs', 'strong')).toBe('the ‹whole loop› runs');
		expect(mark('the ‹**whole loop**› runs', 'strong')).toBe('the ‹whole loop› runs');
	});

	it('reads an edge on a delimiter as the text beside it', () => {
		expect(mark('‹**alpha› rest**', 'strong')).toBe('‹alpha› **rest**');
		expect(mark('‹**alpha›** rest', 'strong')).toBe('‹alpha› rest');
		expect(mark('**‹alpha**› rest', 'strong')).toBe('‹alpha› rest');
		expect(mark('‹**al›pha**', 'strong')).toBe('‹al›**pha**');
	});

	it('moves an edge off nested delimiters once, never into the inner span', () => {
		expect(mark('‹**__a__ b**›', 'strong')).toBe('‹__a__ b›');
		expect(mark('**‹a __b__›**', 'strong')).toBe('‹a __b__›');
		expect(mark('‹*_this_ one*›', 'em')).toBe('‹_this_ one›');
		expect(mark('*‹see _this_›*', 'em')).toBe('‹see _this_›');
		expect(mark('**‹__a__› b**', 'strong')).toBe('**‹a› b**');
	});

	it('leaves the edge whitespace of a selection outside', () => {
		expect(mark('a‹ word ›b', 'del')).toBe('a ~~‹word›~~ b');
	});

	it('splits a span around a selection inside it', () => {
		expect(mark('**the whole ‹loop›**', 'strong')).toBe('**the whole** ‹loop›');
		expect(mark('**a ‹b› c**', 'strong')).toBe('**a** ‹b› **c**');
	});

	it('widens over the spans of its own mark it overlaps, and merges them', () => {
		expect(mark('‹a **b** c›', 'strong')).toBe('**‹a b c›**');
		expect(mark('**ab** ‹cd›', 'strong')).toBe('**ab** **‹cd›**');
		expect(mark('**a‹b** c›d', 'strong')).toBe('**‹ab c›**d');
	});

	it('widens over a span of another mark it cuts', () => {
		expect(mark('**bold ‹text** more›', 'em')).toBe('_‹**bold text** more›_');
	});

	it('widens over a link or code span it cuts', () => {
		expect(mark('see [[Ash ‹Twin]] now›', 'strong')).toBe('see **‹[[Ash Twin]] now›**');
		expect(mark('a `co‹de` b›', 'em')).toBe('a _‹`code` b›_');
	});

	it('nests em in strong with _, which the reader parses', () => {
		const out = mark('**bold ‹text›**', 'em');
		expect(out).toBe('**bold _‹text›_**');
		const t = out.replace(/[‹›]/g, '');
		expect(parseInline(t)).toEqual([
			{
				kind: 'strong',
				children: [
					{ kind: 'text', text: 'bold ' },
					{ kind: 'em', children: [{ kind: 'text', text: 'text' }] }
				]
			}
		]);
	});

	it('uses __ for strong against a *, where ** would read as ***', () => {
		const out = mark('*‹word›*', 'strong');
		expect(out).toBe('*__‹word›__*');
		expect(parseInline(out.replace(/[‹›]/g, ''))).toEqual([
			{ kind: 'em', children: [{ kind: 'strong', children: [{ kind: 'text', text: 'word' }] }] }
		]);
	});

	it('picks the form that keeps the span around it', () => {
		expect(mark('*foo ‹bar› baz*', 'strong')).toBe('*foo __‹bar›__ baz*');
		expect(mark('__foo ‹bar› baz__', 'em')).toBe('__foo *‹bar›* baz__');
		expect(mark('‹*word*›', 'strong')).toBe('__‹*word*›__');
		expect(mark('*foo | bar*', 'strong')).toBe('*foo __|__ bar*');
	});

	it('refuses a mark no form of which the reader can parse there', () => {
		expect(mark('**un‹believ›able**', 'em')).toBe('null');
	});

	it('uses * for em against a word character, where _ declines', () => {
		expect(mark('un‹believ›able', 'em')).toBe('un*‹believ›*able');
	});

	it('opens an empty pair at a caret, and drops it on the second press', () => {
		expect(mark('a |', 'em')).toBe('a _|_');
		expect(mark('a _|_', 'em')).toBe('a |');
		expect(mark('a **|**', 'strong')).toBe('a |');
	});

	it('nests a pair inside an empty pair of another mark', () => {
		expect(mark('a **|**', 'em')).toBe('a **_|_**');
	});

	it('steps out past the closer from the end of a span', () => {
		expect(mark('a _fast|_ b', 'em')).toBe('a _fast_| b');
	});

	it('unwraps the span a caret is inside', () => {
		expect(mark('a **fa|st** b', 'strong')).toBe('a fa|st b');
	});

	it('ignores a selection of only whitespace', () => {
		expect(mark('a‹  ›b', 'strong')).toBe('null');
	});
});

describe('marksAt', () => {
	it('names the marks over a caret or selection', () => {
		const t = '**a _b_ c** d';
		expect(marksAt(t, 5, 5).sort()).toEqual(['em', 'strong']);
		expect(marksAt(t, 2, 9)).toEqual(['strong']);
		expect(marksAt(t, 12, 12)).toEqual([]);
	});
});

describe('toggleLink', () => {
	const link = (s: string) => {
		const [t, a, b] = sel(s);
		return show(t, toggleLink(t, a, b));
	};

	it('makes a selection the alias of a link with no title, and a selected link text again', () => {
		expect(link('ask ‹Gabbro› now')).toBe('ask [[||Gabbro]] now');
		expect(link('ask [[‹Gabbro›]] now')).toBe('ask ‹Gabbro› now');
		expect(link('ask ‹[[Gabbro]]› now')).toBe('ask ‹Gabbro› now');
		expect(link('ask ‹ [[Gabbro]] › now')).toBe('ask  ‹Gabbro›  now');
	});

	it('leaves the alias the reader showed when it unlinks', () => {
		expect(link('see ‹[[Gabbro|the probe]]› now')).toBe('see ‹the probe› now');
		expect(link('see ‹[[Gabbro›]] now')).toBe('see ‹Gabbro› now');
	});

	it('never links inside a link', () => {
		expect(link('‹[[Gabbro› Smith]]')).toBe('null');
		expect(link('see [[Gab‹bro›]] now')).toBe('null');
		expect(link('see [[Gabbro|the ‹probe]]› now')).toBe('null');
	});

	it('opens a bare [[ at a caret', () => {
		expect(link('ask |')).toBe('ask [[|');
	});

	it('refuses a title a link cannot hold', () => {
		expect(link('‹a]b›')).toBe('null');
	});
});

describe('the web link command', () => {
	const web = (s: string) => {
		const [t, a, b] = sel(s);
		return show(t, markSplice(t, a, b, 'extlink'));
	};

	it('makes a selection the text of a link, the caret where the address goes', () => {
		expect(web('ask‹ the probe › now')).toBe('ask [the probe](https://|)  now');
		expect(web('‹- buy milk›')).toBe('- [buy milk](https://|)');
		expect(web('see **‹bold›** now')).toBe('see **[bold](https://|)** now');
	});

	it('makes a selected URL the address, the caret where the text goes', () => {
		expect(web('see ‹https://ex.com/a› now')).toBe('see [|](https://ex.com/a) now');
		expect(web('‹https://ex.com/a_(b)›')).toBe('[|](https://ex.com/a_%28b%29)');
	});

	it('opens a link with both halves empty at a caret', () => {
		expect(web('ask |')).toBe('ask [|](https://)');
	});

	it('makes a selected link its text again', () => {
		expect(web('see ‹[the site](https://ex.com)› now')).toBe('see ‹the site› now');
		expect(web('see [‹the site›](https://ex.com) now')).toBe('see ‹the site› now');
		expect(web('a ` b ‹[the\nsite](https://ex.com)›')).toBe('a ` b ‹the\nsite›');
	});

	it('never links inside a link or code, or across a mark', () => {
		expect(web('see [the ‹site›](https://ex.com)')).toBe('null');
		expect(web('see [site](‹https://ex.com›)')).toBe('null');
		expect(web('see [si|te](https://ex.com)')).toBe('null');
		expect(web('‹see [[Gabbro]]›')).toBe('null');
		expect(web('see `co|de`')).toBe('null');
		expect(web('**|bold**')).toBe('**[|](https://)bold**');
		expect(web('‹see **bo›ld**')).toBe('null');
		expect(web('‹a]b›')).toBe('null');
		expect(web('```\n‹code›\n```')).toBe('null');
	});

	it('takes back an unfinished link instead of making one inside it', () => {
		expect(web('see [|](https://) now')).toBe('see | now');
		expect(web('see [word](https://|) now')).toBe('see ‹word› now');
		expect(web('see [‹word›](https://) now')).toBe('see ‹word› now');
		expect(web('see ‹[word](https://)› now')).toBe('see ‹word› now');
	});

	it('takes the place of an unfinished note link, and the reverse', () => {
		expect(web('see [[||word]] now')).toBe('see [word](https://|) now');
		const note = (s: string) => {
			const [t, a, b] = sel(s);
			return show(t, markSplice(t, a, b, 'link'));
		};
		expect(note('see [word](https://|) now')).toBe('see [[||word]] now');
		expect(note('see [|](https://) now')).toBe('see [[| now');
		expect(web('see [[|')).toBe('see [|](https://)');
		expect(web('see [[|]] now')).toBe('see [|](https://) now');
		expect(web('see [[|Gabbro]] now')).toBe('null');
		expect(note('see [word](https://ex.com|) now')).toBe('null');
	});

	it('links in a table cell, since it adds no pipe', () => {
		const rest = ' | b |\n|---|---|\n| 1 | 2 |';
		expect(web(`| ‹a›${rest}`)).toBe(`| [a](https://|)${rest}`);
	});
});

describe('kindOf', () => {
	it.each([
		['plain', 'p'],
		['## two', 'h2'],
		['#### four', 'other'],
		['a | b\n--- | ---', 'other'],
		['> said', 'quote'],
		['  - item', 'ul'],
		['3. item', 'ol'],
		['- [x] done', 'todo'],
		['```', null],
		['---', null]
	] as const)('%s is %s', (line, kind) => {
		expect(kindOf(line)).toBe(kind);
	});
});

describe('setBlockKind', () => {
	const run = (body: string, line: number, lend: number, to: BlockKind, caret: number) =>
		setBlockKind(body, { line, lend }, to, caret);

	it('turns a paragraph into a heading, joining its lines', () => {
		expect(run('one\ntwo', 0, 1, 'h2', 5)).toEqual({ body: '## one two', line: 0, at: 8 });
	});

	it('turns the kind a block already is back into a paragraph', () => {
		expect(run('## one', 0, 0, 'h2', 4)).toEqual({ body: 'one', line: 0, at: 1 });
	});

	it('keeps a list item indent between list kinds', () => {
		expect(run('- a\n  - b', 1, 1, 'todo', 1)).toEqual({ body: '- a\n  - [ ] b', line: 1, at: 5 });
		expect(run('- [ ] b', 0, 0, 'ol', 4)).toEqual({ body: '1. b', line: 0, at: 0 });
	});

	it('quotes every line of a paragraph', () => {
		expect(run('one\ntwo', 0, 1, 'quote', 5)).toEqual({ body: '> one\n> two', line: 0, at: 9 });
	});

	it('unquotes every line', () => {
		expect(run('> one\n> two', 0, 1, 'p', 9)).toEqual({ body: 'one\ntwo', line: 0, at: 5 });
	});

	it('separates a new paragraph from the paragraphs beside it', () => {
		expect(run('above\n# head\nbelow', 1, 1, 'p', 3)).toEqual({
			body: 'above\n\nhead\n\nbelow',
			line: 2,
			at: 1
		});
	});

	it('separates a new paragraph from a list item on either side', () => {
		expect(run('- a\n- b\n- c', 1, 1, 'p', 1)).toEqual({
			body: '- a\n\nb\n\n- c',
			line: 2,
			at: 1
		});
		expect(run('- [ ] task', 0, 0, 'p', 0)).toEqual({ body: 'task', line: 0, at: 0 });
		expect(run('- a\n  - a1', 0, 0, 'p', 0)).toEqual({ body: 'a\n\n  - a1', line: 0, at: 0 });
		expect(run('- a\n# h', 1, 1, 'p', 0)).toEqual({ body: '- a\n\nh', line: 2, at: 0 });
	});

	it('turns a heading of level 4 to 6 into a paragraph, and into nothing else', () => {
		expect(run('#### Deep', 0, 0, 'p', 0)).toEqual({ body: 'Deep', line: 0, at: 0 });
		expect(run('###### Deep', 0, 0, 'p', 9)).toEqual({ body: 'Deep', line: 0, at: 2 });
		expect(run('#### Deep', 0, 0, 'h1', 0)).toBeNull();
	});

	it('refuses a block no kind button can make', () => {
		expect(run('```\ncode\n```', 0, 2, 'h1', 0)).toBeNull();
	});

	it('keeps the rest of a numbered list out of the new paragraph', () => {
		expect(run('1. a\n2. b\n3. c', 0, 0, 'p', 1)).toEqual({
			body: 'a\n\n2. b\n3. c',
			line: 0,
			at: 1
		});
	});

	it('keeps a new quote apart from the quote above it', () => {
		expect(run('> said\nmy reply', 1, 1, 'quote', 2)).toEqual({
			body: '> said\n\n> my reply',
			line: 2,
			at: 4
		});
	});

	it('refuses a paragraph its text would make into another kind', () => {
		expect(run('## 1. Background', 0, 0, 'p', 5)).toBeNull();
	});

	it('refuses a result that is not one block on its own lines', () => {
		expect(run('- ', 0, 0, 'p', 0)).toBeNull();
		expect(run('> a\n>\n> b\nnext', 0, 2, 'p', 1)).toBeNull();
		expect(run('>\n> text', 0, 1, 'p', 0)).toBeNull();
	});
});

describe('the block around a mark', () => {
	const at = (s: string, cmd: Mark | 'link') => {
		const [t, a, b] = sel(s);
		return show(t, markSplice(t, a, b, cmd));
	};

	it('keeps a mark off the block’s own syntax', () => {
		expect(at('‹# Title›', 'strong')).toBe('# **‹Title›**');
		expect(at('‹- [ ] buy milk›', 'em')).toBe('- [ ] _‹buy milk›_');
		expect(at('‹> said›', 'link')).toBe('> [[||said]]');
	});

	it('keeps a mark off every line’s `>` in a quote', () => {
		expect(at('> one\n‹> two›', 'strong')).toBe('> one\n> **‹two›**');
		expect(at('> one\n|> two', 'strong')).toBe('> one\n> **|**two');
	});

	it('keeps a mark off a footnote definition’s label and a table’s pipes', () => {
		expect(at('‹[^1]: note›', 'strong')).toBe('[^1]: **‹note›**');
		const table = '| a | b |\n|---|---|\n| 1 | 2 |';
		expect(at(`‹${table}›`, 'strong')).toBe('null');
		expect(at('| ‹a› | b |\n|---|---|\n| 1 | 2 |', 'strong')).toBe(
			'| **‹a›** | b |\n|---|---|\n| 1 | 2 |'
		);
	});

	it('opens a pair in an empty block, the paragraph about to be written', () => {
		expect(at('|', 'em')).toBe('_|_');
		expect(at('|', 'strong')).toBe('**|**');
	});

	it('reads an empty bold pair as the text it waits for, not a rule', () => {
		expect(at('**|**', 'strong')).toBe('|');
		expect(at('**|**', 'em')).toBe('**_|_**');
		expect(formatsOf('****', 2, 2)).toEqual({ marks: ['strong'], kind: 'p' });
		expect(at('abc\n|', 'strong')).toBe('abc\n**|**');
		expect(at('abc\n**|**', 'strong')).toBe('abc\n|');
	});

	it('turns off an inner pair, leaving the bold pair it sits in', () => {
		expect(at('**_|_**', 'em')).toBe('**|**');
		expect(at('_**|**_', 'em')).toBe('**|**');
		expect(at('abc\n**_|_**', 'em')).toBe('abc\n**|**');
	});

	it('never reads a span’s own delimiter as an empty pair', () => {
		expect(formatsOf('**abc**', 1, 1)).toEqual({ marks: [], kind: 'p' });
		expect(at('*|*abc**', 'em')).toBe('null');
	});

	it('never opens a code fence with an empty pair', () => {
		expect(at('`|', 'code')).toBe('null');
		expect(at('|`foo', 'code')).toBe('null');
	});

	it('refuses marks in code, an image or a rule', () => {
		expect(at('```js\nconst |x = 1;\n```', 'code')).toBe('null');
		expect(at('‹---›', 'strong')).toBe('null');
	});

	it('reads the kind from the text, a typed heading included', () => {
		expect(formatsOf('# **x**', 4, 4)).toEqual({ marks: ['strong'], kind: 'h1' });
		expect(formatsOf('```\ncode\n```', 5, 5)).toEqual({ marks: [], kind: null });
	});

	it('only wraps a typed delimiter over text, never the syntax', () => {
		expect(wrapTyped('a b', 1, 2, '*')).toBeNull();
		expect(wrapTyped('# Title', 0, 7, '*')).toBeNull();
		expect(wrapTyped('# Title', 2, 7, '*')).toMatchObject({ insert: '*Title*' });
		expect(wrapTyped('a b\nc d', 2, 5, '*')).toMatchObject({ insert: '*b\nc*' });
		expect(wrapTyped('a b\n\nc d', 2, 6, '*')).toBeNull();
	});
});

describe('the link command on a selection', () => {
	const chord = (s: string) => {
		const [t, a, b] = sel(s);
		return show(t, markSplice(t, a, b, 'link'));
	};

	it('makes the selection the alias of a link with no title, the caret where the title goes', () => {
		expect(chord('ask ‹the probe› now')).toBe('ask [[||the probe]] now');
	});

	it('leaves the spaces at the ends of the selection outside', () => {
		expect(chord('ask‹ the probe › now')).toBe('ask [[||the probe]]  now');
	});

	it('refuses a selection of spaces, and one a link cannot hold', () => {
		expect(chord('ask‹   ›now')).toBe('null');
		for (const s of ['‹a[b›', '‹a]b›', '‹a|b›', '‹one\ntwo›']) expect(chord(s)).toBe('null');
	});

	it('refuses a selection over code or an inline node that is not a mark', () => {
		expect(chord('‹see `code`›')).toBe('null');
		expect(chord('see `co‹de` now›')).toBe('null');
		expect(chord('‹see [[Gabbro]]›')).toBe('null');
		expect(chord('‹see [the site](https://example.com)›')).toBe('null');
		expect(chord('‹see ![a](i.png)›')).toBe('null');
		expect(chord('‹see[^1]›')).toBe('null');
		expect(chord('‹see https://example.com›')).toBe('null');
	});

	it('refuses a selection that cuts a mark', () => {
		expect(chord('‹see **bo›ld**')).toBe('null');
		expect(chord('**bo‹ld** now›')).toBe('null');
		expect(chord('‹see _it›_')).toBe('null');
		expect(chord('~~st‹rike~~ now›')).toBe('null');
		expect(chord('*‹*bold›**')).toBe('null');
	});

	it('links a selection wholly inside a mark, or around a whole one', () => {
		expect(chord('see **‹bold›** now')).toBe('see **[[||bold]]** now');
		expect(chord('‹see **bold**›')).toBe('[[||see **bold**]]');
	});

	it('keeps a list marker outside', () => {
		expect(chord('‹- buy milk›')).toBe('- [[||buy milk]]');
	});

	it('refuses a table cell and a code block', () => {
		expect(chord('| ‹a› | b |\n|---|---|\n| 1 | 2 |')).toBe('null');
		expect(chord('```\n‹code›\n```')).toBe('null');
	});
});

describe('aliasText', () => {
	const esc = (s: string) => {
		const [t, at] = sel(s);
		return show(t, aliasText(t, at));
	};

	it('puts the alias back as text, selected', () => {
		expect(esc('ask [[||the probe]] now')).toBe('ask ‹the probe› now');
	});

	it('takes an empty alias away whole', () => {
		expect(esc('ask [[||]] now')).toBe('ask | now');
	});

	it('is null for a typed title, no alias, no pair, or code', () => {
		expect(esc('ask [[Ga||the probe]] now')).toBe('null');
		expect(esc('ask [[|]] now')).toBe('null');
		expect(esc('ask |the probe]] now')).toBe('null');
		expect(esc('`ask [[||the probe]]` now')).toBe('null');
		expect(esc('```\nask [[||the probe]]\n```')).toBe('null');
	});
});

describe('a mark in one direction', () => {
	const go = (s: string, m: Mark, dir: MarkDir) => {
		const [t, a, b] = sel(s);
		return show(t, markSplice(t, a, b, m, dir));
	};

	it('puts the mark on text that has none or some of it, and leaves marked text', () => {
		expect(go('the ‹north shelf› at', 'strong', 'on')).toBe('the **‹north shelf›** at');
		expect(go('the ‹north **shelf**› at', 'strong', 'on')).toBe('the **‹north shelf›** at');
		expect(go('the **‹north shelf›** at', 'strong', 'on')).toBe('null');
		expect(go('the **north ‹shelf›** at', 'strong', 'on')).toBe('null');
	});

	it('takes the mark off marked text, and leaves text that has none or some of it', () => {
		expect(go('the **‹north shelf›** at', 'strong', 'off')).toBe('the ‹north shelf› at');
		expect(go('the **north ‹shelf›** at', 'strong', 'off')).toBe('the **north** ‹shelf› at');
		expect(go('the ‹north **shelf**› at', 'strong', 'off')).toBe('null');
		expect(go('the ‹north shelf› at', 'strong', 'off')).toBe('null');
	});

	it('grows over a link or a code span that the selection ends in', () => {
		expect(go('see [[Old ‹pier]] now›', 'strong', 'on')).toBe('see **‹[[Old pier]] now›**');
		expect(go('‹run `make› all` now', 'em', 'on')).toBe('_‹run `make all`›_ now');
	});
});

/** `‹a›` is the selection of a body, in and out. */
function act(s: string, f: (t: string, a: number, b: number) => Reselected | null): string {
	const [t, a, b] = sel(s);
	const r = f(t, a, b);
	return r ? r.body.slice(0, r.a) + '‹' + r.body.slice(r.a, r.b) + '›' + r.body.slice(r.b) : 'null';
}

describe('markRange', () => {
	const bold = (s: string) => act(s, (t, a, b) => markRange(t, a, b, 'strong'));

	it('marks one block and keeps the words selected', () => {
		expect(bold('the ‹north› shelf')).toBe('the **‹north›** shelf');
	});

	it('marks all of the text across blocks when some of it has no mark', () => {
		expect(bold('one ‹two\n\nthree\n\n- fo›ur')).toBe('one **‹two**\n\n**three**\n\n- **fo›**ur');
		expect(bold('**one ‹two**\n\nthr›ee')).toBe('**one ‹two**\n\n**thr›**ee');
	});

	it('takes the mark off all of it when all of the text has it', () => {
		expect(bold('**one ‹two**\n\n**thr›ee**')).toBe('**one** ‹two\n\nthr›**ee**');
		expect(bold('‹**one**\n\n## **two**›')).toBe('‹one\n\n## two›');
	});

	it('leaves a code block as it is, and only reads the blocks that can take a mark', () => {
		const code = '```\ncode\n```';
		expect(bold(`a‹bc\n\n${code}\n\nde›f`)).toBe(`a**‹bc**\n\n${code}\n\n**de›**f`);
		expect(bold(`**a‹bc**\n\n${code}\n\n**de›f**`)).toBe(`**a**‹bc\n\n${code}\n\nde›**f**`);
		expect(bold(`‹${code}›`)).toBe('null');
	});

	it('makes a whole link bold for a selection that ends inside it', () => {
		expect(bold('one ‹two\n\nsee [[Old pi›er]]')).toBe('one **‹two**\n\n**see [[Old pier]]›**');
	});
});

describe('kindRange', () => {
	const kind = (s: string, to: BlockKind) => act(s, (t, a, b) => kindRange(t, a, b, to));

	it('makes a run of paragraphs one list, and the list paragraphs again', () => {
		expect(kind('o‹ne\n\ntwo\n\nthr›ee', 'ul')).toBe('- o‹ne\n- two\n- thr›ee');
		expect(kind('- o‹ne\n- two\n- thr›ee', 'ul')).toBe('o‹ne\n\ntwo\n\nthr›ee');
	});

	it('gives a run of mixed kinds the kind', () => {
		expect(kind('# o‹ne\n\ntwo\n\n- thr›ee', 'h2')).toBe('## o‹ne\n\n## two\n\n## thr›ee');
		expect(kind('o‹ne\n\n- [ ] two\n\n> thr›ee', 'todo')).toBe(
			'- [ ] o‹ne\n- [ ] two\n- [ ] thr›ee'
		);
	});

	it('leaves a code block in the run as it is', () => {
		const code = '```\ncode\n```';
		expect(kind(`o‹ne\n\n${code}\n\ntw›o`, 'h1')).toBe(`# o‹ne\n\n${code}\n\n# tw›o`);
		expect(kind(`o‹ne\n\n${code}\n\ntw›o`, 'ul')).toBe(`- o‹ne\n\n${code}\n\n- tw›o`);
		expect(kind(`‹${code}›`, 'h1')).toBe('null');
	});

	it('keeps an item that leaves the list apart from the items beside it', () => {
		expect(kind('- a\n- ‹b›\n- c', 'p')).toBe('- a\n\n‹b›\n\n- c');
		expect(kind('- a\n- ‹b›\n- c', 'ol')).toBe('- a\n1. ‹b›\n- c');
	});
});

describe('selectionFormats', () => {
	const of = (s: string) => selectionFormats(...sel(s));

	it('reads the marks that all of the text has, and the kind of its blocks', () => {
		expect(of('**o‹ne**\n\n**_tw›o_**')).toEqual({ marks: ['strong'], kind: 'p' });
		expect(of('# o‹ne\n\n## tw›o')).toEqual({ marks: [], kind: 'mixed' });
		expect(of('- o‹ne\n- tw›o')).toEqual({ marks: [], kind: 'ul' });
	});

	it("doesn't read a block that cannot take a mark", () => {
		expect(of('**o‹ne**\n\n```\ncode\n```\n\n**tw›o**')).toEqual({ marks: ['strong'], kind: 'p' });
		expect(of('‹```\ncode\n```›')).toEqual({ marks: [], kind: null });
	});
});
