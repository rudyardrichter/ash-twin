import { describe, expect, it } from 'vitest';

import {
	blockSource,
	isDone,
	leadOf,
	lineStart,
	lineStarts,
	promoteLine,
	tapPos,
	toggleCheckbox,
	toggleTodoOrStrike
} from './edit';
import { parseBlocks, parseInline } from './md';

describe('toggleTodoOrStrike — todo items', () => {
	const md = ['Intro.', '', '- [ ] buy milk', '  - [x] Done child', '- plain item'].join('\n');

	it('checks an unchecked todo', () => {
		expect(toggleTodoOrStrike(md, 2, 2).split('\n')[2]).toBe('- [x] buy milk');
	});

	it('unchecks a checked todo (uppercase X too), preserving indent', () => {
		expect(toggleTodoOrStrike(md, 3, 3).split('\n')[3]).toBe('  - [ ] Done child');
		const upper = '- [X] shout';
		expect(toggleTodoOrStrike(upper, 0, 0)).toBe('- [ ] shout');
	});

	it('round-trips: toggling twice restores the original body', () => {
		const once = toggleTodoOrStrike(md, 2, 2);
		expect(toggleTodoOrStrike(once, 2, 2)).toBe(md);
	});

	it('toggles a bare `- [ ]` (no text after the marker) and round-trips', () => {
		expect(toggleTodoOrStrike('- [ ]', 0, 0)).toBe('- [x]');
		expect(toggleTodoOrStrike('- [x]', 0, 0)).toBe('- [ ]');
	});
});

describe('toggleTodoOrStrike and isDone — every list marker md.ts parses', () => {
	const markers = ['- ', '* ', '+ ', '1. ', '1) ', '02. ', '  3. '];

	it('ticks a todo after the marker, and unticks it', () => {
		for (const m of markers) {
			expect(toggleTodoOrStrike(`${m}[ ] task`, 0, 0)).toBe(`${m}[x] task`);
			expect(isDone(`${m}[x] task`, 0, 0)).toBe(true);
			expect(toggleTodoOrStrike(`${m}[x] task`, 0, 0)).toBe(`${m}[ ] task`);
			expect(isDone(`${m}[ ] task`, 0, 0)).toBe(false);
		}
	});

	it('strikes the text after the marker, not the marker, and unstrikes it', () => {
		for (const m of markers) {
			expect(toggleTodoOrStrike(`${m}one`, 0, 0)).toBe(`${m}~~one~~`);
			expect(isDone(`${m}~~one~~`, 0, 0)).toBe(true);
			expect(toggleTodoOrStrike(`${m}~~one~~`, 0, 0)).toBe(`${m}one`);
			expect(isDone(`${m}one`, 0, 0)).toBe(false);
		}
	});

	it('no-ops on an item with no text', () => {
		for (const m of markers) expect(toggleTodoOrStrike(m, 0, 0)).toBe(m);
	});

	// md.ts reads the list line first, so the reader shows an item, not a table
	it('strikes an item that sits over a table delimiter row', () => {
		for (const m of markers) {
			const body = `${m}a | b\n|---|---|`;
			expect(toggleTodoOrStrike(body, 0, 0)).toBe(`${m}~~a | b~~\n|---|---|`);
		}
	});
});

