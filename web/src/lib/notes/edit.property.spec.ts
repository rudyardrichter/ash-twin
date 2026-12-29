// These tests read each body with md.ts itself, never through edit.ts.

import { describe, expect, it } from 'vitest';

import {
	deleteBlock,
	isDone,
	joinBlocks,
	promoteLine,
	splitItem,
	toggleTodoOrStrike
} from './edit';
import { type Inline, type ListItem, listPrefix, parseBlocksRaw, parseInline } from './md';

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

const WORDS = ['ab', 'cd', 'e', 'fgh'];
const FORMS: ((w: string) => string)[] = [
	(w) => w,
	(w) => w,
	(w) => w,
	(w) => `**${w}**`,
	(w) => `*${w}*`,
	(w) => `~~${w}~~`,
	(w) => `~~${w}~~`,
	(w) => '`' + w + '`',
	(w) => `[[${w}]]`,
	() => '`~~`',
	(w) => `**${w} ~~e~~**`,
	(w) => `[[${w}|~~x~~]]`,
	(w) => `${w}*e`,
	(w) => `~~${w}*e~~`
];
const NO_STRIKE = FORMS.filter((f) => !f('w').includes('~~'));

function text(next: () => number, forms = FORMS): string {
	const n = 1 + Math.floor(next() * 4);
	return Array.from({ length: n }, () => pick(next, forms)(pick(next, WORDS))).join(' ');
}

const LINE_PREFIXES = ['', '- ', '* ', '1. ', '  - ', '> ', '## '];
const TASK_PREFIXES = ['- [ ] ', '- [x] ', '1. [ ] '];

function inlineAt(body: string, line: number): Inline[] | null {
	const items = (xs: ListItem[]): ListItem[] => xs.flatMap((it) => [it, ...items(it.children)]);
	for (const b of parseBlocksRaw(body)) {
		const hit =
			b.kind === 'list' ? items(b.items).find((it) => it.line === line) : b.line === line && b;
		if (hit) return 'inline' in hit ? hit.inline : null;
	}
	return null;
}

function plain(nodes: Inline[]): string {
	return nodes
		.map((n) => {
			if ('children' in n) return plain(n.children);
			if (n.kind === 'link') return n.text ?? n.title;
			return n.kind === 'text' || n.kind === 'code' ? n.text : '';
		})
		.join('');
}

function oneStrike(nodes: Inline[] | null): boolean {
	const kept = (nodes ?? []).filter((n) => n.kind !== 'text' || n.text.trim());
	return kept.length === 1 && kept[0]!.kind === 'del';
}

const letters = (s: string) => s.replace(/[^a-z]/g, '');

const show = (seed: number, cases: Record<string, unknown>) =>
	`seed ${seed}: ${JSON.stringify(cases)}`;

function checkX(body: string, line: number, lend: number, at: string) {
	const x = (b: string) => toggleTodoOrStrike(b, line, lend);
	const once = x(body);
	for (const b of [body, once])
		expect(isDone(b, line, lend), `${at} isDone of ${JSON.stringify(b)}`).toBe(
			oneStrike(inlineAt(b, line))
		);
	if (once !== body)
		expect(isDone(once, line, lend), `${at} isDone flips`).toBe(!isDone(body, line, lend));
	const twice = x(once);
	expect(x(twice), `${at} third x`).toBe(once);
	if (!body.includes('~~')) expect(twice, `${at} second x`).toBe(body);
}

describe('x on one line that is not a task', () => {
	it('strikes it as one run and keeps its prefix, its lines and its words', () => {
		let unchanged = 0;
		for (let seed = 1; seed <= 4000; seed++) {
			const next = random(seed);
			const prefix = pick(next, LINE_PREFIXES);
			const t = text(next);
			const body = `above\n\n${prefix}${t}\n\nbelow`;
			const once = toggleTodoOrStrike(body, 2, 2);
			const at = show(seed, { body, once });
			if (once === body) {
				expect(t, at).toContain('~~');
				unchanged++;
			}
			const lines = once.split('\n');
			expect([lines.length, ...lines.slice(0, 2), ...lines.slice(3)], at).toEqual([
				5,
				'above',
				'',
				'',
				'below'
			]);
			expect(lines[2]!.startsWith(prefix), at).toBe(true);
			expect(plain(inlineAt(once, 2) ?? []), at).toBe(plain(inlineAt(body, 2) ?? []));
			checkX(body, 2, 2, at);
		}
		expect(unchanged).toBeLessThan(4000 / 3);
	});
});

describe('x on a task', () => {
	it('only flips the box, and a second x flips it back', () => {
		for (let seed = 1; seed <= 1000; seed++) {
			const next = random(seed);
			const prefix = pick(next, TASK_PREFIXES);
			const body = prefix + text(next);
			const once = toggleTodoOrStrike(body, 0, 0);
			const at = show(seed, { body, once });
			const flipped = prefix.includes('[ ]')
				? body.replace('[ ]', '[x]')
				: body.replace('[x]', '[ ]');
			expect(once, at).toBe(flipped);
			expect(toggleTodoOrStrike(once, 0, 0), at).toBe(body);
			expect(isDone(once, 0, 0), at).toBe(!isDone(body, 0, 0));
		}
	});
});

