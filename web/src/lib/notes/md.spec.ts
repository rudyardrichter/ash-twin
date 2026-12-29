import { describe, expect, it } from 'vitest';

import {
	allFoldLines,
	cursorTargets,
	firstLink,
	foldCounts,
	ordLabel,
	parseBlocks,
	parseInline,
	softBreaks,
	subtreeFoldLines,
	wikilinkTitles,
	type Inline
} from './md';

const txt = (text: string) => [{ kind: 'text', text }];

describe('parseInline', () => {
	it('tokenizes code, strong and wikilinks around plain text', () => {
		expect(parseInline('see `h`/`l` and **bold** in [[Some note]] end')).toEqual([
			{ kind: 'text', text: 'see ' },
			{ kind: 'code', text: 'h' },
			{ kind: 'text', text: '/' },
			{ kind: 'code', text: 'l' },
			{ kind: 'text', text: ' and ' },
			{ kind: 'strong', children: txt('bold') },
			{ kind: 'text', text: ' in ' },
			{ kind: 'link', title: 'Some note' },
			{ kind: 'text', text: ' end' }
		]);
	});

	it('tokenizes *em* and _em_', () => {
		expect(parseInline('a *star* and _under_ done')).toEqual([
			{ kind: 'text', text: 'a ' },
			{ kind: 'em', children: txt('star') },
			{ kind: 'text', text: ' and ' },
			{ kind: 'em', children: txt('under') },
			{ kind: 'text', text: ' done' }
		]);
	});

	it('prefers ** strong over * em, and supports __strong__', () => {
		expect(parseInline('**bold** and __also bold__')).toEqual([
			{ kind: 'strong', children: txt('bold') },
			{ kind: 'text', text: ' and ' },
			{ kind: 'strong', children: txt('also bold') }
		]);
	});

	it('does not italicize snake_case or space-flanked stars', () => {
		expect(parseInline('use snake_case_names here')).toEqual([
			{ kind: 'text', text: 'use snake_case_names here' }
		]);
		expect(parseInline('2 * 3 * 4')).toEqual([{ kind: 'text', text: '2 * 3 * 4' }]);
	});

	it('tokenizes ~~strikethrough~~', () => {
		expect(parseInline('drop ~~this~~ part')).toEqual([
			{ kind: 'text', text: 'drop ' },
			{ kind: 'del', children: txt('this') },
			{ kind: 'text', text: ' part' }
		]);
	});

	it('nests other markup inside ~~del~~ instead of destroying it', () => {
		expect(parseInline('~~a [[Note]] b~~')).toEqual([
			{
				kind: 'del',
				children: [
					{ kind: 'text', text: 'a ' },
					{ kind: 'link', title: 'Note' },
					{ kind: 'text', text: ' b' }
				]
			}
		]);
		expect(parseInline('~~see [the essay](https://example.com) and `code`~~')).toEqual([
			{
				kind: 'del',
				children: [
					{ kind: 'text', text: 'see ' },
					{ kind: 'extlink', text: 'the essay', href: 'https://example.com' },
					{ kind: 'text', text: ' and ' },
					{ kind: 'code', text: 'code' }
				]
			}
		]);
	});

	it('nests markup inside strong and em too — nothing is del-specific', () => {
		expect(parseInline('**bold `code`**')).toEqual([
			{
				kind: 'strong',
				children: [
					{ kind: 'text', text: 'bold ' },
					{ kind: 'code', text: 'code' }
				]
			}
		]);
		expect(parseInline('**see [[Note]]**')).toEqual([
			{
				kind: 'strong',
				children: [
					{ kind: 'text', text: 'see ' },
					{ kind: 'link', title: 'Note' }
				]
			}
		]);
		expect(parseInline('~~a **b _c_** d~~')).toEqual([
			{
				kind: 'del',
				children: [
					{ kind: 'text', text: 'a ' },
					{
						kind: 'strong',
						children: [
							{ kind: 'text', text: 'b ' },
							{ kind: 'em', children: txt('c') }
						]
					},
					{ kind: 'text', text: ' d' }
				]
			}
		]);
	});

	it('keeps code spans literal even inside a styled span', () => {
		expect(parseInline('~~`[[not a link]]`~~')).toEqual([
			{ kind: 'del', children: [{ kind: 'code', text: '[[not a link]]' }] }
		]);
	});

	it('starts a link at the last [ before its text', () => {
		expect(parseInline('[see [foo](https://e.com)]')).toEqual([
			{ kind: 'text', text: '[see ' },
			{ kind: 'extlink', text: 'foo', href: 'https://e.com' },
			{ kind: 'text', text: ']' }
		]);
	});

	it('tokenizes [text](url) as an external link', () => {
		expect(parseInline('see [the essay](https://example.com/a?b=1) for more')).toEqual([
			{ kind: 'text', text: 'see ' },
			{ kind: 'extlink', text: 'the essay', href: 'https://example.com/a?b=1' },
			{ kind: 'text', text: ' for more' }
		]);
	});

	it('keeps [[wikilinks]] distinct from markdown links', () => {
		expect(parseInline('[[Inner note]] vs [outer](https://example.com)')).toEqual([
			{ kind: 'link', title: 'Inner note' },
			{ kind: 'text', text: ' vs ' },
			{ kind: 'extlink', text: 'outer', href: 'https://example.com' }
		]);
	});

	it('shows the alias of [[Title|alias]] and targets the title', () => {
		expect(parseInline('ask [[Flower Child Imani SL34|Imani]] first')).toEqual([
			{ kind: 'text', text: 'ask ' },
			{ kind: 'link', title: 'Flower Child Imani SL34', text: 'Imani' },
			{ kind: 'text', text: ' first' }
		]);
	});

	it('splits an aliased wikilink at the first pipe, so the alias may hold more', () => {
		expect(parseInline('[[A|b|c]]')).toEqual([{ kind: 'link', title: 'A', text: 'b|c' }]);
	});

	it('trims both halves of a piped span, leaving an unpiped one verbatim', () => {
		expect(parseInline('[[Flower Child Imani SL34 | Imani]]')).toEqual([
			{ kind: 'link', title: 'Flower Child Imani SL34', text: 'Imani' }
		]);
		expect(parseInline('[[ A ]]')).toEqual([{ kind: 'link', title: ' A ' }]);
	});

	it('requires both halves: a blank alias shows the title, a blank title links nothing', () => {
		expect(parseInline('[[A|]]')).toEqual([{ kind: 'link', title: 'A' }]);
		// a link whose whole text is space is glue, and the justifier drops it
		expect(parseInline('[[A|  ]]')).toEqual([{ kind: 'link', title: 'A' }]);
		expect(parseInline('[[|a]]')).toEqual([{ kind: 'text', text: '[[|a]]' }]);
		expect(parseInline('[[  |a]]')).toEqual([{ kind: 'text', text: '[[  |a]]' }]);
	});

	it('keeps an aliased wikilink whole inside a styled span', () => {
		expect(parseInline('~~a [[Note|n]] b~~')).toEqual([
			{
				kind: 'del',
				children: [
					{ kind: 'text', text: 'a ' },
					{ kind: 'link', title: 'Note', text: 'n' },
					{ kind: 'text', text: ' b' }
				]
			}
		]);
	});

	it('autolinks bare URLs and returns trailing punctuation to the text', () => {
		expect(parseInline('read https://example.com/x.html, ok?')).toEqual([
			{ kind: 'text', text: 'read ' },
			{ kind: 'extlink', text: 'https://example.com/x.html', href: 'https://example.com/x.html' },
			{ kind: 'text', text: ', ok?' }
		]);
	});

	it('keeps balanced parens in a bare URL but sheds a closing paren', () => {
		expect(parseInline('(see https://en.wikipedia.org/wiki/Note_(music))')).toEqual([
			{ kind: 'text', text: '(see ' },
			{
				kind: 'extlink',
				text: 'https://en.wikipedia.org/wiki/Note_(music)',
				href: 'https://en.wikipedia.org/wiki/Note_(music)'
			},
			{ kind: 'text', text: ')' }
		]);
		expect(parseInline('(https://example.com)')).toEqual([
			{ kind: 'text', text: '(' },
			{ kind: 'extlink', text: 'https://example.com', href: 'https://example.com' },
			{ kind: 'text', text: ')' }
		]);
	});

	it('tokenizes footnote references but not definitions', () => {
		expect(parseInline('a claim[^1] and another[^note]')).toEqual([
			{ kind: 'text', text: 'a claim' },
			{ kind: 'fnref', label: '1' },
			{ kind: 'text', text: ' and another' },
			{ kind: 'fnref', label: 'note' }
		]);
		expect(parseInline('see [^1]: here')).toEqual([{ kind: 'text', text: 'see [^1]: here' }]);
	});

	it('emphasizes single characters and at string edges', () => {
		expect(parseInline('*a*')).toEqual([{ kind: 'em', children: txt('a') }]);
		expect(parseInline('_x_ ends *here*')).toEqual([
			{ kind: 'em', children: txt('x') },
			{ kind: 'text', text: ' ends ' },
			{ kind: 'em', children: txt('here') }
		]);
	});

	it('sheds stacked trailing punctuation from bare URLs', () => {
		expect(parseInline('per https://example.com/a).')).toEqual([
			{ kind: 'text', text: 'per ' },
			{ kind: 'extlink', text: 'https://example.com/a', href: 'https://example.com/a' },
			{ kind: 'text', text: ').' }
		]);
		expect(parseInline('"https://example.com/q?x=1!"')).toEqual([
			{ kind: 'text', text: '"' },
			{ kind: 'extlink', text: 'https://example.com/q?x=1', href: 'https://example.com/q?x=1' },
			{ kind: 'text', text: '!"' }
		]);
	});

	it('leaves a bracketed link whose target has spaces as plain text', () => {
		expect(parseInline('[text](not a url)')).toEqual([{ kind: 'text', text: '[text](not a url)' }]);
	});

	it('only http(s) targets become links — javascript:/data:/relative stay text', () => {
		expect(parseInline('[x](javascript:alert(1))')).toEqual([
			{ kind: 'text', text: '[x](javascript:alert(1))' }
		]);
		expect(parseInline('[x](data:text/html,hi)')).toEqual([
			{ kind: 'text', text: '[x](data:text/html,hi)' }
		]);
		expect(parseInline('[x](/relative/path)')).toEqual([
			{ kind: 'text', text: '[x](/relative/path)' }
		]);
	});

	it('emphasizes across the links inside a starred span', () => {
		expect(parseInline('see *[[Foo]] and [[Bar]]* for details')).toEqual([
			{ kind: 'text', text: 'see ' },
			{
				kind: 'em',
				children: [
					{ kind: 'link', title: 'Foo' },
					{ kind: 'text', text: ' and ' },
					{ kind: 'link', title: 'Bar' }
				]
			},
			{ kind: 'text', text: ' for details' }
		]);
	});

	it('never lets a stray delimiter reach across a link to close a span', () => {
		for (const [src, title] of [
			['A**: see [[A**B]] now', 'A**B'],
			['A~~: see [[A~~B]] now', 'A~~B'],
			['A*: see [[A* search]] now', 'A* search']
		] as const) {
			expect(parseInline(src)).toEqual([
				{ kind: 'text', text: src.slice(0, src.indexOf('[[')) },
				{ kind: 'link', title },
				{ kind: 'text', text: ' now' }
			]);
		}
		expect(parseInline('*See [the paper](https://ex.com/a*b) now*')).toEqual([
			{
				kind: 'em',
				children: [
					{ kind: 'text', text: 'See ' },
					{ kind: 'extlink', text: 'the paper', href: 'https://ex.com/a*b' },
					{ kind: 'text', text: ' now' }
				]
			}
		]);
	});

	it('treats a bracket that opens nothing as a literal character', () => {
		expect(parseInline('**arr[i**')).toEqual([
			{ kind: 'strong', children: [{ kind: 'text', text: 'arr[i' }] }
		]);
		expect(parseInline('**a [[b] c**')).toEqual([
			{ kind: 'strong', children: [{ kind: 'text', text: 'a [[b] c' }] }
		]);
	});

	it('does not let a delimiter inside a code span close an enclosing span', () => {
		expect(parseInline('**a `x**y` b**')).toEqual([
			{
				kind: 'strong',
				children: [
					{ kind: 'text', text: 'a ' },
					{ kind: 'code', text: 'x**y' },
					{ kind: 'text', text: ' b' }
				]
			}
		]);
	});

	// CommonMark parses this the same way
	it('lets a code span outrank the emphasis it sits inside', () => {
		expect(parseInline('**bold `x** and `y`')).toEqual([
			{ kind: 'text', text: '**bold ' },
			{ kind: 'code', text: 'x** and ' },
			{ kind: 'text', text: 'y`' }
		]);
	});

	it('keeps the http(s)-only link rule inside a styled span', () => {
		expect(parseInline('**see [x](javascript:alert(1))**')).toEqual([
			{ kind: 'strong', children: [{ kind: 'text', text: 'see [x](javascript:alert(1))' }] }
		]);
	});

	it('leaves markup inside inline code alone', () => {
		expect(parseInline('`**not bold**` and `[[not a link]]`')).toEqual([
			{ kind: 'code', text: '**not bold**' },
			{ kind: 'text', text: ' and ' },
			{ kind: 'code', text: '[[not a link]]' }
		]);
	});

	it('PROPERTY: a well-formed link survives any surrounding delimiters', () => {
		const soupChars = [...'**__~~*_~ab1 .:/()]^'];
		const titleChars = [...'ab1 *_~**~~^:/.()['];
		const next = mulberry32(1);
		const r = (n: number) => Math.floor(next() * n);
		const pick = (from: string[], n: number) =>
			Array.from({ length: n }, () => from[r(from.length)]).join('');

		const lost: string[] = [];
		const seen = new Set<string>();
		for (let i = 0; i < 20000; i++) {
			// a second `[[` ends a target, so a title with one isn't well-formed
			const title = pick(titleChars, 1 + r(6)).replaceAll('[[', '[q');
			const href = 'https://e.com/' + pick(soupChars, 1 + r(4)).replace(/[\s()]/g, 'q');
			// a `[^…]` text would be a footnote ref, not a link
			const text = title.replace(/[[\]^]/g, 'q');
			const src = `${pick(soupChars, r(6))}[[${title}]]${pick(soupChars, r(6))}[${text}](${href})${pick(soupChars, r(6))}`;
			seen.add(src);
			const found = new Set(collectLinks(parseInline(src)));
			if (!found.has(`w:${title}`) || !found.has(`x:${href}`)) lost.push(src);
			if (lost.length > 3) break;
		}
		expect(lost).toEqual([]);
		expect(seen.size).toBeGreaterThan(19000);
		expect([...seen].some((s) => s.includes('_'))).toBe(true);
	});

	// A superlinear scan only fails by vitest's timeout. A `*` in the chunk
	// would end the scan early, and the test would prove nothing.
	it('PROPERTY: an unclosed span scans a long line once, in linear time', () => {
		const chunk = '[a](b) [[c]] [d] `e` ';
		expect(chunk).not.toContain('*');
		const line = '**' + chunk.repeat(2000);
		const toks = parseInline(line);
		expect(toks[0]).toEqual({ kind: 'text', text: '**[a](b) ' });
		expect(collectLinks(toks).filter((l) => l === 'w:c')).toHaveLength(2000);
	});
});