describe('toggleCheckbox — checkbox tap, any marker, never strikes', () => {
	it('toggles across every list marker md.ts renders as a todo', () => {
		const cases: [string, string][] = [
			['- [ ] a', '- [x] a'],
			['* [ ] a', '* [x] a'],
			['+ [ ] a', '+ [x] a'],
			['1. [ ] a', '1. [x] a'],
			['2) [ ] a', '2) [x] a'],
			['  - [x] a', '  - [ ] a']
		];
		for (const [input, want] of cases) {
			expect(toggleCheckbox(input, 0)).toBe(want);
			expect(toggleCheckbox(want, 0)).toBe(input);
		}
	});

	it('toggles a bare marker (no text) and treats uppercase X as checked', () => {
		expect(toggleCheckbox('* [ ]', 0)).toBe('* [x]');
		expect(toggleCheckbox('1. [X] done', 0)).toBe('1. [ ] done');
	});

	it('never strikes: a non-checkbox list item or plain line is a no-op', () => {
		expect(toggleCheckbox('- plain item', 0)).toBe('- plain item');
		expect(toggleCheckbox('* just a bullet', 0)).toBe('* just a bullet');
		expect(toggleCheckbox('a paragraph', 0)).toBe('a paragraph');
		expect(toggleCheckbox('- [ ] a', 5)).toBe('- [ ] a');
	});

	it('only touches the tapped line in a multi-line body', () => {
		const body = ['# note', '', '* [ ] one', '* [ ] two'].join('\n');
		expect(toggleCheckbox(body, 3)).toBe(['# note', '', '* [ ] one', '* [x] two'].join('\n'));
	});
});

describe('toggleTodoOrStrike — strikethrough', () => {
	const md = ['Intro.', '', '- plain item', '', 'Para line one', 'para line two.'].join('\n');

	it('wraps a plain list item text in ~~…~~ after the marker', () => {
		expect(toggleTodoOrStrike(md, 2, 2).split('\n')[2]).toBe('- ~~plain item~~');
	});

	it('unwraps an already-struck list item', () => {
		const struck = md.replace('- plain item', '- ~~plain item~~');
		expect(toggleTodoOrStrike(struck, 2, 2)).toBe(md);
	});

	it('wraps a single-line paragraph', () => {
		expect(toggleTodoOrStrike(md, 0, 0).split('\n')[0]).toBe('~~Intro.~~');
	});

	it('wraps a multi-line paragraph across its span, and unwraps it', () => {
		const once = toggleTodoOrStrike(md, 4, 5);
		expect(once.split('\n')[4]).toBe('~~Para line one');
		expect(once.split('\n')[5]).toBe('para line two.~~');
		expect(toggleTodoOrStrike(once, 4, 5)).toBe(md);
	});

	it('round-trips on every shape: strike then unstrike is identity', () => {
		for (const [line, lend] of [
			[0, 0],
			[2, 2],
			[4, 5]
		] as const) {
			expect(toggleTodoOrStrike(toggleTodoOrStrike(md, line, lend), line, lend)).toBe(md);
		}
	});

	it('no-ops on blank lines and out-of-range lines', () => {
		expect(toggleTodoOrStrike(md, 1, 1)).toBe(md);
		expect(toggleTodoOrStrike(md, 99, 99)).toBe(md);
		expect(toggleTodoOrStrike('- ', 0, 0)).toBe('- ');
	});

	// A struck reference stops matching the grammar, and the image renders as
	// its literal source.
	it('no-ops on an image line', () => {
		const img = `![sweep](${'a'.repeat(32)}-642x402.png)`;
		expect(toggleTodoOrStrike(img, 0, 0)).toBe(img);
		const body = `intro\n\n${img}\n\ntail`;
		expect(toggleTodoOrStrike(body, 2, 2)).toBe(body);
		const prose = `see ${img} here`;
		expect(toggleTodoOrStrike(prose, 0, 0)).toBe(`~~${prose}~~`);
	});

	// Wrapping the header row changes the cell count that the delimiter row
	// must match, and the table renders as a paragraph of pipes.
	it('leaves a table alone', () => {
		const body = ['| Key | Action |', '|---|---|', '| `q` | close |'].join('\n');
		expect(toggleTodoOrStrike(body, 0, 2)).toBe(body);
	});
});

