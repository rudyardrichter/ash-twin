// scripts/markdown-diff.mjs prints this module's report for a directory of
// exported notes. The app must not import this module.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { imageLine } from '$lib/blobs/name';
import { wasmParser, type Parser } from '$lib/markdown/parser';
import type { Tree } from '$lib/markdown/tree';

import { parseBlocksRaw, wikilinkTitles, type Block, type Inline, type ListItem } from './md';

export type Cause = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;

export const CAUSES: Record<Cause, string> = {
	1: 'A line of text directly above a line of `-` or `=` becomes a heading.',
	2: 'An item nested by less than the content column of the item above stops nesting, as 2 spaces under a numbered item do.',
	3: 'A continuation line, or a sub-item after a blank line, moves into its item.',
	4: 'A quote reads its lines as blocks: a blank `>` line splits it, a line without `>` joins it, and a `#`, `-` or `>` inside it starts a block.',
	5: 'An ordered list numbers its items from its first number.',
	6: 'A line indented 4 spaces after a blank line becomes code.',
	7: 'Footnotes number, and a definition holds its indented lines.',
	8: 'A backslash at the end of a line breaks the line.',
	9: 'A code fence with a space before its language opens code.',
	10: 'An empty item directly under a line of text joins that line, or leaves the item it sat under.',
	11: 'Inline changes: escapes, entities, `_` inside a word, a single `~`, dropped destinations, inline images and footnote references with no definition.'
};

export type Rewritable = 1 | 2 | 10;

export interface Instance {
	cause: Rewritable;
	/** 0-based. */
	line: number;
}

export interface Change {
	what: 'structure' | 'text' | 'number' | 'link';
	/** Empty when no cause explains it. */
	causes: Cause[];
	/** 0-based; `lend` is inclusive. */
	line: number;
	lend: number;
	old: string;
	new: string;
}

export interface NoteDiff {
	name: string;
	changes: Change[];
	instances: Instance[];
	/** Instances on lines no structure change covers. Any entry here is a bug
	    in the rules for causes 1, 2 and 10. */
	quiet: Instance[];
}

export interface Report {
	notes: number;
	/** Only notes with a change or an instance. */
	diffs: NoteDiff[];
}

interface Leaf {
	/** p, h1 to h6, hr, code, table, image, linkdef or html. */
	kind: string;
	/** The containers, outermost first. q is a quote, f a footnote definition,
	    o a numbered item and b any other item. */
	path: string[];
	line: number;
	lend: number;
	text: string;
	/** The number a numbered item's first leaf shows. */
	ord: number | null;
	/** The tree's node for this leaf; -1 on md.ts's side and for an empty item. */
	node: number;
	fenced: boolean;
	/** The tree's list node an item's first leaf belongs to, or -1. */
	list: number;
}

/** An instance with the lines whose roles it changes. */
interface Reach extends Instance {
	from: number;
	to: number;
}

const FENCE_SPACED_RE = /^ {0,3}(?:`{3,}|~{3,})[ \t]+[^\s`]/;
const INTRAWORD_RE = /[\p{L}\p{N}]_+[\p{L}\p{N}]/u;
const LONE_TILDE_RE = /(?:^|[^~])~(?:[^~]|$)/;
const FNREF_RE = /\[\^[^\]\s]+\](?!:)/;

/** The frontmatter of an exported note. */
const FRONTMATTER = /^---\nid: .*\ntitle: .*\ntags: .*\ncreated_at: .*\nupdated_at: .*\n---\n\n/;

export async function diffDir(dir: string): Promise<Report> {
	const parser = await wasmParser(
		readFileSync(new URL('../markdown/build/markdown.wasm', import.meta.url))
	);
	const notes = readdirSync(dir)
		.filter((f) => f.endsWith('.md') && !f.startsWith('.'))
		.sort()
		.map((f) => ({
			name: f.slice(0, -3),
			body: readFileSync(join(dir, f), 'utf8').replace(FRONTMATTER, '')
		}));
	return diffCorpus(notes, parser);
}

export function diffCorpus(notes: { name: string; body: string }[], parser: Parser): Report {
	const diffs = notes
		.map(({ name, body }) => diffNote(name, body, parser.parse(body)))
		.filter((d) => d.changes.length > 0 || d.instances.length > 0);
	return { notes: notes.length, diffs };
}