describe('x on a paragraph or a quote of two or three lines', () => {
	it('strikes the block as one run and keeps its letters', () => {
		let unchanged = 0;
		for (let seed = 1; seed <= 3000; seed++) {
			const next = random(seed);
			const quote = pick(next, ['', '> ']);
			const block = Array.from({ length: 2 + Math.floor(next() * 2) }, () => quote + text(next));
			const body = ['above', '', ...block, '', 'below'].join('\n');
			const lend = 1 + block.length;
			const once = toggleTodoOrStrike(body, 2, lend);
			const at = show(seed, { body, once });
			if (once === body) {
				expect(block.join('\n'), at).toContain('~~');
				unchanged++;
			}
			const lines = once.split('\n');
			expect([lines.length, lines[0], lines.at(-1)], at).toEqual([
				block.length + 4,
				'above',
				'below'
			]);
			expect(letters(once), at).toBe(letters(body));
			checkX(body, 2, lend, at);
		}
		// Two or three lines often have a strike in bold text, or a `*` that pairs
		// once a strike is gone. In both, `x` changes nothing.
		expect(unchanged).toBeLessThan(3000 / 2);
	});
});

describe('x on a target that cannot be struck', () => {
	it.each([
		['---', 0],
		['[^1]: t', 0],
		['```\ncode\n```', 2],
		['| a | b |\n|---|---|\n| c | d |', 2],
		['- cost ~5', 0],
		['- **a ~~b~~** c', 0],
		['- ~~2*3~~ is 6*1', 0]
	] as const)('changes nothing in %j, which is not done', (body, lend) => {
		expect(toggleTodoOrStrike(body, 0, lend)).toBe(body);
		expect(isDone(body, 0, lend)).toBe(false);
	});
});

const HAZARDS = [
	'ab',
	'cd',
	'e f',
	'a|b',
	'a]b',
	'[a',
	'a#b',
	'a^b',
	'*a*',
	'`a`',
	'a  b',
	' a',
	'~a',
	'a\\b',
	'a/b',
	'A.B',
	'a:b',
	'"a"'
];

describe('promoteLine', () => {
	it('writes a link that reads back as the title it returns', () => {
		let promoted = 0;
		for (let seed = 1; seed <= 4000; seed++) {
			const next = random(seed);
			const prefix = pick(next, [...LINE_PREFIXES, ...TASK_PREFIXES]);
			const atoms = Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(next, HAZARDS));
			const body = `${prefix}${atoms.join(pick(next, [' ', '', '-']))}\nbelow`;
			const p = promoteLine(body, 0);
			if (p === null || p === 'banned' || p.body === body) continue;
			promoted++;
			const at = show(seed, { body, promoted: p });
			const [line, ...rest] = p.body.split('\n');
			expect(rest, at).toEqual(['below']);
			expect(parseInline(line!.slice(line!.indexOf('[['))), at).toEqual([
				{ kind: 'link', title: p.title }
			]);
			expect(promoteLine(p.body, 0), at).toEqual(p);
		}
		expect(promoted).toBeGreaterThan(1000);
	});
});

describe('split, join and delete on a list', () => {
	it('keep every letter, in order', () => {
		for (let seed = 1; seed <= 3000; seed++) {
			const next = random(seed);
			const marker = pick(next, ['- ', '* ', '1. ']);
			const items = Array.from(
				{ length: 2 + Math.floor(next() * 3) },
				() => '  '.repeat(Math.floor(next() * 3)) + marker + text(next, NO_STRIKE)
			);
			const body = ['intro', '', ...items].join('\n');
			const line = 2 + Math.floor(next() * items.length);
			const src = items[line - 2]!;
			const cut = Math.floor(next() * (src.length - listPrefix(src).length + 1));

			const split = splitItem(body, line, cut, null);
			const at = show(seed, { body, line, cut, split: split.body });
			expect(split.body.split('\n').length, at).toBe(items.length + 3);
			expect(letters(split.body), at).toBe(letters(body));

			const joined = joinBlocks(
				split.body,
				{ line: split.line, lend: split.line },
				{ line, lend: line }
			);
			expect(letters(joined.body), `${at} joined: ${JSON.stringify(joined.body)}`).toBe(
				letters(body)
			);

			const deleted = deleteBlock(body, { line, lend: line });
			const rest = body.split('\n').filter((_, l) => l !== line);
			expect(letters(deleted), `${at} deleted: ${JSON.stringify(deleted)}`).toBe(
				letters(rest.join('\n'))
			);
		}
	});
});
