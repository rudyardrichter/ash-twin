import { describe, expect, it } from 'vitest';

import { rng } from '$lib/bench/corpus';
import { hitOf, opening, preview, previewLine, shown, snippetFor } from './snippet';
import type { Note } from './types';
import { wordFinder } from './word-index';

const x = (n: number) => 'x'.repeat(n);
const IMAGE = '22c8feaf5a722af785612e4de2505d83-1284x804.png';

describe('opening', () => {
	it.each([
		['', ''],
		['short', 'short'],
		['a\n\nb\nc', 'a b c'],
		[x(80), x(80)],
		[x(81), x(80) + '…'],
		[x(79) + '\n\n\ny', x(79) + ' …'],
		['\n'.repeat(500) + 'z'.repeat(100), ' ' + 'z'.repeat(79) + '…']
	])('puts the start of %j on one line', (body, line) => {
		expect(opening(body)).toBe(line);
	});
});

const cut = (text: string) => (text.length > 80 ? text.slice(0, 80) + '…' : text);
/** What `preview` should give, from a parse of the whole body. */
const whole = (body: string) => cut(shown(body).replace(/\n+/g, ' '));
/** What `previewLine` should give, from a parse of the whole body. */
const wholeLine = (body: string) =>
	cut(
		shown(body)
			.split('\n')
			.find((l) => l.trim())
			?.trim() ?? ''
	);

describe('preview', () => {
	it.each([
		['[[Tidepools]] at dawn', 'Tidepools at dawn'],
		['see [[Tidepools|the pools]] now', 'see the pools now'],
		['**bold** and __bold__', 'bold and bold'],
		['*em* and _em_', 'em and em'],
		['~~gone~~ `code`', 'gone code'],
		['[text](https://example.com/a_b) after', 'text after'],
		['a note[^1] here', 'a note here'],
		['# Heading\n\n- item\n- [ ] task\n- [x] done\n> quote', 'Heading item task done quote'],
		['  * nested\n+ plus\n### deep\n>tight', 'nested plus deep tight'],
		['call __init__ with **kwargs', 'call init with **kwargs'],
		['the span `a__b` is code', 'the span a__b is code'],
		['```js\nlet __x__ = a * b;\n```\nafter', 'let __x__ = a * b; after'],
		['1. one\n2. two\n  - sub', '1. one 2. two sub'],
		['Steps\n  1. open\n  2. close', 'Steps 1. open 2. close'],
		['a\n \nb', 'a b'],
		['| a | b |\n|---|---|\n| 1 | **2** |\n\nafter', 'a b 1 2 after'],
		['a | b\n:-- | --:\n1 | 2', 'a b 1 2'],
		['---\n\nafter a rule', 'after a rule'],
		[`![a cat](${IMAGE})\n\ncaption`, 'a cat caption'],
		[`![](${IMAGE})`, ''],
		['[^1]: the note', 'the note']
	])('shows %j as the reader does', (body, line) => {
		expect(preview(body)).toBe(line);
	});

	it.each([
		'snake_case 2*3 a * b [sic] -5',
		'1. first 2) second',
		'[text](not an address) and [[open',
		'#tag -dash * 10 > 8'
	])('keeps %j as written', (body) => {
		expect(preview(body)).toBe(body);
	});

	it('counts the width in the characters that show', () => {
		expect(preview('**' + x(80) + '**')).toBe(x(80));
		expect(preview(x(80) + '\n')).toBe(x(80));
		expect(preview(x(80) + ' ')).toBe(x(80));
		expect(preview('*' + x(80) + '* ')).toBe(x(80));
		expect(preview(x(80) + ' more')).toBe(x(80) + '…');
		expect(preview('[[' + x(81) + ']]')).toBe(x(80) + '…');
		expect(preview('[t](https://' + x(140) + ') ' + x(100))).toBe('t ' + x(78) + '…');
		expect(preview('# ' + x(10) + '\n' + '**a** '.repeat(50))).toBe(
			x(10) + ' ' + 'a '.repeat(34) + 'a…'
		);
	});

	it('shows what the parse shows, for a body with marks or with none', () => {
		const rand = rng(0x9e1);
		const plain = ['a', 'b c', ' ', '\n', '\n\n', 'x-y', '. ', '!', '7'];
		const marks = [
			...['**s**', '_e_', '~~d~~', '`c`', '[[L]]', '[t](https://e.x)', '[^1]'],
			...['\n# ', '\n- ', '\n+ ', '\n  * ', '\n1. ', '\n2) ', '\n> ', '\n---\n', '\n[^1]: '],
			...['\n  - ', '\n > ', '\n\t+ ', '\n   ---\n', '\n  1. ', '\n \n', '\n\t'],
			...['\na | b\n:-- | --:\n', '\n| a |\n| - |\n', `\n![alt](${IMAGE})\n`]
		];
		const one = (from: string[]) => from[Math.floor(rand() * from.length)]!;
		for (let i = 0; i < 3000; i++) {
			let body = '';
			while (body.length < 30) body += one(rand() < 0.1 ? marks : plain);
			expect(preview(body), JSON.stringify(body)).toBe(whole(body));
			expect(previewLine(body), JSON.stringify(body)).toBe(wholeLine(body));
		}
	});
});