// `~~` before the `>` turns the quote into a paragraph showing its own marker.
describe('toggleTodoOrStrike and isDone — a quote', () => {
	it('strikes a one-line quote after its prefix, and unstrikes it', () => {
		const body = 'intro\n\n> a\n\ntail';
		const once = toggleTodoOrStrike(body, 2, 2);
		expect(once).toBe('intro\n\n> ~~a~~\n\ntail');
		expect(isDone(once, 2, 2)).toBe(true);
		expect(parseBlocks(once)[1]).toMatchObject({
			kind: 'quote',
			inline: [{ kind: 'del', children: [{ kind: 'text', text: 'a' }] }]
		});
		expect(toggleTodoOrStrike(once, 2, 2)).toBe(body);
		expect(isDone(body, 2, 2)).toBe(false);
	});

	it('keeps an indent and a prefix with no space', () => {
		expect(toggleTodoOrStrike('  >a', 0, 0)).toBe('  >~~a~~');
		expect(toggleTodoOrStrike('  >~~a~~', 0, 0)).toBe('  >a');
		expect(toggleTodoOrStrike('>   a', 0, 0)).toBe('>   ~~a~~');
	});

	it('wraps a multi-line quote after the first prefix and at the last line end', () => {
		const body = '> one\n> two\n> three';
		const once = toggleTodoOrStrike(body, 0, 2);
		expect(once).toBe('> ~~one\n> two\n> three~~');
		expect(parseBlocks(once)).toMatchObject([
			{
				kind: 'quote',
				inline: [{ kind: 'del', children: [{ kind: 'text', text: 'one\ntwo\nthree' }] }]
			}
		]);
		expect(isDone(once, 0, 2)).toBe(true);
		expect(toggleTodoOrStrike(once, 0, 2)).toBe(body);
		expect(isDone(body, 0, 2)).toBe(false);
	});

	it('skips blank quote lines at either end of the span', () => {
		const body = '>\n> one\n>\n> two\n>';
		const once = toggleTodoOrStrike(body, 0, 4);
		expect(once).toBe('>\n> ~~one\n>\n> two~~\n>');
		expect(isDone(once, 0, 4)).toBe(true);
		expect(toggleTodoOrStrike(once, 0, 4)).toBe(body);
	});

	it('no-ops on a quote with no text', () => {
		expect(toggleTodoOrStrike('>\n> ', 0, 1)).toBe('>\n> ');
	});

	it('is not mistaken for a table head', () => {
		const body = '> a | b\n> |---|---|';
		expect(toggleTodoOrStrike(body, 0, 1)).toBe('> ~~a | b\n> |---|---|~~');
	});
});

describe('toggleTodoOrStrike and isDone: a strike inside the text', () => {
	it.each([
		['- echo ~~struck~~', '- ~~echo struck~~', '- echo struck'],
		['- ~~struck~~ echo', '- ~~struck echo~~', '- struck echo'],
		['- ~~a~~ and ~~b~~', '- ~~a and b~~', '- a and b'],
		['echo ~~struck~~', '~~echo struck~~', 'echo struck'],
		['> ~~a~~ and ~~b~~', '> ~~a and b~~', '> a and b'],
		['- echo ~~x~~ `~~y`', '- ~~echo x `~~y`~~', '- echo x `~~y`']
	])('%s is not done, strikes whole, and unstrikes', (body, once, twice) => {
		expect(isDone(body, 0, 0)).toBe(false);
		expect(toggleTodoOrStrike(body, 0, 0)).toBe(once);
		expect(isDone(once, 0, 0)).toBe(true);
		expect(toggleTodoOrStrike(once, 0, 0)).toBe(twice);
		expect(isDone(twice, 0, 0)).toBe(false);
	});

	// md.ts reads a `~~` inside a code span or a link as text
	it.each(['- use `~~x` to floor', '- type `~~a~~` to strike', '- see [[A~~B]]'])(
		'keeps the ~~ inside a code span or link in %s',
		(body) => {
			const once = toggleTodoOrStrike(body, 0, 0);
			expect(once).toBe(`- ~~${body.slice(2)}~~`);
			expect(isDone(once, 0, 0)).toBe(true);
			expect(toggleTodoOrStrike(once, 0, 0)).toBe(body);
		}
	);

	it('renders the struck item as one struck run', () => {
		const list = parseBlocks(toggleTodoOrStrike('- echo ~~struck~~', 0, 0))[0];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items[0]?.inline).toEqual([
			{ kind: 'del', children: [{ kind: 'text', text: 'echo struck' }] }
		]);
		expect(parseInline('~~use `~~x` to floor~~')).toEqual([
			{
				kind: 'del',
				children: [
					{ kind: 'text', text: 'use ' },
					{ kind: 'code', text: '~~x' },
					{ kind: 'text', text: ' to floor' }
				]
			}
		]);
	});

	it('reads the whole span of a multi-line paragraph and quote', () => {
		for (const [body, lend, once, twice] of [
			['~~one~~\n~~two~~', 1, '~~one\ntwo~~', 'one\ntwo'],
			['one ~~two~~\nthree', 1, '~~one two\nthree~~', 'one two\nthree'],
			['> ~~one~~\n> ~~two~~', 1, '> ~~one\n> two~~', '> one\n> two'],
			['> one\n> ~~two~~ three', 1, '> ~~one\n> two three~~', '> one\n> two three'],
			['>\n> ~~one~~\n>\n> two\n>', 4, '>\n> ~~one\n>\n> two~~\n>', '>\n> one\n>\n> two\n>']
		] as const) {
			expect(isDone(body, 0, lend)).toBe(false);
			expect(toggleTodoOrStrike(body, 0, lend)).toBe(once);
			expect(isDone(once, 0, lend)).toBe(true);
			expect(toggleTodoOrStrike(once, 0, lend)).toBe(twice);
		}
	});
});

