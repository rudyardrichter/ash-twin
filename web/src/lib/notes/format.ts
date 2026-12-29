// Spans come from md.ts's matcher, so a toggle reads the text as the reader
// draws it.

import {
	FNDEF_RE,
	HEADING_RE,
	type ListItem,
	listDepth,
	listPrefix,
	matchAt,
	parseBlocksRaw,
	QUOTE_RE,
	runBounds,
	TASK_RE
} from './md';

const KINDS = ['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'todo', 'quote'] as const;

export type Mark = 'strong' | 'em' | 'del' | 'code';
export type BlockKind = (typeof KINDS)[number];
export type LinkCmd = 'link' | 'extlink';
export type FormatCmd = Mark | BlockKind | LinkCmd;

export const isKind = (c: FormatCmd): c is BlockKind => (KINDS as readonly string[]).includes(c);
export const isLink = (c: FormatCmd): c is LinkCmd => c === 'link' || c === 'extlink';

/** `other` takes marks but no kind button can make it. Null takes neither. */
export type Kind = BlockKind | 'other' | null;

export interface Formats {
	marks: Mark[];
	/** `mixed`: the blocks of a selection differ in kind. */
	kind: Kind | 'mixed';
}

/** A mark command without a MarkDir toggles the mark. */
export type MarkDir = 'on' | 'off';

/** Replace [from, to) with `insert`, then select [anchor, head) of the new text. */
export interface Splice {
	from: number;
	to: number;
	insert: string;
	anchor: number;
	head: number;
}

interface Span {
	kind: Mark | 'atom';
	from: number;
	to: number;
	d: number;
}

/** firstParsing tests these in order, but a split tests the span's
    delimiter first. */
const FORMS: Record<Mark, readonly string[]> = {
	strong: ['**', '__'],
	em: ['_', '*'],
	del: ['~~'],
	code: ['`']
};
const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
const applied = (text: string, sp: Splice) =>
	text.slice(0, sp.from) + sp.insert + text.slice(sp.to);

/** Every mark's span, outer before inner, and each link, bare URL and footnote
    reference as an `atom`. */
function spans(text: string, base = 0, out: Span[] = []): Span[] {
	let i = 0;
	while (i < text.length) {
		const m = matchAt(text, i);
		if (!m) {
			i++;
			continue;
		}
		const k = m.node.kind;
		if (k === 'strong' || k === 'em' || k === 'del' || k === 'code') {
			const d = k === 'em' || k === 'code' ? 1 : 2;
			out.push({ kind: k, from: base + i, to: base + m.end, d });
			if (k !== 'code') spans(text.slice(i + d, m.end - d), base + i + d, out);
		} else out.push({ kind: 'atom', from: base + i, to: base + m.end, d: 0 });
		i = m.end;
	}
	return out;
}

const covers = (s: Span, a: number, b: number) =>
	(s.from + s.d <= a && b <= s.to - s.d) || (s.from === a && s.to === b);

export function marksAt(text: string, a: number, b: number): Mark[] {
	const on = new Set<Mark>();
	for (const s of spans(text)) if (s.kind !== 'atom' && covers(s, a, b)) on.add(s.kind);
	return [...on];
}

/** Moves `at` before an opener it's in or right after, and past a closer it's
    in or right before. */
export function offDelimiters(text: string, at: number): number {
	const all = spans(text).filter((s) => s.d > 0);
	const opener = (s: Span) => s.from < at && at <= s.from + s.d;
	const on = (s: Span) => opener(s) || (s.to - s.d <= at && at < s.to);
	for (let s = all.find(on); s; s = all.find(on)) at = opener(s) ? s.from : s.to;
	return at;
}

const caretAt = (p: number): Splice => ({ from: p, to: p, insert: '', anchor: p, head: p });

/** A third delimiter character on either side makes the pair part of a
    longer delimiter run. */
function emptyPair(text: string, p: number, mark: Mark, all = spans(text)): number {
	for (const d of FORMS[mark]) {
		const n = d.length;
		const [lo, hi] = [p - n, p + n];
		if (text.slice(lo, p) !== d || text.slice(p, hi) !== d) continue;
		if (text[lo - 1] === d[0] || text[hi] === d[0]) continue;
		// a span's delimiter, such as the `**` of `**abc**`, isn't a pair
		const owned = (s: Span) => (s.from < hi && lo < s.from + s.d) || (s.to - s.d < hi && lo < s.to);
		if (all.some((s) => s.kind !== 'atom' && owned(s))) continue;
		return n;
	}
	return 0;
}

/** Edge whitespace stays outside the delimiters, since `_a _` isn't emphasis. */
function wrapPiece(piece: string, d: string): string {
	const core = piece.trim();
	if (!core) return piece;
	const lead = piece.slice(0, piece.length - piece.trimStart().length);
	const trail = piece.slice(piece.trimEnd().length);
	return lead + d + core + d + trail;
}

function keeps(before: Span[], after: Span[], sp: Splice): boolean {
	const delta = sp.insert.length - (sp.to - sp.from);
	return before.every((s) => {
		let from = s.from;
		let to = s.to;
		if (s.from >= sp.to) {
			from += delta;
			to += delta;
		} else if (s.from < sp.from && s.to > sp.to) to += delta;
		else if (s.to > sp.from) return true;
		return after.some((x) => x.kind === s.kind && x.from === from && x.to === to);
	});
}

/**
 * `_` isn't emphasis inside a word, and a lone `*` ends the search for a
 * closing `**`, so pick the form by parsing, not by a rule.
 */
function firstParsing(
	text: string,
	before: Span[],
	forms: readonly string[],
	build: (d: string) => Splice,
	want: (after: Span[], sp: Splice) => boolean
): Splice | null {
	for (const d of forms) {
		const sp = build(d);
		const after = spans(applied(text, sp));
		if (keeps(before, after, sp) && want(after, sp)) return sp;
	}
	return null;
}

const isSpan = (after: Span[], mark: Mark, from: number, to: number) =>
	after.some((x) => x.kind === mark && x.from === from && x.to === to);

/**
 * A wrap widens over every span the selection cuts, since a delimiter can't
 * close inside one.
 */
export function toggleMark(
	text: string,
	a: number,
	b: number,
	mark: Mark,
	dir?: MarkDir
): Splice | null {
	const all = spans(text);
	const same = all.filter((s) => s.kind === mark);
	if (a === b) {
		const n = emptyPair(text, a, mark, all);
		if (n) return { from: a - n, to: a + n, insert: '', anchor: a - n, head: a - n };
		const s = same.findLast((s) => s.from + s.d <= a && a <= s.to - s.d);
		if (s && a === s.to - s.d) return caretAt(s.to);
		if (s) return unwrap(text, s, a - s.d, a - s.d);
		// an empty pair parses as nothing
		const probe = firstParsing(
			text,
			all,
			FORMS[mark],
			(d) => ({ from: a, to: a, insert: d + 'x' + d, anchor: a, head: a }),
			(after, sp) => isSpan(after, mark, a, a + sp.insert.length)
		);
		if (!probe) return null;
		const d = probe.insert.slice(0, (probe.insert.length - 1) / 2);
		return { from: a, to: a, insert: d + d, anchor: a + d.length, head: a + d.length };
	}
	[a, b] = trimmed(text, a, b);
	const exact = (s: Span) =>
		(s.from + s.d === a && s.to - s.d === b) || (s.from === a && s.to === b);
	let whole = same.findLast(exact);
	if (!whole) {
		// Move each edge at most once. With nested `**__`, a second move puts the edge
		// inside the inner span.
		const open = same.find((s) => a >= s.from && a < s.from + s.d);
		if (open) a = open.from + open.d;
		const close = same.find((s) => b > s.to - s.d && b <= s.to);
		if (close) b = close.to - close.d;
		if (a >= b) return null;
		whole = same.findLast(exact);
	}
	if (whole) return dir === 'on' ? null : unwrap(text, whole, whole.from, whole.to - 2 * whole.d);
	const inside = same.findLast((s) => s.from + s.d <= a && b <= s.to - s.d);
	if (inside) return dir === 'on' ? null : split(text, all, inside, a, b, mark);
	return dir === 'off' ? null : wrap(text, all, a, b, mark);
}

function unwrap(text: string, s: Span, anchor: number, head: number): Splice {
	const inner = text.slice(s.from + s.d, s.to - s.d);
	return { from: s.from, to: s.to, insert: inner, anchor, head };
}

function split(
	text: string,
	all: Span[],
	s: Span,
	a: number,
	b: number,
	mark: Mark
): Splice | null {
	const own = text.slice(s.from, s.from + s.d);
	const pieces = [text.slice(s.from + s.d, a), text.slice(b, s.to - s.d)];
	const kept = pieces.filter((p) => p.trim()).length;
	const mid = text.slice(a, b);
	return firstParsing(
		text,
		all,
		[own, ...FORMS[mark].filter((d) => d !== own)],
		(d) => {
			const pre = wrapPiece(pieces[0]!, d);
			const at = s.from + pre.length;
			const insert = pre + mid + wrapPiece(pieces[1]!, d);
			return { from: s.from, to: s.to, insert, anchor: at, head: at + mid.length };
		},
		(after, sp) => {
			const end = sp.from + sp.insert.length;
			const mine = after.filter((x) => x.kind === mark && x.from >= sp.from && x.to <= end);
			return mine.length === kept && !mine.some((x) => x.from < sp.head && x.to > sp.anchor);
		}
	);
}

function wrap(text: string, all: Span[], a: number, b: number, mark: Mark): Splice | null {
	let lo = a;
	let hi = b;
	for (let moved = true; moved;) {
		moved = false;
		for (const s of all) {
			if (s.to <= lo || s.from >= hi) continue;
			// a code span is literal, so a mark inside it would show as its delimiters
			if (s.kind !== 'atom' && s.kind !== 'code' && s.from + s.d <= lo && hi <= s.to - s.d)
				continue;
			if (s.from < lo || s.to > hi) {
				lo = Math.min(lo, s.from);
				hi = Math.max(hi, s.to);
				moved = true;
			}
		}
	}
	const drop: number[] = [];
	for (const s of all)
		if (s.kind === mark && s.from >= lo && s.to <= hi)
			for (let i = 0; i < s.d; i++) drop.push(s.from + i, s.to - 1 - i);
	let inner = '';
	for (let i = lo; i < hi; i++) if (!drop.includes(i)) inner += text[i];
	return firstParsing(
		text,
		all,
		FORMS[mark],
		(d) => {
			const at = lo + d.length;
			return { from: lo, to: hi, insert: d + inner + d, anchor: at, head: at + inner.length };
		},
		(after, sp) => isSpan(after, mark, lo, lo + sp.insert.length)
	);
}

function trimmed(text: string, a: number, b: number): [number, number] {
	while (a < b && isSpace(text[a])) a++;
	while (b > a && isSpace(text[b - 1])) b--;
	return [a, b];
}

/** Null where the brackets wouldn't parse as one link around the whole
    selection. */
export function toggleLink(text: string, a: number, b: number): Splice | null {
	if (a === b) {
		const web = webLinkAt(text, a);
		if (web?.url) return null;
		const { from, to, label } = web ?? { from: a, to: a, label: '' };
		const insert = label ? `[[|${label}]]` : '[[';
		return { from, to, insert, anchor: from + 2, head: from + 2 };
	}
	[a, b] = trimmed(text, a, b);
	const all = spans(text);
	const edge = (d: number) => 0 <= d && d <= 2;
	const link = all.find(
		(s) => s.kind === 'atom' && text.startsWith('[[', s.from) && edge(a - s.from) && edge(s.to - b)
	);
	if (link) {
		const inner = text.slice(link.from + 2, link.to - 2);
		const bar = inner.indexOf('|');
		const shown = bar < 0 ? inner : inner.slice(bar + 1).trim() || inner.slice(0, bar).trim();
		const at = link.from;
		return { from: link.from, to: link.to, insert: shown, anchor: at, head: at + shown.length };
	}
	const alias = text.slice(a, b);
	if (!alias || /[[\]|\n]/.test(alias) || cutsSpan(all, a, b)) return null;
	return { from: a, to: b, insert: `[[|${alias}]]`, anchor: a + 2, head: a + 2 };
}

/** Whether an end of the selection is inside a link, a URL or code. */
export const cutsAtom = (text: string, a: number, b: number): boolean =>
	spans(text).some(
		(s) =>
			(s.kind === 'atom' || s.kind === 'code') &&
			((s.from < a && a < s.to) || (s.from < b && b < s.to))
	);

function cutsSpan(all: Span[], a: number, b: number): boolean {
	const within = (s: Span, p: number) => s.from < p && p < s.to;
	const cuts = (s: Span) =>
		s.kind === 'atom' || s.kind === 'code'
			? s.from < b && a < s.to
			: within(s, a) !== within(s, b) || (within(s, a) && (a < s.from + s.d || b > s.to - s.d));
	return all.some(cuts);
}

/** The reader draws no link without a scheme. */
const SCHEME = 'https://';

/** A `)` would end the link, and a `|` a table cell. */
export const escapeAddress = (s: string) =>
	s.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll('|', '%7C');

const unescapeAddress = (s: string) =>
	s.replaceAll('%28', '(').replaceAll('%29', ')').replaceAll('%7C', '|');

export function linkTarget(s: string): string | null {
	const url = s.trim();
	return /^https?:\/\/\S+$/.test(url) ? escapeAddress(url) : null;
}

function openWebLink(from: number, to: number, label: string): Splice {
	const insert = `[${label}](${SCHEME})`;
	const at = from + (label ? insert.length - 1 : 1);
	return { from, to, insert, anchor: at, head: at };
}

export function toggleWebLink(text: string, a: number, b: number): Splice | null {
	const caret = a === b;
	[a, b] = trimmed(text, a, b);
	const title = caret ? emptyTitleLink(text, a) : null;
	if (title) return openWebLink(title.from, title.to, title.alias);
	const around = webLinkAt(text, caret ? a : a + 1);
	const half = around && b <= around.to ? halfLinkText(around) : null;
	if (half) return half;
	const all = spans(text);
	const atom = all.find((s) => s.kind === 'atom' && s.from <= a && b <= s.to);
	const web = !caret && atom && matchAt(text, atom.from)?.node.kind === 'extlink' ? atom : null;
	if (web && text[web.from] === '[') {
		const mid = text.indexOf(']', web.from);
		if (a > web.from + 1 || b < mid) return null;
		const label = text.slice(web.from + 1, mid);
		const { from, to } = web;
		return { from, to, insert: label, anchor: from, head: from + label.length };
	}
	const picked = text.slice(a, b);
	const url = web?.from === a && web.to === b ? linkTarget(picked) : null;
	if (url) return { from: a, to: b, insert: `[](${url})`, anchor: a + 1, head: a + 1 };
	if ((!picked && !caret) || /[[\]\n]/.test(picked) || cutsSpan(all, a, b)) return null;
	const pair = caret && text.slice(a - 2, a) === '[[';
	const end = pair && text.startsWith(']]', b) ? b + 2 : b;
	return openWebLink(pair ? a - 2 : a, end, picked);
}

export interface WebLink {
	from: number;
	/** The `]`. */
	mid: number;
	to: number;
	/** Empty when it's only spaces. */
	label: string;
	/** Empty when it's only a scheme. */
	url: string;
}

/** The parser doesn't match a link with an empty half. */
export function webLinkAt(text: string, at: number): WebLink | null {
	for (const m of text.matchAll(/\[([^\][]*)\]\((https?:\/\/[^)\s]*)\)/g)) {
		const from = m.index;
		const to = from + m[0].length;
		if (to <= at) continue;
		const code = (s: Span) => s.kind === 'code' && s.from < at && at < s.to;
		if (from >= at || kindOf(text) === null || spans(text).some(code)) return null;
		const [raw, address] = [m[1]!, m[2]!];
		const drawn = (s: Span) => s.kind === 'atom' && s.from === from;
		// brackets on two lines may be in different blocks or table rows
		if (raw.includes('\n') && !spans(text).some(drawn)) return null;
		const label = raw.trim() ? raw : '';
		const url = linkTarget(address) ? address : '';
		return { from, mid: from + 1 + raw.length, to, label, url };
	}
	return null;
}