export function diffNote(name: string, body: string, tree: Tree): NoteDiff {
	const lines = body.split('\n');
	const lineOf = lineIndex(body);
	const blocks = parseBlocksRaw(body);
	const before = oldLeaves(blocks);
	const after = newLeaves(tree, body, lineOf);
	const reach = reaches(tree, body, lineOf, blocks);
	const roleOld = roles(before, lines.length);
	const roleNew = roles(after, lines.length);
	const changed = lines.map((l, i) => l.trim() !== '' && !sameRole(roleOld[i], roleNew[i]));
	const spaced = lines.findIndex((l) => FENCE_SPACED_RE.test(l));

	const causesOf = (k: number): Cause[] => {
		const found = new Set(reach.filter((r) => r.from <= k && k <= r.to).map((r) => r.cause));
		if (found.size) return [...found].sort((a, b) => a - b);
		const o = roleOld[k];
		const n = roleNew[k];
		const po = o?.path ? o.path.split(' ') : [];
		const pn = n?.path ? n.path.split(' ') : [];
		// md.ts reads a quote as one run of text, so cause 4 alone explains the line.
		if (po.includes('q') || pn.includes('q')) return [4];
		const causes = new Set<Cause>();
		if (po.includes('f') || pn.includes('f')) causes.add(7);
		const code = (r: Role | undefined) => r?.kind === 'code';
		const leaf = after.find((f) => f.line <= k && k <= f.lend);
		if (code(n) && !code(o) && leaf && !leaf.fenced) causes.add(6);
		else if ((code(o) || code(n)) && spaced >= 0 && spaced <= k) causes.add(9);
		const items = (p: string[]) => p.filter((s) => s === 'o' || s === 'b').length;
		if (items(pn) > items(po) || (n && o && !n.start && o.start && items(pn) > 0)) causes.add(3);
		return [...causes].sort((a, b) => a - b);
	};

	const changes: Change[] = [];
	const at = (leaves: Leaf[], from: number, to: number) =>
		describe(leaves.filter((f) => f.line <= to && f.lend >= from));
	for (const { from, to, causes } of runs(changed, lines, causesOf)) {
		changes.push({
			what: 'structure',
			causes,
			line: from,
			lend: to,
			old: at(before, from, to),
			new: at(after, from, to)
		});
	}

	for (const o of before) {
		const n = after.find(
			(f) => f.line === o.line && f.lend === o.lend && f.kind === o.kind && same(f.path, o.path)
		);
		if (!n) continue;
		if (o.text !== n.text) {
			changes.push({
				what: 'text',
				causes: textCauses(tree, body, n, lines),
				line: o.line,
				lend: o.lend,
				old: o.text,
				new: n.text
			});
		}
		if (o.ord !== null && n.ord !== null && o.ord !== n.ord) {
			// Items that stopped nesting join this list, so the items after them
			// show higher numbers.
			const joined = reach.some(
				(r) =>
					r.cause === 2 &&
					r.line < n.line &&
					after.some((f) => f.line === r.line && f.list === n.list)
			);
			changes.push({
				what: 'number',
				causes: [joined ? 2 : 5],
				line: o.line,
				lend: o.line,
				old: String(o.ord),
				new: String(n.ord)
			});
		}
	}

	changes.push(...linkChanges(body, tree, lines, lineOf, changes));
	changes.sort((a, b) => a.line - b.line);
	const instances = reach.map(({ cause, line }) => ({ cause, line }));
	return { name, changes, instances, quiet: instances.filter((i) => !changed[i.line]) };
}