describe('a preview of a long body', () => {
	const images = `![](${IMAGE})\n\n`.repeat(6);
	const address = 'https://' + x(300);

	it('reads on until enough of the body shows', () => {
		expect(preview(images + 'the caption')).toBe('the caption');
		expect(previewLine(images + 'the caption\nmore')).toBe('the caption');
		expect(preview(images)).toBe('');
		expect(preview(`[t](${address}) after`)).toBe('t after');
		expect(previewLine(`[t](${address}) after\nmore`)).toBe('t after');
		expect(previewLine(`[t](${address}) ${x(100)}\nmore`)).toBe('t ' + x(78) + '…');
		expect(preview(' \n'.repeat(90) + 'after the blanks')).toBe('after the blanks');
		expect(previewLine(' \n'.repeat(90) + 'after the blanks\nmore')).toBe('after the blanks');
	});

	it('shows a table with a wide first row as a table', () => {
		const cells = ['first', 'second', 'third'].map((c) => `the ${c} column of the table`);
		const table = `${cells.join(' | ')}\n--- | --- | ---\n1 | 2 | 3`;
		expect(preview(table)).toBe(cells.join(' ').slice(0, 80) + '…');
		expect(previewLine(table)).toBe(cells.join(' ').slice(0, 80) + '…');
		expect(previewLine(`![](${IMAGE})\nname | qty\n--- | ---\npears | 4`)).toBe('name qty');
	});

	it('shows the start of what the whole body shows', () => {
		const rand = rng(0x51a);
		const one = (from: string[]) => from[Math.floor(rand() * from.length)]!;
		const words = ['pears', 'a', 'tide', 'of', 'lantern', 'x-y', 'so.'];
		const spans = [
			'**s**',
			'_e_',
			'~~d~~',
			'`c`',
			'[[L]]',
			'[[L|alias]]',
			'[t](https://e.x)',
			'[^1]'
		];
		const starts = [
			'# ',
			'- ',
			'+ ',
			'  * ',
			'1. ',
			'2) ',
			'> ',
			'- [ ] ',
			'[^1]: ',
			'  - ',
			'\t+ ',
			'  1. '
		];
		const blocks = [
			...['---', '', '', ' ', `![](${IMAGE})`, `![alt](${IMAGE})`, '```'],
			...['a | b\n:-- | --:', '| a |\n| - |', `[t](${address}) after`]
		];
		const line = () => {
			if (rand() < 0.2) return one(blocks);
			const text = Array.from({ length: 1 + Math.floor(rand() * 12) }, () =>
				one(rand() < 0.15 ? spans : words)
			).join(' ');
			return (rand() < 0.25 ? one(starts) : '') + text + (rand() < 0.05 ? ' ' : '');
		};
		for (let i = 0; i < 3000; i++) {
			const body = Array.from({ length: 1 + Math.floor(rand() * 30) }, line).join('\n');
			expect(preview(body), JSON.stringify(body)).toBe(whole(body));
			expect(previewLine(body), JSON.stringify(body)).toBe(wholeLine(body));
		}
	});
});