/** `was` is the text that a link made by the command replaced. */
export function halfLinkText({ from, to, label, url }: WebLink, was?: string): Splice | null {
	if (label && url) return null;
	const typed = was === undefined ? url : linkTarget(was) === url ? was : unescapeAddress(url);
	const insert = label || typed;
	return { from, to, insert, anchor: from, head: from + insert.length };
}

/** The alias of the link whose empty title the caret is in, or null. */
export function emptyTitleAlias(before: string, after: string): string | null {
	if (!before.endsWith('[[')) return null;
	return /^\|([^\][\n]*)\]\]/.exec(after)?.[1] ?? null;
}

export function emptyTitleLink(
	text: string,
	at: number
): { from: number; to: number; alias: string } | null {
	const alias = emptyTitleAlias(text.slice(0, at), text.slice(at));
	const code = (s: Span) => s.kind === 'code' && s.from < at && at < s.to;
	if (alias === null || kindOf(text) === null || spans(text).some(code)) return null;
	return { from: at - 2, to: at + alias.length + 3, alias };
}

export function aliasText(text: string, at: number): Splice | null {
	const link = emptyTitleLink(text, at);
	if (!link) return null;
	const { from, to, alias } = link;
	return { from, to, insert: alias, anchor: from, head: from + alias.length };
}

