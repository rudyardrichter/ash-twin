import { describe, expect, it } from 'vitest';

import { firstDraft, removeRange } from './remove';

const IMAGE = '![](0123456789abcdef0123456789abcdef-800x600.png)';

/** `«` and `»` mark the two offsets in `marked`. The result shows the caret
    as `|`. */
function act(marked: string, insert = '', closed: number[] = []): string | null {
	const from = marked.indexOf('«');
	const to = marked.indexOf('»') - 1;
	const body = marked.replace('«', '').replace('»', '');
	const r = removeRange(body, from, to, insert, closed);
	return r && r.body.slice(0, r.caret) + '|' + r.body.slice(r.caret);
}

describe('removeRange: marks and links', () => {
	it('closes a bold run that the cut leaves open', () => {
		expect(act('the **north« shelf»** at low tide')).toBe('the **north|** at low tide');
	});

	it('leaves one bold run when the range runs from one bold run into another', () => {
		expect(act('**a«b** c **d»e**')).toBe('**a|e**');
		expect(act('**ab** c\n\n**d»e**'.replace('ab', 'a«b'))).toBe('**a|e**');
	});

	it('keeps the target of a link that keeps part of its text', () => {
		expect(act('[[Old« pier»]]')).toBe('[[Old pier|Old|]]');
		expect(act('at [[Old pier|the« old pier»]] now')).toBe('at [[Old pier|the|]] now');
		expect(act('[north« shelf»](https://ex.org/a)')).toBe('[north|](https://ex.org/a)');
	});

	it('removes a link whose whole text is in the range', () => {
		expect(act('a [[«Old pier»]] b')).toBe('a | b');
		expect(act('a [«north»](https://ex.org) b')).toBe('a | b');
	});

	it('cuts a bare URL as plain text', () => {
		expect(act('see https://ex.org«/abc» now')).toBe('see https://ex.org| now');
	});

	it('removes a footnote reference inside the range whole', () => {
		expect(act('one« two[^1] three» four')).toBe('one| four');
		expect(act('one two[^1«2] three» four')).toBe('one two| four');
		expect(act('one «two[^12» three')).toBe('one | three');
	});

	it('puts a typed character inside the marks open before the range', () => {
		expect(act('**north «shelf»**', 'x')).toBe('**north x|**');
		expect(act('**«north shelf»**', 'x')).toBe('**x|**');
	});

	it('inserts at one offset inside the marks open there', () => {
		expect(act('**a«»b**', 'x')).toBe('**ax|b**');
		expect(act('a *b«»* c', 'x')).toBe('a *bx|* c');
		expect(act('[[Old«» pier]]', 'x')).toBe('[[Old pier|Oldx| pier]]');
	});
});