describe('previewLine', () => {
	it.each([
		['plain first\nsecond line', 'plain first'],
		['\n\n  indented first  \nsecond', 'indented first'],
		['# To *read*\n\n- [ ] [[Piranesi]]', 'To read'],
		['- [ ] [[Piranesi]]\n- more', 'Piranesi'],
		['---\n\nafter a rule', 'after a rule'],
		['```js\nlet a = 1;\n```', 'let a = 1;'],
		[`![](${IMAGE})\n\ncaption`, 'caption'],
		['', '']
	])('shows the first line of %j that has text', (body, line) => {
		expect(previewLine(body)).toBe(line);
	});

	it('cuts a long line at the width', () => {
		expect(previewLine('**' + x(81) + '**\nmore')).toBe(x(80) + '…');
		expect(previewLine(x(80) + '\nmore')).toBe(x(80));
	});
});

describe('snippetFor', () => {
	it('starts 20 characters before the first query word, with a mark on each cut edge', () => {
		const body = 'a'.repeat(40) + ' piranesi ' + 'b'.repeat(60);
		expect(snippetFor('piranesi')(body)).toBe('…' + body.slice(21, 101) + '…');
		expect(snippetFor('piranesi')(body.slice(0, 60))).toBe('…' + body.slice(21, 60));
	});

	it('shows the body as written, so that a word in the address of a link shows', () => {
		const body = 'see [the docs](https://example.com/piranesi) and **more**';
		expect(snippetFor('piranesi')(body)).toBe('…' + body.slice(15));
	});

	it('shows the opening when the word is in its first 20 characters, or nowhere', () => {
		const body = x(19) + ' word ' + x(100);
		expect(snippetFor('word')(body)).toBe(opening(body));
		expect(snippetFor('word')('y' + body)).toBe('…' + ('y' + body).slice(1, 81) + '…');
		expect(snippetFor('absent')(body)).toBe(opening(body));
		expect(snippetFor('xx')(body)).toBe(opening(body));
	});

	it('takes the first word in the body of any of the query words', () => {
		const body = x(30) + ' beta ' + x(30) + ' alpha';
		expect(snippetFor('alpha beta')(body)).toBe('…' + body.slice(11));
		expect(snippetFor('"alpha beta"')(body)).toBe('…' + body.slice(11));
	});

	it('finds a word that differs in case or accents from the query', () => {
		const body = x(30) + ' Café ' + x(10);
		expect(snippetFor('cafe')(body)).toBe('…' + body.slice(11));
		expect(snippetFor('CAFÉ')(x(30) + ' cafe')).toBe('…' + x(19) + ' cafe');
	});

	it('counts a run of newlines before the word as one character', () => {
		const body = x(30) + '\n\n\n\n' + x(9) + '\n\n' + x(9) + ' word';
		expect(snippetFor('word')(body)).toBe('…' + x(9) + ' ' + x(9) + ' word');
		expect(snippetFor('word')('\n\n\n' + x(18) + ' word')).toBe(' ' + x(18) + ' word');
		expect(snippetFor('word')('\n\n\n' + x(19) + ' word')).toBe('…' + x(19) + ' word');
	});

	it('is the flattened body cut around the word, for any body', () => {
		const rand = rng(0x5a1b);
		const pick = ['a', 'b', ' ', ' ', '\n', '\n', ' word ', '\nword\n'];
		const find = wordFinder('word');
		for (let i = 0; i < 400; i++) {
			const body = Array.from(
				{ length: Math.floor(rand() * 120) },
				() => pick[Math.floor(rand() * pick.length)]
			).join('');
			const flat = body.replace(/\n+/g, ' ');
			const raw = find(body);
			const at = raw < 0 ? -1 : body.slice(0, raw).replace(/\n+/g, ' ').length;
			const want =
				at > 20
					? '…' + flat.slice(at - 20, at + 60) + (at + 60 < flat.length ? '…' : '')
					: flat.length > 80
						? flat.slice(0, 80) + '…'
						: flat;
			expect(snippetFor('word')(body), JSON.stringify(body)).toBe(want);
		}
	});
});

describe('hitOf', () => {
	const note: Note = {
		id: 'n1',
		title: 'A title',
		body: 'a body',
		tags: ['t'],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-02T00:00:00.000Z'
	};

	it('has what a row draws, and its owner when the note has one', () => {
		expect(hitOf(note, 'snip')).toEqual({
			id: 'n1',
			owner: undefined,
			title: 'A title',
			tags: ['t'],
			updated_at: '2026-01-02T00:00:00.000Z',
			snippet: 'snip',
			draft: false
		});
		expect(hitOf({ ...note, owner: 'u2', titled: false }, '')).toMatchObject({
			owner: 'u2',
			draft: true
		});
	});
});