export function kindOf(src: string): Kind {
	const block = parseBlocksRaw(src)[0];
	if (!block) return 'p';
	switch (block.kind) {
		case 'p':
			return 'p';
		case 'quote':
			return 'quote';
		case 'h':
			return block.level <= 3 ? (`h${block.level}` as BlockKind) : 'other';
		case 'list': {
			const it = block.items[0]!;
			return it.todo !== null ? 'todo' : it.ord !== null ? 'ol' : 'ul';
		}
		case 'table':
		case 'fndef':
			return 'other';
		case 'image':
		case 'codeblock':
		case 'hr':
			return null;
	}
}

export function splitsOnEnter(src: string, at: number): boolean {
	const row = src.slice(0, Math.max(0, at)).split('\n').length - 1;
	const block = parseBlocksRaw(src).findLast(
		(b) => (b.kind === 'list' ? b.items[0]!.line : b.line) <= row
	);
	const kind = block?.kind ?? 'p';
	return kind === 'p' || kind === 'h' || kind === 'image' || kind === 'hr';
}

const LEAD: Partial<Record<BlockKind, string>> = {
	h1: '# ',
	h2: '## ',
	h3: '### ',
	ul: '- ',
	ol: '1. ',
	todo: '- [ ] '
};
const LISTS: readonly BlockKind[] = ['ul', 'ol', 'todo'];