/** A seeded PRNG whose low bits are sound, unlike an LCG on float64 numbers. */
function mulberry32(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function collectLinks(toks: Inline[], acc: string[] = []): string[] {
	for (const t of toks) {
		if (t.kind === 'link') acc.push(`w:${t.title}`);
		else if (t.kind === 'extlink') acc.push(`x:${t.href}`);
		else if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del')
			collectLinks(t.children, acc);
	}
	return acc;
}

describe('parseBlocks', () => {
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
		'Tail paragraph with [[A link]].'
	].join('\n');

	it('splits paragraphs and lists with source line spans', () => {
		const blocks = parseBlocks(md);
		expect(blocks.map((b) => b.kind)).toEqual(['p', 'list', 'p']);
		expect(blocks[0]).toMatchObject({ line: 0, lend: 1 });
		expect(blocks[2]).toMatchObject({ line: 9, lend: 9 });
	});

	it('nests list items by 2-space indent', () => {
		const blocks = parseBlocks(md);
		const list = blocks[1];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items).toHaveLength(2);
		expect(list.items[0]!.children).toHaveLength(2);
		expect(list.items[0]!.children[0]!.children).toHaveLength(1);
		expect(list.items[1]!.children).toHaveLength(0);
	});

	it('nests an indent that skips a level under the deepest open item, in source order', () => {
		const stops = (src: string) =>
			cursorTargets(parseBlocks(src), () => false).map((t) => [t.line, t.depth]);
		expect(stops('- a\n- b\n    - c\n  - d')).toEqual([
			[0, 0],
			[1, 0],
			[2, 1],
			[3, 1]
		]);
		expect(stops('- b\n    - c\n      - e\n    - f\n  - g')).toEqual([
			[0, 0],
			[1, 1],
			[2, 2],
			[3, 1],
			[4, 1]
		]);
		expect(stops('    - deep\n- top')).toEqual([
			[0, 0],
			[1, 0]
		]);
	});

	it('only folds parents, each identified by its own source line', () => {
		const a = parseBlocks(md);
		const b = parseBlocks(md);
		expect(allFoldLines(a)).toEqual(allFoldLines(b));
		expect(allFoldLines(a)).toEqual([3, 4]);
	});

	it('keeps the newlines of a multi-line paragraph as line breaks', () => {
		const blocks = parseBlocks(md);
		const p = blocks[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(p.inline).toEqual([{ kind: 'text', text: 'First paragraph\ncontinues here.' }]);
	});

	it('reads a newline as a space inside a code span, a link and a wikilink', () => {
		const p = parseBlocks('`a\nb` [c\nd](https://e.x) [[F\nG|h\ni]] [[J\nK]]')[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(p.inline).toEqual([
			{ kind: 'code', text: 'a b' },
			{ kind: 'text', text: ' ' },
			{ kind: 'extlink', text: 'c d', href: 'https://e.x' },
			{ kind: 'text', text: ' ' },
			{ kind: 'link', title: 'F G', text: 'h i' },
			{ kind: 'text', text: ' ' },
			{ kind: 'link', title: 'J K' }
		]);
		expect(wikilinkTitles('see [[A\nB]] here')).toEqual(['A B']);
	});

	it('draws each newline as a space with line breaks off, the same array each time', () => {
		const p = parseBlocks('one\n**two\nthree** `c`\n[[N]]')[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		const soft = softBreaks(p.inline);
		expect(soft).toEqual([
			{ kind: 'text', text: 'one ' },
			{ kind: 'strong', children: [{ kind: 'text', text: 'two three' }] },
			{ kind: 'text', text: ' ' },
			{ kind: 'code', text: 'c' },
			{ kind: 'text', text: ' ' },
			{ kind: 'link', title: 'N' }
		]);
		expect(softBreaks(p.inline)).toBe(soft);
		expect(p.inline[0]).toEqual({ kind: 'text', text: 'one\n' });
	});

	it('keeps a hard break, and hands back a paragraph it has nothing to change', () => {
		const p = parseBlocks('red  \nblue\ngreen')[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(softBreaks(p.inline)).toEqual([{ kind: 'text', text: 'red  \nblue green' }]);
		const one = parseBlocks('one **line**')[0];
		if (one?.kind !== 'p') throw new Error('expected paragraph');
		expect(softBreaks(one.inline)).toBe(one.inline);
	});

	it('parses ATX headings with their level', () => {
		const blocks = parseBlocks('# Top\n\nBody.\n\n### Deep **bold**');
		expect(blocks[0]).toMatchObject({ kind: 'h', level: 1, line: 0, lend: 0 });
		expect(blocks[2]).toMatchObject({
			kind: 'h',
			level: 3,
			line: 4,
			inline: [
				{ kind: 'text', text: 'Deep ' },
				{ kind: 'strong', children: [{ kind: 'text', text: 'bold' }] }
			]
		});
		expect(parseBlocks('#tag stays prose')[0]?.kind).toBe('p');
	});

	it('a heading directly after a paragraph line breaks the paragraph', () => {
		const blocks = parseBlocks('prose line\n## then heading');
		expect(blocks.map((b) => b.kind)).toEqual(['p', 'h']);
		expect(blocks[0]).toMatchObject({ line: 0, lend: 0 });
	});

	it('absorbs consecutive > lines into one blockquote', () => {
		const blocks = parseBlocks('> a quote\n> continues\n\nafter');
		expect(blocks[0]).toMatchObject({
			kind: 'quote',
			line: 0,
			lend: 1,
			inline: [{ kind: 'text', text: 'a quote\ncontinues' }]
		});
		expect(blocks[1]?.kind).toBe('p');
	});

	it('parses fenced code blocks verbatim, with language and line span', () => {
		const blocks = parseBlocks('```js\nconst x = 1; // **not bold**\nreturn x;\n```\ntail');
		expect(blocks[0]).toEqual({
			kind: 'codeblock',
			line: 0,
			lend: 3,
			lang: 'js',
			text: 'const x = 1; // **not bold**\nreturn x;'
		});
		expect(blocks[1]).toMatchObject({ kind: 'p', line: 4 });
	});

	it('runs an unclosed fence to end of input', () => {
		const blocks = parseBlocks('```\nno close');
		expect(blocks).toEqual([{ kind: 'codeblock', line: 0, lend: 1, lang: '', text: 'no close' }]);
	});

	it('parses thematic breaks and does not confuse them with lists', () => {
		const blocks = parseBlocks('above\n\n---\n\n- item');
		expect(blocks.map((b) => b.kind)).toEqual(['p', 'hr', 'list']);
		expect(blocks[1]).toMatchObject({ line: 2, lend: 2 });
		expect(parseBlocks('***')[0]?.kind).toBe('hr');
	});

	it('parses footnote definitions as their own blocks', () => {
		const blocks = parseBlocks('claim[^1]\n\n[^1]: the source, with [[A link]]');
		expect(blocks[1]).toMatchObject({ kind: 'fndef', label: '1', line: 2, lend: 2 });
		if (blocks[1]?.kind !== 'fndef') throw new Error('expected fndef');
		expect(blocks[1].inline).toEqual([
			{ kind: 'text', text: 'the source, with ' },
			{ kind: 'link', title: 'A link' }
		]);
	});

	it('accepts * and + bullets and ordered markers in one tree', () => {
		const blocks = parseBlocks('* star\n  + plus child\n1. one\n2) two');
		const list = blocks[0];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items).toHaveLength(3);
		expect(list.items[0]!.ord).toBeNull();
		expect(list.items[0]!.children[0]!.ord).toBeNull();
		expect(list.items[1]).toMatchObject({ ord: 1, line: 2 });
		expect(list.items[2]).toMatchObject({ ord: 2, line: 3 });
	});

	it('caps ATX headings at six hashes', () => {
		expect(parseBlocks('###### six')[0]).toMatchObject({ kind: 'h', level: 6 });
		expect(parseBlocks('####### seven stays prose')[0]?.kind).toBe('p');
	});

	it('skips blank > lines inside a quote run', () => {
		const blocks = parseBlocks('> a\n>\n> b');
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({
			kind: 'quote',
			line: 0,
			lend: 2,
			inline: [{ kind: 'text', text: 'a\nb' }]
		});
	});

	it('a fence, hr, quote, or footnote-def line breaks a paragraph', () => {
		expect(parseBlocks('text\n```\nx\n```').map((b) => b.kind)).toEqual(['p', 'codeblock']);
		expect(parseBlocks('text\n---').map((b) => b.kind)).toEqual(['p', 'hr']);
		expect(parseBlocks('text\n> q').map((b) => b.kind)).toEqual(['p', 'quote']);
		expect(parseBlocks('text\n[^1]: d').map((b) => b.kind)).toEqual(['p', 'fndef']);
	});

	it('only a 1. marker interrupts a paragraph — a wrapped "1984. …" stays prose', () => {
		expect(parseBlocks('the wall fell in\n1984. nobody expected it.')).toEqual([
			{
				kind: 'p',
				line: 0,
				lend: 1,
				inline: [{ kind: 'text', text: 'the wall fell in\n1984. nobody expected it.' }]
			}
		]);
		expect(parseBlocks('shopping:\n1. milk').map((b) => b.kind)).toEqual(['p', 'list']);
		expect(parseBlocks('shopping:\n- milk').map((b) => b.kind)).toEqual(['p', 'list']);
		// after a blank line any number starts a list, as in CommonMark
		expect(parseBlocks('prose\n\n1984. a year')[1]).toMatchObject({ kind: 'list' });
	});

	it('a 4-backtick fence embeds ``` verbatim and only closes on 4+', () => {
		const blocks = parseBlocks('````\n```\ninner\n```\n````\ntail');
		expect(blocks[0]).toEqual({
			kind: 'codeblock',
			line: 0,
			lend: 4,
			lang: '',
			text: '```\ninner\n```'
		});
		expect(blocks[1]).toMatchObject({ kind: 'p', line: 5 });
	});

	it('allows an empty footnote definition', () => {
		expect(parseBlocks('[^todo]:')[0]).toMatchObject({ kind: 'fndef', label: 'todo', inline: [] });
	});

	it('keeps arbitrary ordered-marker numbers for rendering', () => {
		const list = parseBlocks('7. seven\n8. eight')[0];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items.map((it) => it.ord)).toEqual([7, 8]);
	});

	it('keeps each ordered marker as typed, delimiter and zero padding included', () => {
		const list = parseBlocks('1) paren\n02. padded\n- bullet\n  010) nested')[0];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items.map((it) => it.mark)).toEqual(['1)', '02.', null]);
		expect(list.items.map((it) => it.ord)).toEqual([1, 2, null]);
		expect(list.items[2]!.children[0]).toMatchObject({ mark: '010)', ord: 10 });
	});

	it('accepts hr spellings: up to three leading spaces, _ and * runs', () => {
		expect(parseBlocks('   ---')[0]?.kind).toBe('hr');
		expect(parseBlocks('___')[0]?.kind).toBe('hr');
		expect(parseBlocks('----------')[0]?.kind).toBe('hr');
	});

	it('parses inline markup inside list items, headings and quotes', () => {
		const blocks = parseBlocks('- see [x](https://e.com) note[^2]\n\n> *quoted*');
		const list = blocks[0];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items[0]!.inline).toEqual([
			{ kind: 'text', text: 'see ' },
			{ kind: 'extlink', text: 'x', href: 'https://e.com' },
			{ kind: 'text', text: ' note' },
			{ kind: 'fnref', label: '2' }
		]);
		expect(blocks[1]).toMatchObject({
			kind: 'quote',
			inline: [{ kind: 'em', children: [{ kind: 'text', text: 'quoted' }] }]
		});
	});

	it('a fold line follows its own item, whatever blocks precede the list', () => {
		expect(allFoldLines(parseBlocks('- a\n  - b'))).toEqual([0]);
		expect(allFoldLines(parseBlocks('# h\n\n> q\n\n- a\n  - b\n\n---\n\n[^1]: d'))).toEqual([4]);
	});

	it('folds every bullet flavor by its parent line', () => {
		const src = '1. parent\n  - child\n- other\n  * kid';
		expect(allFoldLines(parseBlocks(src))).toEqual([0, 2]);
	});
});