function oldLeaves(blocks: Block[]): Leaf[] {
	const out: Leaf[] = [];
	const leaf = (
		kind: string,
		path: string[],
		line: number,
		lend: number,
		text = '',
		ord: number | null = null
	) =>
		out.push({ kind, path, line, lend, text: norm(text), ord, node: -1, fenced: false, list: -1 });
	const items = (list: ListItem[], path: string[]) => {
		for (const it of list) {
			const p = [...path, it.ord === null ? 'b' : 'o'];
			leaf('p', p, it.line, it.line, inlineText(it.inline), it.ord);
			items(it.children, p);
		}
	};
	for (const b of blocks) {
		if (b.kind === 'list') items(b.items, []);
		else if (b.kind === 'p') leaf('p', [], b.line, b.lend, inlineText(b.inline));
		else if (b.kind === 'h') leaf(`h${b.level}`, [], b.line, b.lend, inlineText(b.inline));
		else if (b.kind === 'quote') leaf('p', ['q'], b.line, b.lend, inlineText(b.inline));
		else if (b.kind === 'fndef') leaf('p', ['f'], b.line, b.lend, inlineText(b.inline));
		else if (b.kind === 'codeblock') leaf('code', [], b.line, b.lend, b.text);
		else if (b.kind === 'hr') leaf('hr', [], b.line, b.lend);
		else if (b.kind === 'image') leaf('image', [], b.line, b.lend, b.alt);
		else {
			const rows = [b.head, ...b.rows].map((r) => r.map(inlineText).join(' | '));
			leaf('table', [], b.line, b.lend, rows.join('\n'));
		}
	}
	return out;
}

function inlineText(inline: Inline[]): string {
	return inline
		.map((t) => {
			if (t.kind === 'text' || t.kind === 'code') return t.text;
			if (t.kind === 'link') return t.text ?? t.title;
			if (t.kind === 'extlink') return t.text;
			if (t.kind === 'fnref') return `[${t.label}]`;
			return inlineText(t.children);
		})
		.join('');
}

function mdItems(blocks: Block[]): Map<number, { parent: number | null; empty: boolean }> {
	const out = new Map<number, { parent: number | null; empty: boolean }>();
	const walk = (items: ListItem[], parent: number | null) => {
		for (const it of items) {
			out.set(it.line, { parent, empty: it.todo === null && !inlineText(it.inline).trim() });
			walk(it.children, it.line);
		}
	};
	for (const b of blocks) if (b.kind === 'list') walk(b.items, null);
	return out;
}

const LEAF_KINDS: Partial<Record<string, string>> = {
	thematicBreak: 'hr',
	codeBlock: 'code',
	linkDefinition: 'linkdef',
	htmlBlock: 'html'
};

function newLeaves(tree: Tree, body: string, lineOf: (offset: number) => number): Leaf[] {
	const out: Leaf[] = [];
	const push = (
		kind: string,
		path: string[],
		node: number,
		from: number,
		to: number,
		text: string,
		ord: number | null,
		list = -1
	) => {
		const n = node >= 0 ? tree.node(node) : null;
		out.push({
			kind,
			path,
			line: lineOf(from),
			lend: lineOf(Math.max(from, to - 1)),
			text: norm(text),
			ord,
			node,
			fenced: n?.kind === 'codeBlock' && n.fenced,
			list
		});
	};

	const block = (n: number, path: string[], ord: number | null, list: number) => {
		const kind = tree.kind(n);
		if (kind === 'blockQuote' || kind === 'footnoteDefinition') {
			const inner = [...path, kind === 'blockQuote' ? 'q' : 'f'];
			for (const c of tree.children(n)) block(c, inner, null, -1);
		} else if (kind === 'list') {
			const node = tree.node(n);
			const ordered = node.kind === 'list' && node.ordered;
			const start = node.kind === 'list' ? node.start : 0;
			tree.children(n).forEach((item, i) => {
				const inner = [...path, ordered ? 'o' : 'b'];
				const num = ordered ? start + i : null;
				const kids = tree.children(item);
				if (kids.length === 0) push('p', inner, -1, tree.from(item), tree.to(item), '', num, n);
				kids.forEach((c, k) => block(c, inner, k === 0 ? num : null, k === 0 ? n : -1));
			});
		} else if (kind === 'paragraph') {
			paragraph(n, path, ord, list);
		} else if (kind === 'heading') {
			const h = tree.node(n);
			const level = h.kind === 'heading' ? h.level : 1;
			const from = lineStart(body, tree.from(n));
			push(`h${level}`, path, n, from, tree.to(n), drawn(tree, n, 0, Infinity), ord, list);
		} else if (kind === 'table') {
			const rows = tree
				.children(n)
				.flatMap((part) => (tree.kind(part) === 'tableHead' ? tree.children(part) : [part]));
			const text = rows
				.map((r) =>
					tree
						.children(r)
						.map((c) => norm(drawn(tree, c, 0, Infinity)))
						.join(' | ')
				)
				.join('\n');
			push('table', path, n, lineStart(body, tree.from(n)), tree.to(n), text, ord, list);
		} else {
			const text = kind === 'codeBlock' ? codeText(tree, body, n) : '';
			const from = lineStart(body, tree.from(n));
			push(LEAF_KINDS[kind] ?? kind, path, n, from, tree.to(n), text, ord, list);
		}
	};

	const paragraph = (n: number, path: string[], ord: number | null, list: number) => {
		const parts: { alt: string | null; from: number; to: number }[] = [];
		for (const l of tree.lines(n)) {
			const image = imageLine(body.slice(l.content, l.to));
			const last = parts.at(-1);
			if (!image && last?.alt === null) last.to = l.to;
			else parts.push({ alt: image?.alt ?? null, from: l.from, to: l.to });
		}
		parts.forEach(({ alt, from, to }, i) => {
			const text = alt ?? drawn(tree, n, from, to);
			const first = i === 0;
			push(
				alt === null ? 'p' : 'image',
				path,
				n,
				from,
				to,
				text,
				first ? ord : null,
				first ? list : -1
			);
		});
	};

	for (const c of tree.children(0)) block(c, [], null, -1);
	return out;
}