function lineSyntax(line: string): number {
	const prefix = listPrefix(line);
	if (prefix) {
		const rest = line.slice(prefix.length);
		const tm = TASK_RE.exec(rest);
		return prefix.length + (tm ? rest.length - (tm[2] ?? '').length : 0);
	}
	const t = HEADING_RE.exec(line)?.[2] ?? QUOTE_RE.exec(line)?.[1] ?? FNDEF_RE.exec(line)?.[2];
	return t === undefined ? 0 : line.length - t.length;
}

export function syntaxEnd(src: string): number {
	const nl = src.indexOf('\n');
	return lineSyntax(nl < 0 ? src : src.slice(0, nl));
}

function syntaxRanges(src: string): [number, number][] {
	const lines = src.split('\n');
	const quote = QUOTE_RE.test(lines[0] ?? '');
	const out: [number, number][] = [];
	let at = 0;
	for (const [i, l] of lines.entries()) {
		const end =
			i === 0 ? lineSyntax(l) : quote ? l.length - (QUOTE_RE.exec(l)?.[1] ?? l).length : 0;
		if (end) out.push([at, at + end]);
		at += l.length + 1;
	}
	return out;
}

// an empty block is the paragraph about to be written
const shapeOf = (src: string) =>
	parseBlocksRaw(src)
		.map((b) => (b.kind === 'h' ? `h${b.level}` : b.kind))
		.join() || 'p';