describe('parseBlocks: image references', () => {
	const name = '3f7ac09b41d2e8a600112dd15e93b7ce-642x402.png';

	it('parses a whole top-level line, carrying the name apart', () => {
		expect(parseBlocks(`![teglon sweep](${name})`)[0]).toEqual({
			kind: 'image',
			line: 0,
			lend: 0,
			name,
			alt: 'teglon sweep',
			hash: '3f7ac09b41d2e8a600112dd15e93b7ce',
			w: 642,
			h: 402
		});
	});

	it('takes an empty alt and trailing spaces or tabs', () => {
		expect(parseBlocks(`![](${name})  \t`)[0]).toMatchObject({ kind: 'image', alt: '' });
	});

	it('accepts the jpeg spelling minting never writes', () => {
		const jpeg = `${'a'.repeat(32)}-4x2.jpeg`;
		expect(parseBlocks(`![](${jpeg})`)[0]).toMatchObject({ kind: 'image', name: jpeg, w: 4, h: 2 });
	});

	it('breaks a paragraph the way every other block does', () => {
		const blocks = parseBlocks(`before\n![a](${name})\nafter`);
		expect(blocks.map((b) => b.kind)).toEqual(['p', 'image', 'p']);
		expect(blocks[1]).toMatchObject({ line: 1, lend: 1 });
		expect(blocks[2]).toMatchObject({ kind: 'p', line: 2, lend: 2 });
	});

	it('stays literal anywhere but its own top-level line', () => {
		for (const src of [
			`text ![a](${name})`,
			`![a](${name}) trailing`,
			` ![a](${name})`,
			`\t![a](${name})`,
			`![a]t](${name})`,
			`!![a](${name})`
		]) {
			expect(parseBlocks(src).map((b) => b.kind)).toEqual(['p']);
		}
		expect(parseBlocks(`- ![a](${name})`).map((b) => b.kind)).toEqual(['list']);
		expect(parseBlocks(`> ![a](${name})`).map((b) => b.kind)).toEqual(['quote']);
	});

	it('rejects names outside the grammar, leaving prose', () => {
		const hash = 'a'.repeat(32);
		for (const bad of [
			`${hash}-04x2.png`,
			`${hash}-0x2.png`,
			`${hash}-642x.png`,
			`${hash}-123456x2.png`,
			`${hash}-642x402.heic`,
			`${hash}-642x402`,
			`${'A'.repeat(32)}-642x402.png`,
			`${'a'.repeat(31)}-642x402.png`,
			`https://example.com/${name}`
		]) {
			expect(parseBlocks(`![a](${bad})`).map((b) => b.kind)).toEqual(['p']);
		}
	});

	it('leaves every other bang line absorbing into its paragraph', () => {
		expect(parseBlocks('!important, and\nthe next line').map((b) => b.kind)).toEqual(['p']);
		expect(parseBlocks(`prose\n![alt](https://example.com/x.png)`).map((b) => b.kind)).toEqual([
			'p'
		]);
	});
});