/** A break draws as a new line, since the Line breaks setting is on by
    default. */
function drawn(tree: Tree, n: number, from: number, to: number): string {
	let out = '';
	for (let i = n + 1; i < tree.after(n); i++) {
		const at = tree.from(i);
		const inside = at >= from && at < to;
		const kind = tree.kind(i);
		if (kind === 'wikiLink' || kind === 'image' || kind === 'code' || kind === 'entity') {
			if (inside) out += tree.plainText(i);
			i = tree.after(i) - 1;
		} else if (kind === 'footnoteReference') {
			const r = tree.node(i);
			if (inside && r.kind === 'footnoteReference') out += `[${r.number}]`;
		} else if (kind === 'softBreak' || kind === 'hardBreak') {
			if (inside) out += '\n';
		} else if (kind === 'text' || kind === 'escape' || kind === 'htmlInline') {
			if (inside) out += tree.plainText(i);
		}
	}
	return out;
}

function codeText(tree: Tree, body: string, n: number): string {
	return tree
		.lines(n)
		.map((l) => body.slice(l.content, l.to))
		.join('\n');
}

function norm(text: string): string {
	return text
		.split('\n')
		.map((l) => l.replace(/[ \t]+/g, ' ').trim())
		.filter(Boolean)
		.join('\n');
}

interface Role {
	kind: string;
	path: string;
	start: boolean;
}

function roles(leaves: Leaf[], count: number): (Role | undefined)[] {
	const out: (Role | undefined)[] = new Array(count);
	for (const f of leaves) {
		for (let i = f.line; i <= f.lend && i < count; i++) {
			out[i] = { kind: f.kind, path: f.path.join(' '), start: i === f.line };
		}
	}
	return out;
}

const sameRole = (a: Role | undefined, b: Role | undefined) =>
	a?.kind === b?.kind && a?.path === b?.path && a?.start === b?.start;

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function runs(
	changed: boolean[],
	lines: string[],
	causesOf: (line: number) => Cause[]
): { from: number; to: number; causes: Cause[] }[] {
	const out: { from: number; to: number; causes: Cause[] }[] = [];
	let open: { from: number; to: number; causes: Cause[] } | undefined;
	changed.forEach((c, i) => {
		if (!c) {
			if (lines[i]!.trim() !== '') open = undefined;
			return;
		}
		const causes = causesOf(i);
		if (open && same(open.causes.map(String), causes.map(String))) {
			open.to = i;
		} else {
			open = { from: i, to: i, causes };
			out.push(open);
		}
	});
	return out;
}