describe('toggleTodoOrStrike and isDone: what the renderer reads as one strike', () => {
	it.each([
		['- a `~~` b', 0, '- ~~a `~~` b~~', '- a `~~` b'],
		['> q ~~x~~ q', 0, '> ~~q x q~~', '> q x q'],
		['## head ~~x~~', 0, '## ~~head x~~', '## head x'],
		['one ~~x~~\ntwo', 1, '~~one x\ntwo~~', 'one x\ntwo'],
		['- [[T|~~x~~]] c', 0, '- ~~[[T|~~x~~]] c~~', '- [[T|~~x~~]] c'],
		['~~a\nb~~ c', 1, '~~a\nb c~~', 'a\nb c'],
		['Total\n42. ', 1, '~~Total\n42.~~ ', 'Total\n42. '],
		['- a |\n---', 0, '- ~~a |~~\n---', '- a |\n---'],
		['x\nab |\n---', 1, '~~x\nab |~~\n---', 'x\nab |\n---']
	] as const)('strikes %j as one run, and unstrikes it', (body, lend, once, twice) => {
		expect(isDone(body, 0, lend)).toBe(false);
		expect(toggleTodoOrStrike(body, 0, lend)).toBe(once);
		expect(isDone(once, 0, lend)).toBe(true);
		expect(toggleTodoOrStrike(once, 0, lend)).toBe(twice);
	});

	it.each([
		['- **a ~~b~~** c', 0],
		['*first\n~~second~~ third*', 1],
		['- ~~2*3~~ is 6*1', 0],
		['- cost ~5', 0],
		['---', 0],
		['[^1]: t', 0],
		['[^1]: ~~t~~', 0],
		['```\ncode\n```', 2],
		['| a | b |\n|---|---|\n| c | d |', 2]
	] as const)('leaves %j alone, where one strike cannot render', (body, lend) => {
		expect(isDone(body, 0, lend)).toBe(false);
		expect(toggleTodoOrStrike(body, 0, lend)).toBe(body);
	});

	// A second `x` would turn the paragraph into a heading, and the item into a task.
	it.each(['~~# Draft~~ Final', '- ~~[ ]~~ a'])('does not strike %j', (body) => {
		expect(toggleTodoOrStrike(body, 0, 0)).toBe(body);
	});

	// The `~~` would change whether a line next to it opens a table.
	it.each([
		['| a\n- | -', 0, 0],
		['a\n~~[[b]]~~ |\n---', 0, 1],
		['Steps\n2. Mix |\n---', 1, 1],
		['a\n2. b |\n-', 2, 2]
	] as const)('does not strike %j at %i', (body, line, lend) => {
		expect(toggleTodoOrStrike(body, line, lend)).toBe(body);
	});

	it.each([
		['~~ a~~ b', ' ~~a b~~'],
		['- ~~ a~~ b', '-  ~~a b~~'],
		['| ~~cd ~~', '~~| cd~~ ']
	])('strikes %j the same on the first x and the third', (body, once) => {
		const x = (b: string) => toggleTodoOrStrike(b, 0, 0);
		expect(x(body)).toBe(once);
		expect(x(x(once))).toBe(once);
	});

	it('unstrikes a heading that an older x struck whole', () => {
		expect(isDone('~~# a~~', 0, 0)).toBe(true);
		expect(toggleTodoOrStrike('~~# a~~', 0, 0)).toBe('# a');
	});
});