describe('cursorTargets', () => {
	const md = ['Intro.', '', '- parent', '  - hidden child', '- sibling'].join('\n');
	const blocks = parseBlocks(md);

	it('skips children of closed parents', () => {
		const closed = cursorTargets(blocks, () => true);
		expect(closed.map((t) => t.line)).toEqual([0, 2, 4]);
	});

	it('walks into open parents', () => {
		const open = cursorTargets(blocks, () => false);
		expect(open.map((t) => t.line)).toEqual([0, 2, 3, 4]);
	});

	it('marks foldable targets with their fold line — their own', () => {
		const targets = cursorTargets(blocks, () => true);
		const parent = targets[1]!;
		expect(parent.foldLine).toBe(parent.line);
		expect(targets[0]!.foldLine).toBeNull();
		expect(targets[2]!.foldLine).toBeNull();
	});

	it('every non-list block is one stop, so the document stays line-addressable', () => {
		const src = [
			'# Head',
			'',
			'> quoted',
			'> more',
			'',
			'```',
			'code',
			'```',
			'',
			'---',
			'',
			'[^1]: def'
		].join('\n');
		const targets = cursorTargets(parseBlocks(src), () => true);
		expect(targets.map((t) => [t.line, t.lend])).toEqual([
			[0, 0],
			[2, 3],
			[5, 7],
			[9, 9],
			[11, 11]
		]);
		expect(targets.every((t) => t.foldLine === null)).toBe(true);
	});

	it('gives code blocks and rules empty inline, so Enter has nothing to follow', () => {
		const targets = cursorTargets(parseBlocks('```\n[[Hidden]]\n```\n\n---'), () => true);
		expect(targets.map((t) => t.inline)).toEqual([[], []]);
	});

	it('makes an image one stop with nothing to follow', () => {
		const src = `top\n\n![sweep](${'a'.repeat(32)}-8x4.png)\n\nend`;
		const targets = cursorTargets(parseBlocks(src), () => true);
		expect(targets.map((t) => [t.line, t.lend])).toEqual([
			[0, 0],
			[2, 2],
			[4, 4]
		]);
		expect(targets[1]!.inline).toEqual([]);
		expect(targets[1]!.foldLine).toBeNull();
	});
});