export const isTable = (src: string) => parseBlocksRaw(src)[0]?.kind === 'table';

function fits(src: string, sp: Splice, before = src, after = applied(src, sp)): boolean {
	if (isTable(src) && /[|\n]/.test(src.slice(sp.from, sp.to) + sp.insert)) return false;
	return shapeOf(after) === shapeOf(before);
}

const MARKS: readonly Mark[] = ['strong', 'em', 'del', 'code'];
const typedAt = (src: string, p: number) => src.slice(0, p) + 'x' + src.slice(p);

/** `****` alone on a line parses as a rule until the user types into the pair. */
function awaiting(src: string, a: number, b: number): string {
	if (a !== b) return src;
	const all = spans(src);
	return MARKS.some((m) => emptyPair(src, a, m, all)) ? typedAt(src, a) : src;
}

const shift = (sp: Splice, by: number): Splice => ({
	from: sp.from + by,
	to: sp.to + by,
	insert: sp.insert,
	anchor: sp.anchor + by,
	head: sp.head + by
});

export function formatsOf(src: string, a: number, b: number): Formats {
	const view = awaiting(src, a, b);
	const kind = kindOf(view);
	if (kind === null) return { marks: [], kind };
	const lead = syntaxEnd(view);
	return { marks: marksAt(view.slice(lead), Math.max(0, a - lead), Math.max(0, b - lead)), kind };
}

