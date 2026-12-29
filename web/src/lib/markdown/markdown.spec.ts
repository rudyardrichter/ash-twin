import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createLoader, type Sources } from './loader';
import { COMMONMARK, GFM, NOTES, jsParser, wasmParser, type Parser } from './parser';
import type { Tree } from './tree';

const here = (path: string) => new URL(path, import.meta.url);
const crateData = (file: string) => here(`../../../../markdown/tests/data/${file}`);
const json = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));

const wasm = await wasmParser(readFileSync(here('./build/markdown.wasm')));
// Call jsParser once; wasm2js instances share a view of memory.
const js = jsParser(await import('./build/markdown.js'));
const builds: [string, Parser][] = [
	['wasm', wasm],
	['js', js]
];

/** Must match the hash markdown/wasm/tests/artifacts.rs computes. */
function fnv(buffer: ArrayBuffer): string {
	let hash = 0x811c9dc5;
	for (const byte of new Uint8Array(buffer)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
	return hash.toString(16).padStart(8, '0');
}

interface Trees {
	options: number[];
	fixtures: Record<string, string[][]>;
}
const trees = json(here('../../../../markdown/wasm/tests/data/trees.json')) as Trees;
const FIELDS: Record<string, 'markdown' | 'input'> = {
	'commonmark-0.31.2.json': 'markdown',
	'gfm-0.29-extensions.json': 'markdown',
	'cmark-gfm-extensions.json': 'markdown',
	'wikilinks.json': 'input',
	'dialect.json': 'input'
};
const inputs = (file: string) =>
	(json(crateData(file)) as Record<string, string>[]).map((c) => c[FIELDS[file] ?? ''] ?? '');

function checkShape(tree: Tree): string | null {
	for (let n = 1; n < tree.size; n++) {
		const p = tree.parent(n);
		if (p < 0 || p >= n || tree.after(n) > tree.after(p)) return `node ${n}: bad parent ${p}`;
		if (tree.from(n) < tree.from(p) || tree.to(n) > tree.to(p)) return `node ${n} leaves ${p}`;
		const next = tree.nextSibling(n);
		if (next >= 0 && tree.from(next) < tree.to(n)) return `node ${n} overlaps ${next}`;
	}
	return null;
}

describe.each(builds)('the %s build', (_, parser) => {
	it('reports the committed source hash', () => {
		const committed = readFileSync(here('./build/source-hash'), 'utf8').trim();
		expect(parser.sourceHash).toBe(committed);
	});

	it('encodes every crate fixture as the native parser does', () => {
		const failures: string[] = [];
		for (const [file, expected] of Object.entries(trees.fixtures)) {
			inputs(file).forEach((input, i) => {
				trees.options.forEach((options, k) => {
					const got = fnv(parser.encode(input, options));
					if (got !== expected[i]?.[k]) failures.push(`${file} #${i} options ${options}`);
				});
			});
		}
		expect(failures).toEqual([]);
		expect(Object.keys(trees.fixtures).sort()).toEqual(Object.keys(FIELDS).sort());
	});

	it('decodes trees whose ranges nest', () => {
		const failures: string[] = [];
		for (const file of Object.keys(FIELDS)) {
			inputs(file).forEach((input, i) => {
				const problem = checkShape(parser.parse(input, NOTES));
				if (problem) failures.push(`${file} #${i}: ${problem}`);
			});
		}
		expect(failures).toEqual([]);
	});

	it('finds every fixture wikilink at its UTF-16 range', () => {
		interface Case {
			name: string;
			input: string;
			links: {
				title: string;
				start: number;
				end: number;
				alias_start?: number;
				alias_end?: number;
			}[];
		}
		const bytes = new TextEncoder();
		const utf8 = new TextDecoder();
		// The fixture's offsets are UTF-8 bytes.
		const unit = (input: string, byte: number) =>
			utf8.decode(bytes.encode(input).slice(0, byte)).length;
		for (const c of json(crateData('wikilinks.json')) as Case[]) {
			const got = parser
				.parse(c.input)
				.wikilinks()
				.map((w) => ({
					title: w.title,
					target: w.target,
					aliasRange: w.aliasRange
				}));
			const want = c.links.map((l) => ({
				title: l.title,
				target: { from: unit(c.input, l.start), to: unit(c.input, l.end) },
				aliasRange:
					l.alias_start == null || l.alias_end == null
						? null
						: { from: unit(c.input, l.alias_start), to: unit(c.input, l.alias_end) }
			}));
			expect(got, c.name).toEqual(want);
		}
	});

	it('decodes each kind with its fields', () => {
		const text = [
			'😀 # *ünï* **st** ~~del~~ `co de` &amp; \\* a\\',
			'b',
			'',
			'## Two',
			'',
			'- [ ] task [[Café|the café]]',
			'- [x] done',
			'',
			'3) three',
			'',
			'| a | b |',
			'|:-|-:|',
			'| 1 | \\| |',
			'',
			'```rust info',
			'code',
			'```',
			'',
			'[ref]: https://x.com "T"',
			'',
			'A [link](https://a.com "t"), [ref], <https://b.com>, www.c.com, ![img](https://i.png).',
			'',
			'Note[^1].',
			'',
			'[^1]: The note.',
			''
		].join('\n');
		const tree = parser.parse(text);
		const all = Array.from({ length: tree.size }, (_, n) => tree.node(n));
		const of = <K extends string>(kind: K) => all.filter((n) => n.kind === kind);
		const at = (s: string, from = 0) => ({
			from: text.indexOf(s, from),
			to: text.indexOf(s, from) + s.length
		});
		const slice = (r: { from: number; to: number }) => text.slice(r.from, r.to);

		expect(checkShape(tree)).toBeNull();
		expect(tree.kind(0)).toBe('document');
		expect(tree.to(0)).toBe(text.length);
		expect(of('emphasis').map(slice)).toEqual(['*ünï*']);
		expect(of('strong').map(slice)).toEqual(['**st**']);
		expect(of('strikethrough').map(slice)).toEqual(['~~del~~']);
		expect(all.filter((n) => n.kind === 'code').map((n) => n.kind === 'code' && n.text)).toEqual([
			'co de'
		]);
		expect(all.flatMap((n) => (n.kind === 'entity' ? [n.text] : []))).toEqual(['&']);
		expect(of('escape').map(slice)).toEqual(['\\*', '\\|']);
		expect(of('hardBreak').map(slice)).toEqual(['\\\n']);
		expect(all.flatMap((n) => (n.kind === 'heading' ? [[n.level, n.setext]] : []))).toEqual([
			[2, false]
		]);

		const lists = all.flatMap((n) => (n.kind === 'list' ? [n] : []));
		expect(lists.map((l) => [l.ordered, l.start, l.marker, l.tight])).toEqual([
			[false, 0, '-', true],
			[true, 3, ')', true]
		]);
		const items = all.flatMap((n) => (n.kind === 'item' ? [n] : []));
		expect(items.map((i) => i.task)).toEqual([
			{ done: false, range: at('[ ]') },
			{ done: true, range: at('[x]') },
			null
		]);
		expect(items.map((i) => slice(i.marker))).toEqual(['-', '-', '3)']);
		expect(items[0]?.contentColumn).toBe(2);

		const wiki = all.flatMap((n) => (n.kind === 'wikiLink' ? [n] : []));
		expect(
			wiki.map((w) => [w.title, w.alias, slice(w.target), w.aliasRange && slice(w.aliasRange)])
		).toEqual([['Café', 'the café', 'Café', 'the café']]);

		expect(all.flatMap((n) => (n.kind === 'table' ? [n.align] : []))).toEqual([['left', 'right']]);
		expect(of('tableCell').length).toBe(4);
		expect(all.flatMap((n) => (n.kind === 'codeBlock' ? [[n.fenced, n.info]] : []))).toEqual([
			[true, 'rust info']
		]);
		const code = all.find((n) => n.kind === 'codeBlock');
		expect(code && tree.lines(code.id).map((l) => text.slice(l.content, l.to))).toEqual(['code']);

		expect(
			all.flatMap((n) => (n.kind === 'linkDefinition' ? [[n.label, n.destination, n.title]] : []))
		).toEqual([['ref', 'https://x.com', 'T']]);
		const links = all.flatMap((n) => (n.kind === 'link' ? [n] : []));
		expect(
			links.map((l) => [l.form, l.destination, l.title, l.allowed, slice(l.destinationRange)])
		).toEqual([
			['inline', 'https://a.com', 't', true, 'https://a.com'],
			['reference', 'https://x.com', 'T', true, 'https://x.com'],
			['autolink', 'https://b.com', null, true, 'https://b.com'],
			['extended', 'http://www.c.com', null, true, 'www.c.com']
		]);
		expect(all.flatMap((n) => (n.kind === 'image' ? [[n.destination, n.alone]] : []))).toEqual([
			['https://i.png', false]
		]);
		expect(
			all.flatMap((n) =>
				n.kind === 'footnoteReference' ? [[n.label, n.number, n.occurrence]] : []
			)
		).toEqual([['1', 1, 1]]);
		expect(
			all.flatMap((n) =>
				n.kind === 'footnoteDefinition' ? [[n.label, n.number, n.references]] : []
			)
		).toEqual([['1', 1, 1]]);

		const first = tree.firstChild(0);
		expect(tree.plainText(first)).toBe('😀 # ünï st del co de & * a b');
		expect(tree.kind(tree.nodeAt(text.indexOf('ünï')))).toBe('text');
		expect(tree.kind(tree.parent(tree.nodeAt(text.indexOf('ünï'))))).toBe('emphasis');
		expect(tree.plainText(tree.parent(tree.nodeAt(text.indexOf('task'))))).toBe('task the café');
	});

	it('keeps a leading U+FEFF in decoded strings', () => {
		const tree = parser.parse('&#xFEFF;x `﻿y` [[﻿Note]]\n');
		const all = Array.from({ length: tree.size }, (_, n) => tree.node(n));
		expect(all.flatMap((n) => (n.kind === 'entity' || n.kind === 'code' ? [n.text] : []))).toEqual([
			'﻿',
			'﻿y'
		]);
		expect(tree.plainText(0)).toBe('﻿x ﻿y ﻿Note');
	});

	it('parses the empty body and a lone surrogate', () => {
		expect(parser.parse('').size).toBe(1);
		// The encoder writes U+FFFD, which is one code unit too, so ranges index
		// the text as given.
		const tree = parser.parse('a\ud800b *c*');
		expect(tree.to(0)).toBe(7);
		expect(tree.plainText(0)).toBe('a\ud800b c');
	});

	it('copies each result out, so a later parse leaves it whole', () => {
		const first = parser.parse('# one\n\n'.repeat(200));
		const firstSize = first.size;
		parser.parse('x'.repeat(200_000));
		expect(first.size).toBe(firstSize);
		expect(first.plainText(first.firstChild(0))).toBe('one');
	});
});

describe('the loader', () => {
	const fake = (build: 'wasm' | 'js') => {
		const calls: string[] = [];
		const parser = {
			build,
			calls,
			parse(text: string) {
				calls.push(text);
				if (text === 'boom') throw new Error('RuntimeError: unreachable');
				return wasm.parse(text);
			}
		};
		return parser as unknown as Parser & { calls: string[] };
	};
	let clock = 0;
	const sources = (over: Partial<Sources>): Sources & { logs: string[] } => {
		const logs: string[] = [];
		return {
			hasWasm: () => true,
			wasm: () => Promise.resolve(fake('wasm')),
			js: () => Promise.resolve(fake('js')),
			timeoutMs: 50,
			retryMs: 1000,
			now: () => clock,
			log: (m) => logs.push(m),
			logs,
			...over
		};
	};

	it('runs WebAssembly when it loads', async () => {
		const s = sources({});
		const loader = createLoader(s);
		expect(loader.current()).toBeNull();
		await expect(loader.ready()).resolves.toBe('wasm');
		expect(loader.current()?.build).toBe('wasm');
		expect(s.logs).toEqual([]);
	});

	it('falls back to the JavaScript build, and says why', async () => {
		const missing = sources({ hasWasm: () => false });
		await expect(createLoader(missing).ready()).resolves.toBe('js');
		expect(missing.logs.join()).toContain('WebAssembly is missing');

		const failing = sources({ wasm: () => Promise.reject(new Error('CompileError: off')) });
		await expect(createLoader(failing).ready()).resolves.toBe('js');
		expect(failing.logs.join()).toContain('CompileError: off');

		const stalled = sources({ wasm: () => new Promise(() => {}) });
		await expect(createLoader(stalled).ready()).resolves.toBe('js');
		expect(stalled.logs.join()).toContain('no answer in 50 ms');
	});

	it('rejects when neither loads, and the next call tries again', async () => {
		let up = false;
		const s = sources({
			wasm: () => Promise.reject(new Error('no wasm')),
			js: () => (up ? Promise.resolve(fake('js')) : Promise.reject(new Error('offline')))
		});
		const loader = createLoader(s);
		await expect(loader.ready()).rejects.toThrow(/no wasm.*offline/);
		expect(loader.current()).toBeNull();
		up = true;
		await expect(loader.ready()).resolves.toBe('js');
	});

	it('parses nothing before a build loads, and starts one', async () => {
		const loader = createLoader(sources({}));
		expect(loader.parse('# a', NOTES)).toBeNull();
		await loader.ready();
		expect(loader.parse('# a', NOTES)?.kind(1)).toBe('heading');
	});

	it('reloads a build that trapped, and skips the text that trapped it', async () => {
		const made: (Parser & { calls: string[] })[] = [];
		const s = sources({
			wasm: () => {
				made.push(fake('wasm'));
				return Promise.resolve(made[made.length - 1] as Parser);
			}
		});
		const loader = createLoader(s);
		await loader.ready();
		expect(loader.parse('boom', NOTES)).toBeNull();
		expect(loader.current()).toBeNull();
		await loader.ready();
		expect(made.length).toBe(2);
		expect(s.logs.join()).toContain('trapped');
		expect(loader.parse('boom', NOTES)).toBeNull();
		expect(made[1]?.calls).toEqual([]);
		expect(loader.parse('fine', NOTES)?.plainText(0)).toBe('fine');
	});

	it('retries a failed reload from parse, no sooner than retryMs', async () => {
		let up = true;
		let loads = 0;
		const s = sources({
			wasm: () => {
				loads++;
				return up ? Promise.resolve(fake('wasm')) : Promise.reject(new Error('offline'));
			},
			js: () => Promise.reject(new Error('offline'))
		});
		const loader = createLoader(s);
		await loader.ready();
		up = false;
		clock = 0;
		loader.parse('boom', NOTES);
		await expect(loader.ready()).rejects.toThrow(/offline/);
		const failed = loads;
		clock = 500;
		expect(loader.parse('a', NOTES)).toBeNull();
		expect(loads).toBe(failed);
		up = true;
		clock = 1500;
		expect(loader.parse('a', NOTES)).toBeNull();
		expect(loads).toBe(failed + 1);
		await loader.ready();
		expect(loader.parse('a', NOTES)?.plainText(0)).toBe('a');
	});
});

it('exports the option presets the native trees use', () => {
	expect([COMMONMARK, GFM, NOTES]).toEqual(trees.options);
});

it('imports nothing from the app', () => {
	const dir = here('./');
	const offenders: string[] = [];
	for (const file of readdirSync(dir)) {
		if (!/\.ts$/.test(file)) continue;
		const source = readFileSync(new URL(file, dir), 'utf8');
		const specifiers = [...source.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)].map(
			(m) => m[1] ?? ''
		);
		const test = file.endsWith('.spec.ts');
		for (const s of specifiers) {
			const local = s.startsWith('./') && !s.includes('..');
			const tooling = test && (s === 'vitest' || s.startsWith('node:'));
			if (!local && !tooling) offenders.push(`${file}: ${s}`);
		}
	}
	expect(offenders).toEqual([]);
});