describe('subtreeFoldLines', () => {
	const md = [
		'Intro.',
		'',
		'- deep',
		'  - mid',
		'    - inner',
		'      - leaf',
		'  - flat',
		'- other',
		'  - kid'
	].join('\n');
	const blocks = parseBlocks(md);

	it('collects the fold line of the item and all descendants', () => {
		expect(subtreeFoldLines(blocks, 2)).toEqual([2, 3, 4]);
		expect(subtreeFoldLines(blocks, 3)).toEqual([3, 4]);
		expect(subtreeFoldLines(blocks, 7)).toEqual([7]);
	});

	it('returns empty for leaves and non-list lines', () => {
		expect(subtreeFoldLines(blocks, 5)).toEqual([]);
		expect(subtreeFoldLines(blocks, 6)).toEqual([]);
		expect(subtreeFoldLines(blocks, 0)).toEqual([]);
	});
});

describe('foldCounts', () => {
	const list = (md: string) => {
		const b = parseBlocks(md)[0];
		if (b?.kind !== 'list') throw new Error('expected a list');
		return b.items;
	};

	it('counts every task in the subtree, not just the direct children', () => {
		const items = list('- chores\n  - [x] milk\n  - [ ] eggs\n    - [x] free range\n  - [ ] rent');
		expect(foldCounts(items[0]!.children)).toEqual({ descendants: 4, done: 2, tasks: 4 });
	});

	it('finds a checklist nested under a plain bullet', () => {
		const items = list('- trip\n  - packing\n    - [x] socks\n    - [ ] shirt');
		expect(foldCounts(items[0]!.children)).toEqual({ descendants: 3, done: 1, tasks: 2 });
	});

	it('reports no tasks for a plain list, so the chip stays a plain count', () => {
		const items = list('- parent\n  - one\n  - two');
		expect(foldCounts(items[0]!.children)).toEqual({ descendants: 2, done: 0, tasks: 0 });
	});

	it('only counts the task items of a mixed fold', () => {
		const items = list('- ship\n  - [ ] tests\n  - blocked on review\n  - [x] code');
		expect(foldCounts(items[0]!.children)).toEqual({ descendants: 3, done: 1, tasks: 2 });
	});

	it('counts an ordered task item', () => {
		const items = list('- steps\n  1. [x] first\n  2. [ ] second');
		expect(foldCounts(items[0]!.children)).toEqual({ descendants: 2, done: 1, tasks: 2 });
	});
});