function textCauses(tree: Tree, body: string, leaf: Leaf, lines: string[]): Cause[] {
	const causes = new Set<Cause>();
	if (leaf.path.includes('f')) causes.add(7);
	let referenced = false;
	if (leaf.node >= 0) {
		for (let i = leaf.node + 1; i < tree.after(leaf.node); i++) {
			const n = tree.node(i);
			if (n.kind === 'footnoteReference') {
				causes.add(7);
				referenced = true;
			} else if (n.kind === 'hardBreak' && body[n.from] === '\\') causes.add(8);
			else if (n.kind === 'escape' || n.kind === 'entity' || n.kind === 'image') causes.add(11);
			else if (n.kind === 'link' && !n.allowed) causes.add(11);
		}
	}
	const source = lines.slice(leaf.line, leaf.lend + 1).join('\n');
	if (INTRAWORD_RE.test(source) || LONE_TILDE_RE.test(source)) causes.add(11);
	if (!referenced && FNREF_RE.test(source)) causes.add(11);
	return [...causes].sort((a, b) => a - b);
}

function linkChanges(
	body: string,
	tree: Tree,
	lines: string[],
	lineOf: (offset: number) => number,
	changes: Change[]
): Change[] {
	const found = tree.wikilinks();
	const linesOf = new Map<string, number[]>();
	for (const w of found)
		linesOf.set(w.title, [...(linesOf.get(w.title) ?? []), lineOf(w.target.from)]);
	const before = new Map<string, number>();
	for (const t of wikilinkTitles(body)) before.set(t, (before.get(t) ?? 0) + 1);
	const causesAt = (line: number): Cause[] => {
		const c = changes.find((c) => c.line <= line && line <= c.lend && c.what !== 'number');
		if (c) return c.causes;
		return /\\[!-/:-@[-`{-~]/.test(lines[line]!) ? [11] : [];
	};
	const changedAt = (line: number) => changes.some((c) => c.line <= line && line <= c.lend);
	const out: Change[] = [];
	for (const title of new Set([...before.keys(), ...linesOf.keys()])) {
		const kept = linesOf.get(title) ?? [];
		const lost = (before.get(title) ?? 0) - kept.length;
		let at: number[];
		if (lost > 0) {
			const left = [...kept];
			at = lines.flatMap((l, i) =>
				Array.from({ length: l.split(`[[${title}`).length - 1 }, () => i)
			);
			at = at.filter((i) => {
				const k = left.indexOf(i);
				if (k < 0) return true;
				left.splice(k, 1);
				return false;
			});
			at = at.slice(0, lost);
		} else if (lost < 0) {
			at = [...kept].sort((a, b) => Number(changedAt(b)) - Number(changedAt(a))).slice(0, -lost);
		} else continue;
		for (const line of at) {
			out.push({
				what: 'link',
				causes: causesAt(line),
				line,
				lend: line,
				old: lost > 0 ? `[[${title}]]` : '',
				new: lost < 0 ? `[[${title}]]` : ''
			});
		}
	}
	return out;
}

export function findInstances(tree: Tree, body: string, lineOf = lineIndex(body)): Instance[] {
	return reaches(tree, body, lineOf, parseBlocksRaw(body)).map(({ cause, line }) => ({
		cause,
		line
	}));
}

function reaches(
	tree: Tree,
	body: string,
	lineOf: (offset: number) => number,
	blocks: Block[]
): Reach[] {
	const lines = body.split('\n');
	const role = roles(oldLeaves(blocks), lines.length);
	const md = mdItems(blocks);
	const text = (line: number) => role[line]?.kind === 'p' && !role[line]!.path.includes('q');
	const out: Reach[] = [];
	const items: number[] = [];
	for (let n = 1; n < tree.size; n++) {
		const node = tree.node(n);
		if (node.kind === 'item') {
			items.push(n);
		} else if (node.kind === 'heading' && node.setext) {
			const from = lineOf(node.from);
			const under = lineOf(node.to - 1);
			if (text(from))
				out.push({ cause: md.get(under)?.empty ? 10 : 1, line: under, from, to: under });
		} else if (node.kind === 'paragraph') {
			const ls = tree.lines(n);
			for (let k = 1; k < ls.length; k++) {
				const line = lineOf(ls[k]!.from);
				if (md.get(line)?.empty) out.push({ cause: 10, line, from: line, to: line });
			}
		}
	}
	for (const item of items) {
		const line = lineOf(tree.from(item));
		const m = md.get(line);
		if (m?.parent == null) continue;
		const owner = items.filter((p) => lineOf(tree.from(p)) === m.parent).at(-1);
		if (owner === undefined || (owner < item && item < tree.after(owner))) continue;
		// A rewrite would delete an empty item's line instead of moving it, so
		// an empty item that leaves its parent is cause 10.
		if (m.empty) out.push({ cause: 10, line, from: line, to: line });
		else out.push({ cause: 2, line, from: line, to: lineOf(tree.to(item) - 1) });
	}
	return out.sort((a, b) => a.line - b.line || a.cause - b.cause);
}

function lineIndex(body: string): (offset: number) => number {
	const starts = [0];
	for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1)) starts.push(i + 1);
	return (offset) => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid]! <= offset) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	};
}

const lineStart = (body: string, offset: number) => body.lastIndexOf('\n', offset - 1) + 1;

const KIND_NAMES: Partial<Record<string, string>> = {
	p: 'paragraph',
	hr: 'rule',
	code: 'code',
	table: 'table',
	image: 'image',
	linkdef: 'link definition',
	html: 'HTML'
};
const PATH_NAMES: Record<string, string> = {
	q: 'quote',
	f: 'footnote',
	o: 'numbered item',
	b: 'item'
};

function describe(leaves: Leaf[]): string {
	return leaves
		.map((f) => {
			const kind = KIND_NAMES[f.kind] ?? `heading ${f.kind.slice(1)}`;
			const where = f.path.length ? ` in ${f.path.map((p) => PATH_NAMES[p]).join(' > ')}` : '';
			const span = f.line === f.lend ? `${f.line + 1}` : `${f.line + 1}-${f.lend + 1}`;
			return `${kind}${where} (${span})`;
		})
		.join(', ');
}

export function render(report: Report): string {
	const keys: (Cause | null)[] = [...(Object.keys(CAUSES).map(Number) as Cause[]), null];
	const of = (cause: Cause | null) =>
		report.diffs
			.map((d) => ({
				name: d.name,
				changes: d.changes.filter((c) =>
					cause === null ? c.causes.length === 0 : c.causes.includes(cause)
				)
			}))
			.filter((d) => d.changes.length > 0);
	const label = (cause: Cause | null) =>
		cause === null ? 'Unclassified' : `${cause}. ${CAUSES[cause]}`;
	const out = [
		`# Markdown diff`,
		'',
		`${report.notes} notes read, ${report.diffs.length} with a difference.`,
		'',
		'| Cause | Notes | Changes |',
		'| --- | --- | --- |'
	];
	for (const cause of keys) {
		const notes = of(cause);
		const n = notes.reduce((s, d) => s + d.changes.length, 0);
		out.push(`| ${label(cause)} | ${notes.length} | ${n} |`);
	}
	for (const cause of keys) {
		const notes = of(cause);
		if (!notes.length) continue;
		out.push('', `## ${label(cause)}`);
		for (const d of notes) {
			out.push('', `### ${d.name}`, '');
			for (const c of d.changes) out.push(`- ${line(c)}`);
		}
	}
	const quiet = report.diffs.filter((d) => d.quiet.length);
	if (quiet.length) {
		out.push('', '## Instances with no structure change', '');
		for (const d of quiet) {
			out.push(
				`- ${d.name}: ${d.quiet.map((i) => `cause ${i.cause} on line ${i.line + 1}`).join(', ')}`
			);
		}
	}
	return out.join('\n') + '\n';
}

function line(c: Change): string {
	const span = c.line === c.lend ? `line ${c.line + 1}` : `lines ${c.line + 1}-${c.lend + 1}`;
	const quote = (s: string) => (s ? `\`${clip(s)}\`` : 'nothing');
	if (c.what === 'structure') return `${span}: ${c.old || 'nothing'}; now ${c.new || 'nothing'}`;
	if (c.what === 'number') return `${span}: shows ${c.new} where ${c.old} was typed`;
	if (c.what === 'link')
		return `${span}: link ${c.old ? `${clip(c.old)} lost` : `${clip(c.new)} found`}`;
	return `${span}: text ${quote(c.old)}; now ${quote(c.new)}`;
}

function clip(s: string): string {
	const flat = s.replace(/\n/g, ' / ').replace(/`/g, "'");
	return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}