describe('markdown support for the x edit', () => {
	it('parseBlocks marks task-list items and strips the checkbox from inline', () => {
		const blocks = parseBlocks(['- [ ] open', '- [x] done', '- plain', '- [ ]'].join('\n'));
		const list = blocks[0];
		if (list?.kind !== 'list') throw new Error('expected list');
		expect(list.items.map((i) => i.todo)).toEqual([false, true, null, false]);
		expect(list.items[0]?.inline).toEqual([{ kind: 'text', text: 'open' }]);
		expect(list.items[1]?.inline).toEqual([{ kind: 'text', text: 'done' }]);
		expect(list.items[3]?.inline).toEqual([]);
	});
});

describe('lineStart: line numbers to character offsets', () => {
	const body = 'alpha\nbeta\n\ngamma delta';

	it('maps line numbers to character offsets', () => {
		expect(lineStart(body, 0)).toBe(0);
		expect(lineStart(body, 1)).toBe(6);
		expect(lineStart(body, 2)).toBe(11);
		expect(lineStart(body, 3)).toBe(12);
	});

	it('clamps past-the-end lines to the body length', () => {
		expect(lineStart(body, 99)).toBe(body.length);
		expect(lineStart('', 5)).toBe(0);
	});
});

describe('blockSource over precomputed line starts', () => {
	it('answers what scanning the body from the top answers', () => {
		const body = 'one\n\n```js\ncode\n```\n- a\n- b\n\nlast';
		const starts = lineStarts(body);
		for (let line = -1; line < 12; line++)
			for (const lend of [line, line + 1, line + 3])
				expect(blockSource(body, line, lend, starts), `${line}..${lend}`).toEqual(
					blockSource(body, line, lend)
				);
	});
});

describe('leadOf: what sets a new last paragraph apart', () => {
	it('is a blank line after any block, so the paragraph joins none of them', () => {
		for (const last of [
			'para',
			'- a\n- b',
			'- [ ] task',
			'# head',
			'```\ncode\n```',
			'| a |\n|---|'
		])
			expect(leadOf(last)).toBe('\n\n');
	});

	it('reuses the empty lines already at the end', () => {
		expect(leadOf('para\n')).toBe('\n');
		expect(leadOf('para\n\n')).toBe('');
		expect(leadOf('para\n\n\n')).toBe('');
	});

	it('is nothing on a blank body', () => {
		expect(leadOf('')).toBe('');
		expect(leadOf('\n')).toBe('');
	});

	it('renders the paragraph after a list or a todo as its own block', () => {
		for (const last of ['- a\n- b', '- [ ] task', '1. one']) {
			const blocks = parseBlocks(last + leadOf(last) + 'x');
			expect(blocks.map((b) => b.kind)).toEqual(['list', 'p']);
		}
	});
});