describe('firstLink', () => {
	it('finds the first wikilink for Enter-to-follow', () => {
		const blocks = parseBlocks('See [[One]] and [[Two]].');
		const p = blocks[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(p.inline)).toMatchObject({ kind: 'link', title: 'One' });
	});

	it('descends into styled spans, in document order', () => {
		const p = parseBlocks('~~struck [[Inner]]~~')[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(p.inline)).toMatchObject({ kind: 'link', title: 'Inner' });

		const q = parseBlocks('**a [[Nested]]** then [[Outer]]')[0];
		if (q?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(q.inline)).toMatchObject({ kind: 'link', title: 'Nested' });

		const r = parseBlocks('~~struck~~ then [[Outer]]')[0];
		if (r?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(r.inline)).toMatchObject({ kind: 'link', title: 'Outer' });
	});

	it('finds an external link, and honors document order across kinds', () => {
		const p = parseBlocks('only [ext](https://e.com) here')[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(p.inline)).toMatchObject({ kind: 'extlink', href: 'https://e.com' });

		const q = parseBlocks('[ext](https://e.com) before [[Wiki]]')[0];
		if (q?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(q.inline)).toMatchObject({ kind: 'extlink', href: 'https://e.com' });

		const r = parseBlocks('[[Wiki]] before [ext](https://e.com)')[0];
		if (r?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(r.inline)).toMatchObject({ kind: 'link', title: 'Wiki' });
	});

	it('returns undefined when the block has no link', () => {
		const blocks = parseBlocks('No links here.');
		const p = blocks[0];
		if (p?.kind !== 'p') throw new Error('expected paragraph');
		expect(firstLink(p.inline)).toBeUndefined();
	});
});