export function markSplice(
	src: string,
	a: number,
	b: number,
	cmd: Mark | LinkCmd,
	dir?: MarkDir
): Splice | null {
	const view = awaiting(src, a, b);
	if (kindOf(view) === null) return null;
	const ranges = syntaxRanges(src);
	for (const [s, e] of ranges) if (a >= s && a < e) a = e;
	for (const [s, e] of ranges) if (b >= s && b < e) b = s - 1;
	b = Math.max(a, b);
	const lead = syntaxEnd(src);
	const text = src.slice(lead);
	const sp =
		cmd === 'link'
			? toggleLink(text, a - lead, b - lead)
			: cmd === 'extlink'
				? toggleWebLink(text, a - lead, b - lead)
				: toggleMark(text, a - lead, b - lead, cmd, dir);
	const out = sp && shift(sp, lead);
	if (!out) return null;
	const after = awaiting(applied(src, out), out.anchor, out.head);
	return fits(src, out, view, after) ? out : null;
}

const PAIRS: Record<string, string> = { '*': '*', _: '_', '~': '~', '`': '`', '[': ']' };

/** Keeps the selection, so a second `*` makes it strong and a second `[` a link. */
export function wrapTyped(src: string, a: number, b: number, ch: string): Splice | null {
	const close = PAIRS[ch];
	const sel = src.slice(a, b);
	if (close === undefined || !sel.trim() || kindOf(src) === null) return null;
	// With line breaks off, a soft newline draws as a space, so a wrap may cross one
	if (sel.split('\n').some((l, i) => i > 0 && !l.trim())) return null;
	if (syntaxRanges(src).some(([s, e]) => (a >= s && a < e) || (b > s && b < e))) return null;
	const sp = { from: a, to: b, insert: ch + sel + close, anchor: a + 1, head: b + 1 };
	return fits(src, sp) ? sp : null;
}

/** After a list item, CommonMark reads a paragraph line as part of the item
    and md.ts doesn't, so the block gets a blank line from an item on either
    side. */
function keepApart(lines: string[], line: number, n: number): number {
	const own = () => {
		for (const b of parseBlocksRaw(lines.join('\n')))
			if ('lend' in b && b.line <= line && line <= b.lend) return b;
		return null;
	};
	const item = (i: number) => listDepth(lines[i] ?? '') !== null;
	if ((own()?.line ?? line) < line || item(line - 1)) lines.splice(line++, 0, '');
	if ((own()?.lend ?? line) >= line + n || item(line + n)) lines.splice(line + n, 0, '');
	return line;
}

interface Part {
	text: string;
	skip: number;
}

/** A heading of level 4 to 6 reads as `other`, and can only become a paragraph. */
function kindFor(src: string[], to: BlockKind): Kind {
	const read = kindOf(src.join('\n'));
	return read === 'other' && to === 'p' && HEADING_RE.test(src[0] ?? '') ? 'h1' : read;
}

/** The content offset of offset `rel` into the joined lines of `src`. */
function contentAt(parts: Part[], src: string[], rel: number): number {
	let c = 0;
	for (const [i, p] of parts.entries()) {
		const len = src[i]!.length;
		if (rel <= len || i === parts.length - 1) {
			c += Math.min(Math.max(0, rel - p.skip), p.text.length);
			break;
		}
		c += p.text.length + 1;
		rel -= len + 1;
	}
	return c;
}

/**
 * The lines of a block of kind `kind` written as kind `to`, and the map of an
 * offset into the old lines to one into the new. Null where the new text
 * would parse as another kind or as more than one block, since md.ts has no
 * escapes.
 */
function retype(
	src: string[],
	kind: BlockKind,
	to: BlockKind
): { out: string[]; at: (rel: number) => number } | null {
	const first = src[0] ?? '';
	let parts: Part[];
	let indent = '';
	if (LISTS.includes(kind)) {
		const prefix = listPrefix(first);
		indent = prefix.slice(0, prefix.length - prefix.trimStart().length);
		const rest = first.slice(prefix.length);
		const tm = TASK_RE.exec(rest);
		const skip = prefix.length + (tm ? rest.length - (tm[2] ?? '').length : 0);
		parts = [{ text: first.slice(skip), skip }];
	} else if (kind === 'quote') {
		parts = src.map((l) => {
			const t = QUOTE_RE.exec(l)?.[1] ?? l;
			return { text: t, skip: l.length - t.length };
		});
	} else if (kind !== 'p') {
		const t = HEADING_RE.exec(first)?.[2] ?? first;
		parts = [{ text: t, skip: first.length - t.length }];
	} else parts = src.map((l) => ({ text: l, skip: 0 }));

	const content = parts.map((p) => p.text).join('\n');
	let out: string[];
	let place: (c: number) => number;
	if (to === 'p' || to === 'quote') {
		const q = to === 'quote' ? '> ' : '';
		out = content.split('\n').map((l) => q + l);
		place = (c) => c + content.slice(0, c).split('\n').length * q.length;
	} else {
		const lead = (LISTS.includes(kind) && LISTS.includes(to) ? indent : '') + LEAD[to]!;
		out = [lead + content.replace(/\n/g, ' ')];
		place = (c) => lead.length + c;
	}
	const parsed = parseBlocksRaw(out.join('\n'));
	const own = parsed[0];
	if (parsed.length !== 1 || !own || kindOf(out.join('\n')) !== to) return null;
	if ('lend' in own && (own.line !== 0 || own.lend !== out.length - 1)) return null;
	return { out, at: (rel) => place(contentAt(parts, src, rel)) };
}