describe('tapPos: a drawn offset to a source offset', () => {
	it('a tap before the first character is the line start', () => {
		const body = 'alpha\nbeta';
		expect(tapPos(body, 0, 0)).toBe(0);
		expect(tapPos(body, 1, 0)).toBe(6);
		expect(tapPos(body, 99, 0)).toBe(body.length);
		expect(tapPos('- [ ] milk', 0, 0)).toBe(0);
	});

	it('walks plain text one for one', () => {
		expect(tapPos('alpha beta', 0, 6)).toBe(6);
	});

	it('goes after the last drawn character, before the markers after it', () => {
		expect(tapPos('**bold** text', 0, 4)).toBe(6);
		expect(tapPos('see [[Note]] end', 0, 8)).toBe(10);
		expect(tapPos('go [here](https://x.com) now', 0, 7)).toBe(8);
	});

	it('skips a heading marker and a list item marker', () => {
		expect(tapPos('# Title', 0, 3)).toBe(5);
		const body = 'intro\n\n- [ ] milk run';
		expect(tapPos(body, 2, 5)).toBe(body.indexOf('milk') + 5);
	});

	it('maps a drawn space to a source newline inside a paragraph', () => {
		expect(tapPos('one\ntwo', 0, 7, 1)).toBe(7);
		expect(tapPos('one\ntwo', 0, 4, 1)).toBe(4);
	});

	it('stops at the block end', () => {
		expect(tapPos('alpha\n\nbeta', 0, 6)).toBe(5);
		expect(tapPos('- alpha beta\n- delta', 0, 99, 0)).toBe(12);
	});

	it('follows literal newlines through a code block', () => {
		const body = '```js\nconst a = 1\nconst b = 2\n```';
		expect(tapPos(body, 0, 'const a = 1\nconst b'.length, 3)).toBe(body.indexOf('const b') + 7);
	});

	it("skips the opening fence so the language word can't take the tap", () => {
		const body = '```javascript\nalpha()\n```';
		expect(tapPos(body, 0, 1, 2)).toBe(body.indexOf('alpha') + 1);
	});

	it('lands a tap in the cell it was made in', () => {
		const body = ['| Key | Action |', '|---|---|', '| `h` / `l` | move |'].join('\n');
		const pos = tapPos(body, 0, 'KeyActionh / l'.length, 2);
		expect(body.slice(0, pos)).toBe('| Key | Action |\n|---|---|\n| `h` / `l');
	});

	// Each of these drawn prefixes is also a subsequence of the source that
	// ends somewhere else.
	it('lands in a link alias, not in its title', () => {
		const body = 'at [[Rush hour|our]] now';
		expect(tapPos(body, 0, 'at o'.length)).toBe(body.indexOf('our]') + 1);
	});

	it('lands in a task text, not in its box', () => {
		const body = '- [x] xylophone';
		expect(tapPos(body, 0, 1)).toBe(body.indexOf('xylo') + 1);
	});

	it('lands in a footnote definition, not in its label', () => {
		const body = 'text[^n]\n\n[^n]: note';
		expect(tapPos(body, 2, 1)).toBe(body.indexOf('note') + 1);
	});

	it('lands in a body cell, not in the delimiter row', () => {
		const body = ['| x | y |', '|---|---|', '| - | z |'].join('\n');
		expect(tapPos(body, 0, 'xy-'.length, 2)).toBe(body.lastIndexOf('-') + 1);
	});

	it('goes after a footnote reference from inside its number', () => {
		expect(tapPos('see[^12] end', 0, 'see1'.length)).toBe('see[^12]'.length);
	});

	it('goes after a run of spaces that a justified paragraph draws as one', () => {
		expect(tapPos('alpha   beta', 0, 'alpha '.length, 0, true)).toBe(8);
		expect(tapPos('alpha   beta', 0, 'alpha '.length, 0, false)).toBe(6);
	});
});