describe('parseBlocks: tables', () => {
	function tableOf(md: string) {
		const blocks = parseBlocks(md);
		const t = blocks.find((b) => b.kind === 'table');
		if (t?.kind !== 'table')
			throw new Error(`no table in ${JSON.stringify(blocks.map((b) => b.kind))}`);
		return t;
	}

	const bench = [
		'| corpus | notes | delta |',
		'|---|---|---:|',
		'| tiny | 24 | -0.2 |',
		'| archive | 9422 | +11.4 |'
	].join('\n');

	it('parses the head, the rows and the source span', () => {
		const t = tableOf(bench);
		expect(t).toMatchObject({ line: 0, lend: 3 });
		expect(t.head).toHaveLength(3);
		expect(t.rows.map((r) => r.length)).toEqual([3, 3]);
		expect(t.head[0]).toEqual([{ kind: 'text', text: 'corpus' }]);
		expect(t.rows[1]![0]).toEqual([{ kind: 'text', text: 'archive' }]);
	});

	it('reads alignment off the delimiter row', () => {
		// `notes` aligns right because its cells are figures, `delta` because of `---:`
		expect(tableOf(bench).align).toEqual([null, 'right', 'right']);
		expect(tableOf('| a | b | c |\n|:---|:---:|---:|\n| 1 | 2 | 3 |').align).toEqual([
			'left',
			'center',
			'right'
		]);
	});

	it('only marks a column numeric when every non-empty cell in it is', () => {
		const t = tableOf(
			[
				'| name | count | pct | note |',
				'|---|---|---|---|',
				'| a | 1,024 | 12% | ok |',
				'| b |  | -3.5 | 4 sometimes |'
			].join('\n')
		);
		expect(t.num).toEqual([false, true, true, false]);
	});

	it('resolves the delimiter row against the guess, and keeps both facts', () => {
		const t = tableOf('| a | b | c |\n|:---|---:|---|\n| 1 | 2 | 3 |');
		expect(t.align).toEqual(['left', 'right', 'right']);
		expect(t.num).toEqual([true, true, true]);
	});

	it("doesn't take any column as numeric when the body is empty", () => {
		const t = tableOf('| a | b |\n|---|---|');
		expect(t.rows).toEqual([]);
		expect(t.num).toEqual([false, false]);
	});

	it('cuts a long row and pads a short one to the head width', () => {
		const t = tableOf('| a | b |\n|---|---|\n| 1 | 2 | 3 |\n| 4 |');
		expect(t.rows.map((r) => r.length)).toEqual([2, 2]);
		expect(t.rows[0]![1]).toEqual([{ kind: 'text', text: '2' }]);
		expect(t.rows[1]![1]).toEqual([]);
	});

	it('parses inlines inside cells', () => {
		const t = tableOf('| mode | note |\n|---|---|\n| `x` | see [[Pane geometry]] |');
		expect(t.rows[0]![0]).toEqual([{ kind: 'code', text: 'x' }]);
		expect(t.rows[0]![1]).toEqual([
			{ kind: 'text', text: 'see ' },
			{ kind: 'link', title: 'Pane geometry' }
		]);
	});

	it('flattens every cell into `inline`, so Enter follows a link out of a table', () => {
		const t = tableOf('| a | b |\n|---|---|\n| x | [[Target]] |');
		expect(firstLink(t.inline)).toEqual({ kind: 'link', title: 'Target' });
	});

	it('takes the outer pipes as optional', () => {
		const t = tableOf('a | b\n---|---\n1 | 2');
		expect(t.head).toHaveLength(2);
		expect(t.rows[0]![1]).toEqual([{ kind: 'text', text: '2' }]);
	});

	it('interrupts a paragraph when the head carries its leading pipe', () => {
		const blocks = parseBlocks('Some text\n| a | b |\n|---|---|\n| 1 | 2 |');
		expect(blocks.map((b) => b.kind)).toEqual(['p', 'table']);
		expect(blocks[0]).toMatchObject({ line: 0, lend: 0 });
		expect(blocks[1]).toMatchObject({ line: 1, lend: 3 });
	});

	it('ends the table at a blank line and resumes prose', () => {
		const blocks = parseBlocks('| a |\n|---|\n| 1 |\n\nAfter.');
		expect(blocks.map((b) => b.kind)).toEqual(['table', 'p']);
		expect(blocks[0]).toMatchObject({ line: 0, lend: 2 });
		expect(blocks[1]).toMatchObject({ line: 4, lend: 4 });
	});

	it('requires a delimiter row: pipes alone stay prose', () => {
		expect(parseBlocks('| a | b |\n| 1 | 2 |').map((b) => b.kind)).toEqual(['p']);
		expect(parseBlocks('a | b\nnot a delimiter').map((b) => b.kind)).toEqual(['p']);
	});

	it('requires the delimiter to match the head width', () => {
		expect(parseBlocks('| a | b | c |\n|---|---|').map((b) => b.kind)).toEqual(['p']);
	});

	it('leaves a list item that happens to hold a pipe alone', () => {
		expect(parseBlocks('- a | b\n|---|---|').map((b) => b.kind)).toEqual(['list', 'p']);
	});

	it('gives the whole table one cursor stop', () => {
		const targets = cursorTargets(parseBlocks(bench), () => false);
		expect(targets).toHaveLength(1);
		expect(targets[0]).toMatchObject({ line: 0, lend: 3, foldLine: null, depth: 0 });
	});
});