describe('removeRange: blocks', () => {
	it('joins the rest of a paragraph to a list item', () => {
		expect(act('- one «two\n\nthree »four')).toBe('- one |four');
	});

	it('drops a first block whose whole text is in the range, and the last keeps its kind', () => {
		expect(act('- «one\n\ntwo »three')).toBe('|three');
		expect(act('intro\n\n## «Head\n\n- one\n- tw»o')).toBe('intro\n\n- |o');
	});

	it('leaves one empty block of the first kind for whole blocks', () => {
		expect(act('## «Head\n\npara»\n\nnext')).toBe('## |\n\nnext');
		expect(act('- «one\n- two»\n- three')).toBe('- |\n- three');
		expect(act('> «quote\n\npara»')).toBe('> |');
	});

	it('leaves an empty paragraph after a code block, an image or a rule', () => {
		expect(act('```js\n«code\n```\n\npara»\n\nnext')).toBe('|\n\nnext');
		expect(act(`before\n\n«${IMAGE}»\n\nafter`)).toBe('before\n\n|\n\nafter');
		expect(act('before\n\n«---\n\npara»')).toBe('before\n\n|');
	});

	it('lifts the children of an item whose own text is the range', () => {
		expect(act('- «parent»\n  - child\n    - grandchild')).toBe('- |\n- child\n  - grandchild');
	});

	it('keeps the hidden children of a folded item between the offsets', () => {
		expect(act('- o«ne\n- two\n  - kid\n- thr»ee', '', [1])).toBe('- o|ee\n- kid');
	});

	it('keeps the hidden children of a folded first item', () => {
		expect(act('- o«ne\n  - kid\n- thr»ee', '', [0])).toBe('- o|ee\n  - kid');
		expect(act('- «one\n  - kid\n- thr»ee', '', [0])).toBe('- kid\n- |ee');
	});

	it('removes the visible children between the offsets', () => {
		expect(act('- o«ne\n  - kid\n- thr»ee')).toBe('- o|ee');
	});

	it('keeps the fences and the rest of a code block that the range covers partway', () => {
		expect(act('```\nline one\nline «two\n```\n\npara »text')).toBe(
			'```\nline one\nline |\n```\n\ntext'
		);
		expect(act('para «one\n\n```\nline one\nline» two\n```')).toBe('para|\n\n```\n two\n```');
	});

	it('reads code text as having no marks', () => {
		expect(act('```\na **b«c** d»\n```')).toBe('```\na **b|\n```');
	});

	it('removes an image or a rule inside the range', () => {
		expect(act(`one« two\n\n---\n\n${IMAGE}\n\nthree» four`)).toBe('one| four');
	});

	it('keeps two parts apart that would not draw the same when joined', () => {
		expect(act('a doc« x\n\ny »_Then_ b')).toBe('a doc|\n\n_Then_ b');
	});

	it('writes a quote of several lines in the kind of the first block', () => {
		expect(act('## Head «one\n\n> q1\n> q»2\n> q3')).toBe('## Head |2 q3');
		expect(act('- item «one\n\n> q1\n> q»2\n> q3')).toBe('- item |2 q3');
		expect(act('> a «b\n\nc »d\ne')).toBe('> a |d\n> e');
	});

	it('keeps a list and a paragraph apart by a blank line', () => {
		expect(act('foo «bar\n\n- two\n- thr»ee\n- four')).toBe('foo |ee\n\n- four');
		expect(act('- a«b\n\npara\n\n- c»c\n- d')).toBe('- a|c\n- d');
	});

	it('closes up a list that a joined paragraph left', () => {
		expect(act('- a«b\n\npa»ra\n\n- c')).toBe('- a|ra\n- c');
	});

	it('leaves the numbers of a numbered list as they are', () => {
		expect(act('1. a«a\n2. b\n3. c»c\n4. d')).toBe('1. a|c\n4. d');
	});

	it('removes text inside one paragraph of several lines', () => {
		expect(act('one two\nthree« four\nfive» six')).toBe('one two\nthree| six');
	});

	it('returns nothing for an end inside a table', () => {
		expect(act('a «b\n\n| x | y |\n| - | - |\n| 1 | 2» |')).toBeNull();
	});

	it('removes a table that the range covers whole', () => {
		expect(act('a «b\n\n| x | y |\n| - | - |\n| 1 | 2 |\n\nc »d')).toBe('a |d');
	});
});