describe('promoteLine: a line into a link', () => {
	/** Title and rewritten line, or the refusal the promotion returned. */
	const at = (body: string, line = 0, lend = line) => {
		const p = promoteLine(body, line, lend);
		return p === null || p === 'banned' ? p : { title: p.title, line: p.body.split('\n')[line] };
	};

	const made = (body: string, line = 0, lend = line) => {
		const p = promoteLine(body, line, lend);
		if (p === null || p === 'banned') throw new Error(`refused: ${p}`);
		return p;
	};

	it('keeps the marker, indent and checkbox, and links the text', () => {
		const cases: [string, string, string][] = [
			['- ship the index', 'ship the index', '- [[ship the index]]'],
			['  * nested', 'nested', '  * [[nested]]'],
			['3. ordered', 'ordered', '3. [[ordered]]'],
			['- [ ] call back', 'call back', '- [ ] [[call back]]'],
			['- [X] shout', 'shout', '- [X] [[shout]]'],
			['a bare paragraph', 'a bare paragraph', '[[a bare paragraph]]'],
			['    an indented one', 'an indented one', '    [[an indented one]]'],
			['## a heading', 'a heading', '## [[a heading]]'],
			['> a quote', 'a quote', '> [[a quote]]'],
			['> - a quoted item', 'a quoted item', '> - [[a quoted item]]']
		];
		for (const [src, title, want] of cases) expect(at(src)).toEqual({ title, line: want });
	});

	it('rewrites its own line and nothing else', () => {
		const body = ['intro', '', '- a', '- b'].join('\n');
		expect(made(body, 3).body).toBe(['intro', '', '- a', '- [[b]]'].join('\n'));
	});

	it('trims the text it lifts, so the title carries no stray space', () => {
		expect(at('-   padded   ')).toEqual({ title: 'padded', line: '- [[padded]]' });
	});

	it('reads an already-linked line back and leaves the body alone', () => {
		const body = '- [[ship the index]]';
		expect(promoteLine(body, 0)).toEqual({ title: 'ship the index', body });
		expect(promoteLine('[[bare]]', 0)).toEqual({ title: 'bare', body: '[[bare]]' });
		expect(made('- [ ] [[a todo]]').title).toBe('a todo');
	});

	// The title must be the one that the rendered link resolves to, or the
	// promotion creates a note that the line doesn't link to.
	it('reads an aliased or padded link the way md.ts does', () => {
		expect(made('- [[Ship the index|the index]]').title).toBe('Ship the index');
		expect(made('- [[ A ]]').title).toBe(' A ');
		for (const [src, want] of Object.entries({ '- [[T|a]]': 'T', '- [[ A ]]': ' A ' })) {
			const title = made(src).title;
			const link = parseInline(src.slice(2))[0];
			if (link?.kind !== 'link') throw new Error('expected link');
			expect(link.title).toBe(want);
			expect(title).toBe(want);
		}
	});

	it('refuses text carrying a bracket, which [[…]] cannot nest', () => {
		expect(at('- see [[the index]] first')).toBeNull();
		expect(at('- a [link](https://x.test)')).toBeNull();
		expect(at('- a footnote[^1]')).toBeNull();
		expect(at('[^1]: the definition')).toBe('banned');
		expect(at('- a stray ] bracket')).toBe('banned');
		expect(at('![](0123456789abcdef0123456789abcdef-800x600.png)')).toBeNull();
	});

	it('refuses a pipe, which opens an alias inside the link it writes', () => {
		expect(at('- ship the index | ask Dana first')).toBe('banned');
		expect(at('| a | b |')).toBe('banned');
	});

	// A line that's already a link isn't rewritten, so a note created under a
	// cleaned title would leave the link pointing at nothing.
	it('refuses a link whose target no title can spell', () => {
		expect(at('- [[a[b]]')).toBe('banned');
		expect(at('- [[a|b]]')).toEqual({ title: 'a', line: '- [[a|b]]' });
	});

	it('refuses inline markup, which would go into the title verbatim', () => {
		expect(at('- ~~struck by x~~')).toBeNull();
		expect(at('- **big idea**')).toBeNull();
		expect(at('- `parseBlocks`')).toBeNull();
		expect(at('- https://x.test')).toBeNull();
	});

	it('refuses a block spanning more than its own line', () => {
		expect(promoteLine('one wrapped\nparagraph here', 0, 1)).toBeNull();
	});

	it('refuses a line with no word in it to name a note', () => {
		for (const src of ['', '   ', '---', '***', '- ', '- [ ]']) expect(at(src)).toBeNull();
	});

	it('refuses a line that is not there', () => {
		expect(promoteLine('- a', -1)).toBeNull();
		expect(promoteLine('- a', 7)).toBeNull();
	});
});