describe('the parse memo', () => {
	it('survives a link walk over other notes', () => {
		const focused = parseBlocks('# focused\n\nsee [[Other]]');
		for (let i = 0; i < 20; i++) wikilinkTitles(`# other ${i}\n\nsee [[Focused]] and [[Third]]`);

		expect(parseBlocks('# focused\n\nsee [[Other]]')).toBe(focused);
	});

	it('keeps a note parsed while another note parses', () => {
		const left = parseBlocks('left pane');
		parseBlocks('right pane');

		expect(parseBlocks('left pane')).toBe(left);
	});
});

describe('ordLabel', () => {
	it('cycles 1, a, i by depth and keeps the delimiter as typed', () => {
		expect([0, 1, 2, 3, 4].map((d) => ordLabel('3.', d))).toEqual(['3.', 'c.', 'iii.', '3.', 'c.']);
		expect(ordLabel('2)', 1)).toBe('b)');
		expect(ordLabel('2)', 2)).toBe('ii)');
	});

	it('shows a padded marker as typed at the top and as its letter below', () => {
		expect(ordLabel('02.', 0)).toBe('02.');
		expect(ordLabel('02.', 1)).toBe('b.');
	});

	it('counts past z as columns do, and spells roman numerals subtractively', () => {
		expect([26, 27, 52, 703].map((n) => ordLabel(`${n}.`, 1))).toEqual([
			'z.',
			'aa.',
			'az.',
			'aaa.'
		]);
		expect([4, 9, 14, 40, 1994].map((n) => ordLabel(`${n}.`, 2))).toEqual([
			'iv.',
			'ix.',
			'xiv.',
			'xl.',
			'mcmxciv.'
		]);
	});

	it('shows what has no letter or numeral as typed', () => {
		expect(ordLabel('0.', 1)).toBe('0.');
		expect(ordLabel('4000.', 2)).toBe('4000.');
	});
});
