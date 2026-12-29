import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { wasmParser } from '$lib/markdown/parser';

import {
	diffCorpus,
	diffDir,
	diffNote,
	findInstances,
	render,
	type Cause,
	type Change
} from './markdown-diff';

const parser = await wasmParser(
	readFileSync(new URL('../markdown/build/markdown.wasm', import.meta.url))
);

interface Case {
	name: string;
	body: string;
	instances: { cause: number; line: number }[];
}
const shared = JSON.parse(
	readFileSync(new URL('../../../../core/tests/data/rewrite-causes.json', import.meta.url), 'utf8')
) as Case[];

const diff = (body: string) => diffNote('n', body, parser.parse(body));

const summary = (body: string) =>
	diff(body).changes.map((c) => `${c.what} ${c.causes.length ? c.causes.join(',') : 0}`);

const only = (body: string, what: Change['what']) =>
	diff(body).changes.filter((c) => c.what === what);

describe('the instances of causes 1, 2 and 10', () => {
	it.each(shared)('$name', ({ body, instances }) => {
		expect(findInstances(parser.parse(body), body)).toEqual(instances);
	});

	it.each(shared.filter((c) => c.instances.length))(
		'$name changes the structure there',
		({ body }) => {
			expect(diff(body).quiet).toEqual([]);
		}
	);
});

describe('each cause', () => {
	const cases: [Cause, string, string[]][] = [
		[1, 'a\n---\n', ['structure 1']],
		[2, '1. a\n  - b\n', ['structure 2']],
		[3, '- a\n  more\n', ['structure 3']],
		[3, '- a\n\n  - b\n', ['structure 3']],
		[4, '> a\n>\n> b\n', ['structure 4']],
		[4, '> a\nb\n', ['structure 4']],
		[4, '> # h\n', ['structure 4']],
		[5, '1. a\n1. b\n1. c\n', ['number 5', 'number 5']],
		[6, 'a\n\n    code\n', ['structure 6']],
		[7, 'a[^n]\n\n[^n]: d\n', ['text 7']],
		[7, '[^n]: d\n    more\n', ['structure 7']],
		[8, 'a\\\nb\n', ['text 8']],
		[9, '``` js\ncode\n```\nafter\n', ['structure 9']],
		[10, '- a\n  - \n', ['structure 10']],
		[10, 'a\n* \n', ['structure 10']],
		[11, 'a \\* b\n', ['text 11']],
		[11, 'a &amp; b\n', ['text 11']],
		[11, 'foo__bar__baz\n', ['text 11']],
		[11, '[a](./b)\n', ['text 11']]
	];
	it.each(cases)('%i: %j', (_cause, body, expected) => {
		expect(summary(body)).toEqual(expected);
	});

	it('gives each run of lines its own causes, across a blank line', () => {
		expect(summary('> a\n>\n> b\n\nTitle\n---\n')).toEqual(['structure 4', 'structure 1']);
	});

	it('reads a table both sides draw alike as no change', () => {
		expect(diff('| a | b |\n|---|---|\n| 1 | 2 |\n').changes).toEqual([]);
	});

	it('puts the numbers after a sublist that joined its list under that sublist', () => {
		expect(only('1. a\n  1. x\n  2. y\n2. b\n', 'number')).toMatchObject([
			{ causes: [2], line: 3, old: '2', new: '4' }
		]);
	});

	it('takes a fence nested in an item for no indented code', () => {
		expect(summary('- a\n  - b\n    ```\n    x\n    ```\n')).toEqual(['structure 3']);
	});

	it('puts a footnote reference with no definition under inline changes', () => {
		expect(summary('see[^x] here\n')).toEqual(['text 11']);
	});

	it('leaves a change nothing explains unclassified', () => {
		expect(summary('~~~\ncode\n~~~\n')).toEqual(['structure 0']);
	});

	it('reports nothing for a note both read alike', () => {
		const body = '# Title\n\nSome text with [[a link]].\n\n- one\n  - two\n- [ ] three\n';
		expect(diff(body).changes).toEqual([]);
	});
});

describe('a change', () => {
	it('names what each side reads over its lines', () => {
		const [c] = only('a\n---\n', 'structure');
		expect(c).toMatchObject({
			line: 0,
			lend: 1,
			old: 'paragraph (1), rule (2)',
			new: 'heading 2 (1-2)'
		});
	});

	it('quotes the text each side draws', () => {
		const [c] = only('a &amp; b\n', 'text');
		expect(c).toMatchObject({ old: 'a &amp; b', new: 'a & b' });
	});

	it('names the number each side shows', () => {
		const [, c] = only('1. a\n1. b\n1. c\n', 'number');
		expect(c).toMatchObject({ line: 2, old: '1', new: '3' });
	});
});

describe('the link set', () => {
	it('loses a link that becomes code, under that cause', () => {
		const links = only('a\n\n    [[x]]\n', 'link');
		expect(links).toEqual([{ what: 'link', causes: [6], line: 2, lend: 2, old: '[[x]]', new: '' }]);
	});

	it('places a lost link on the line CommonMark stopped reading it on', () => {
		expect(only('See [[x]].\n\n    [[x]]\n', 'link')).toEqual([
			{ what: 'link', causes: [6], line: 2, lend: 2, old: '[[x]]', new: '' }
		]);
	});

	it('loses an escaped link under inline changes', () => {
		const links = only('\\[[x]]\n', 'link');
		expect(links).toMatchObject([{ causes: [11], old: '[[x]]', new: '' }]);
	});

	it('finds a link a quote line without a marker now holds', () => {
		const links = only('> a\n[[x]]\n', 'link');
		expect(links).toEqual([]);
		expect(summary('> a\n[[x]]\n')).toEqual(['structure 4']);
	});

	it('counts a title once per link', () => {
		expect(only('[[x]] [[x]]\n', 'link')).toEqual([]);
	});
});

describe('the report', () => {
	const report = diffCorpus(
		[
			{ name: 'Heading', body: 'a\n---\n' },
			{ name: 'Same', body: 'plain\n' },
			{ name: 'Tilde', body: '~~~\ncode\n~~~\n' }
		],
		parser
	);

	it('only keeps the notes with a difference', () => {
		expect(report.notes).toBe(3);
		expect(report.diffs.map((d) => d.name)).toEqual(['Heading', 'Tilde']);
	});

	it('counts each cause and lists its notes', () => {
		const text = render(report);
		expect(text).toContain('3 notes read, 2 with a difference.');
		expect(text).toMatch(/\| 1\. A line of text directly above .* \| 1 \| 1 \|/);
		expect(text).toContain('| Unclassified | 1 | 1 |');
		expect(text).toContain(
			'### Heading\n\n- lines 1-2: paragraph (1), rule (2); now heading 2 (1-2)'
		);
		expect(text).toContain('## Unclassified\n\n### Tilde');
	});
});

describe('the command', () => {
	it('reads a mirror export, frontmatter and all, and writes nothing', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'markdown-diff-'));
		const head = '---\nid: 01\ntitle: "Heading"\ntags: []\ncreated_at: a\nupdated_at: b\n---\n\n';
		writeFileSync(join(dir, 'Heading.md'), `${head}a\n---\n`);
		writeFileSync(join(dir, '.ashtwin-mirror.json'), '{}');
		const listing = () => readdirSync(dir).map((f) => [f, statSync(join(dir, f)).mtimeMs]);
		const before = listing();
		const report = await diffDir(dir);
		expect(report.diffs.map((d) => [d.name, d.changes.map((c) => c.line)])).toEqual([
			['Heading', [0]]
		]);
		expect(listing()).toEqual(before);
	});
});