function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const pick = <T>(next: () => number, xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;

/** A run of source: drawn character by character, drawn as one unit (a
    footnote reference, an image, a rule), or not drawn. */
type Seg = [string, 'char' | 'unit' | 'none'];

const WORDS = ['ab', 'cd', 'e', 'fgh', 'ij'];
const t = (s: string): Seg => [s, 'char'];
const syntax = (s: string): Seg => [s, 'none'];
const INLINE: ((w: string) => Seg[])[] = [
	(w) => [t(w)],
	(w) => [t(w)],
	(w) => [t(w)],
	(w) => [syntax('**'), t(w), syntax('**')],
	(w) => [syntax('__'), t(w), syntax('__')],
	(w) => [syntax('*'), t(w), syntax('*')],
	(w) => [syntax('_'), t(w), syntax('_')],
	(w) => [syntax('~~'), t(w), syntax('~~')],
	(w) => [syntax('`'), t(w), syntax('`')],
	(w) => [syntax('[['), t(w), syntax(']]')],
	(w) => [syntax(`[[${w} x|`), t(`${w} y`), syntax(']]')],
	(w) => [syntax('['), t(`${w} z`), syntax(`](https://ex.org/${w})`)],
	(w) => [t(`https://ex.org/${w}`)],
	(w) => [t(w), ['[^1]', 'unit']],
	(w) => [syntax('**'), t(`${w} `), syntax('~~'), t('e f'), syntax('~~**')],
	(w) => [syntax('**'), t(`${w} `), syntax('[['), t('g h'), syntax(']]**')],
	(w) => [syntax('~~'), t(`${w} `), syntax('*'), t('k l'), syntax('*~~')]
];

function words(next: () => number): Seg[] {
	const n = 1 + Math.floor(next() * 4);
	return Array.from({ length: n }, (_, i) => [
		...(i ? [t(' ')] : []),
		...pick(next, INLINE)(pick(next, WORDS))
	]).flat();
}

const BLOCKS: ((n: () => number) => Seg[])[] = [
	(n) => words(n),
	(n) => [...words(n), t('\n'), ...words(n)],
	(n) => [syntax('## '), ...words(n)],
	(n) => [syntax('> '), ...words(n), t('\n'), syntax('> '), ...words(n)],
	(n) => [syntax('- '), ...words(n), syntax('\n  - '), ...words(n), syntax('\n- '), ...words(n)],
	(n) => [syntax('1. '), ...words(n), syntax('\n2. '), ...words(n)],
	(n) => [syntax('- [ ] '), ...words(n)],
	(n) => [syntax('[^1]: '), ...words(n)],
	() => [syntax('```\n'), t('ab **cd**\nef'), syntax('\n```')],
	() => [['---', 'unit']],
	() => [[IMAGE, 'unit']],
	() => [syntax('| a | b |\n| - | - |\n| 1 | 2 |')]
];

/** The body, and each drawn unit's source span. */
function note(next: () => number): { body: string; units: [number, number][] } {
	const n = 2 + Math.floor(next() * 4);
	const segs = Array.from({ length: n }, (_, i) => [
		...(i ? [syntax('\n\n')] : []),
		...pick(next, BLOCKS)(next)
	]).flat();
	let body = '';
	const units: [number, number][] = [];
	for (const [s, how] of segs) {
		if (how === 'unit') units.push([body.length, body.length + s.length]);
		if (how === 'char')
			for (let i = 0; i < s.length; i++) units.push([body.length + i, body.length + i + 1]);
		body += s;
	}
	return { body, units };
}

/** Shuts the fold of each item that has children with chance one half,
    and drops the units on the lines those folds hide. */
function fold(next: () => number, body: string, units: [number, number][]) {
	const lines = body.split('\n');
	const closed: number[] = [];
	const hidden = new Set<number>();
	for (let l = 0; l + 1 < lines.length; l++)
		if (lines[l]!.startsWith('- ') && lines[l + 1]!.startsWith('  - ') && next() < 0.5) {
			closed.push(l);
			hidden.add(l + 1);
		}
	const lineOf = (at: number) => body.slice(0, at).split('\n').length - 1;
	return { closed, units: units.filter(([a]) => !hidden.has(lineOf(a))) };
}

describe('removeRange: property', () => {
	it('draws the kept text as before, with no retry', () => {
		const next = random(20261210);
		const fails: string[] = [];
		let ran = 0;
		for (let n = 0; n < 2400; n++) {
			const made = note(next);
			const { closed, units } = fold(next, made.body, made.units);
			if (!units.length) continue;
			let a = Math.floor(next() * units.length);
			let b = Math.floor(next() * units.length);
			if (a > b) [a, b] = [b, a];
			const caret = next() < 0.1;
			const insert = caret || next() < 0.3 ? 'x' : '';
			const from = units[a]![0];
			const to = caret ? from : units[b]![1];
			const r = firstDraft(made.body, from, to, insert, closed);
			if (r) ran++;
			if (r && !r.passes) fails.push(JSON.stringify([made.body, from, to, insert, closed]));
		}
		expect(fails.slice(0, 5)).toEqual([]);
		expect(ran).toBeGreaterThan(2000);
	});
});