/**
 * A block of kind `to` becomes a paragraph. Returns null where the
 * new text would parse as another kind. `caret` and the result's `at` are
 * offsets past the first line's list marker, as the block editor counts them.
 */
export function setBlockKind(
	body: string,
	block: { line: number; lend: number },
	to: BlockKind,
	caret: number
): { body: string; line: number; at: number } | null {
	const lines = body.split('\n');
	const src = lines.slice(block.line, block.lend + 1);
	const kind = kindFor(src, to);
	if (kind === null || kind === 'other') return null;
	if (kind === to) {
		if (to === 'p') return null;
		to = 'p';
	}
	const r = retype(src, kind, to);
	if (!r) return null;
	const at = r.at(caret + listPrefix(src[0] ?? '').length) - listPrefix(r.out[0]!).length;
	lines.splice(block.line, src.length, ...r.out);
	const line =
		to === 'p' || to === 'quote' ? keepApart(lines, block.line, r.out.length) : block.line;
	return { body: lines.join('\n'), line, at };
}

/** A body after an edit to a selection, and the range to select in it. */
export interface Reselected {
	body: string;
	a: number;
	b: number;
}

interface RunBlock {
	line: number;
	lend: number;
	item: boolean;
	/** A table can't take a mark across its cells, or a kind. */
	table: boolean;
	from: number;
	src: string[];
}

/** The blocks of the blank-line run around source range `[a, b)`, each list
    item one block, and the indices of the first and last that it covers. */
function runOf(body: string, a: number, b: number) {
	const lines = body.split('\n');
	const starts: number[] = [];
	for (let i = 0, at = 0; i < lines.length; at += lines[i]!.length + 1, i++) starts.push(at);
	const lineAt = (p: number) => starts.findLastIndex((s) => s <= p);
	const [la, lb] = [lineAt(a), lineAt(b)];
	const [lo, hi] = runBounds(lines, la, lb);
	const blocks: RunBlock[] = [];
	const push = (line: number, lend: number, item: boolean, table = false) =>
		blocks.push({ line, lend, item, table, from: starts[line]!, src: lines.slice(line, lend + 1) });
	const items = (its: ListItem[]) => {
		for (const it of its) {
			push(lo + it.line, lo + it.line, true);
			items(it.children);
		}
	};
	for (const bl of parseBlocksRaw(lines.slice(lo, hi + 1).join('\n'))) {
		if (bl.kind === 'list') items(bl.items);
		else push(lo + bl.line, lo + bl.lend, false, bl.kind === 'table');
	}
	const first = blocks.findIndex((bl) => bl.lend >= la);
	const last = blocks.findLastIndex((bl) => bl.line <= lb);
	return { lines, blocks, first, last };
}

/** The marks that all of the text of `src[a, b)` has, or null where it has
    no text that a mark can take. */
function marksOver(src: string, a: number, b: number): Mark[] | null {
	if (kindOf(src) === null) return null;
	const lead = syntaxEnd(src);
	const t = src.slice(lead);
	let x = Math.max(0, a - lead);
	let y = Math.max(x, b - lead);
	while (x < y && isSpace(t[x])) x++;
	while (y > x && isSpace(t[y - 1])) y--;
	const all = spans(t).filter((s) => s.d > 0);
	const opens = (s: Span) => s.from <= x && x < s.from + s.d;
	const closes = (s: Span) => s.to - s.d < y && y <= s.to;
	for (let s = all.find(opens); s; s = all.find(opens)) x = s.from + s.d;
	for (let s = all.find(closes); s; s = all.find(closes)) y = s.to - s.d;
	return x < y ? marksAt(t, x, y) : null;
}

/** Each covered block that can take a mark, with its part of `[a, b)`. */
function markable(body: string, a: number, b: number) {
	const { blocks, first, last } = runOf(body, a, b);
	return blocks.slice(first, last + 1).flatMap((bl) => {
		const src = bl.src.join('\n');
		const ra = Math.max(0, a - bl.from);
		const rb = Math.min(src.length, b - bl.from);
		const marks = bl.table ? null : marksOver(src, ra, rb);
		return marks ? [{ bl, src, ra, rb, marks }] : [];
	});
}

export function selectionFormats(body: string, a: number, b: number): Formats {
	const parts = markable(body, a, b);
	const kinds = new Set(parts.map((p) => (p.bl.table ? 'other' : kindOf(p.src))));
	const marks = MARKS.filter((m) => parts.length > 0 && parts.every((p) => p.marks.includes(m)));
	const kind = kinds.size > 1 ? 'mixed' : ([...kinds][0] ?? null);
	return { marks, kind };
}

/** A block that can't take the mark is left unchanged. Null when nothing
    changes. */
export function markRange(body: string, a: number, b: number, mark: Mark): Reselected | null {
	const parts = markable(body, a, b);
	const dir: MarkDir = parts.every((p) => p.marks.includes(mark)) ? 'off' : 'on';
	const splices = parts.flatMap(({ bl, src, ra, rb }) => {
		const sp = markSplice(src, ra, rb, mark, dir);
		return sp ? [shift(sp, bl.from)] : [];
	});
	if (!splices.length) return null;
	let next = body;
	for (const sp of splices.toReversed()) next = applied(next, sp);
	const head = splices[0]!;
	const tail = splices.at(-1)!;
	const delta = (sp: Splice) => sp.insert.length - (sp.to - sp.from);
	const before = splices.slice(0, -1).reduce((n, sp) => n + delta(sp), 0);
	const na = head.from <= a ? Math.min(head.anchor, head.head) : a;
	const nb = tail.to >= b ? Math.max(tail.anchor, tail.head) + before : b + before + delta(tail);
	return { body: next, a: na, b: nb };
}

/**
 * Gives every block that `[a, b)` covers kind `to`, or makes them paragraphs
 * when all of them have it. Items next to items are one list; every other
 * block gets a blank line from its neighbors. Null when nothing changes.
 */
export function kindRange(body: string, a: number, b: number, to: BlockKind): Reselected | null {
	const { lines, blocks, first, last } = runOf(body, a, b);
	const covered = blocks.slice(first, last + 1).filter((bl) => !bl.table);
	const kinds = covered.map((bl) => kindOf(bl.src.join('\n')));
	const all =
		kinds.some((k) => k !== null && k !== 'other') &&
		kinds.every((k) => k === to || k === null || k === 'other');
	const target: BlockKind = all ? 'p' : to;
	const news = blocks.map((bl, i) => {
		const kind = i >= first && i <= last && !bl.table ? kindFor(bl.src, target) : null;
		return kind === null || kind === 'other' || kind === target
			? null
			: retype(bl.src, kind, target);
	});
	if (news.every((r) => r === null)) return null;
	const isItem = (i: number) => (news[i] ? LISTS.includes(target) : blocks[i]!.item);
	const out = lines.slice(0, blocks[0]!.line);
	let at = blocks[0]!.from;
	const put = (ls: string[]) => {
		for (const l of ls) at += l.length + 1;
		out.push(...ls);
	};
	let na = a;
	let nb = b;
	for (const [i, bl] of blocks.entries()) {
		if (i > 0) {
			let gap = lines.slice(blocks[i - 1]!.lend + 1, bl.line);
			if ((news[i - 1] || news[i]) && gap.every((l) => !l.trim())) {
				const list = isItem(i - 1) && isItem(i);
				if (list && !(blocks[i - 1]!.item && bl.item)) gap = [];
				else if (!list && !gap.length) gap = [''];
			}
			put(gap);
		}
		const r = news[i];
		const map = (p: number) => at + (r ? r.at(Math.max(0, p - bl.from)) : p - bl.from);
		if (i === first) na = map(a);
		if (i === last) nb = map(b);
		put(r ? r.out : bl.src);
	}
	out.push(...lines.slice(blocks.at(-1)!.lend + 1));
	return { body: out.join('\n'), a: na, b: nb };
}
