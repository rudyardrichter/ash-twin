// The parser doesn't support backslash escapes.
//
// `x` strikes a whole line, so a styled span must not unlink the links inside it.

import { imageLine } from '$lib/blobs/name';

export type Inline =
	// A newline in a paragraph's or a quote's text ends a source line. With
	// the Line breaks setting off, pass the tokens through softBreaks. No
	// other kind's text contains one.
	| { kind: 'text'; text: string }
	| { kind: 'code'; text: string }
	| { kind: 'strong'; children: Inline[] }
	| { kind: 'em'; children: Inline[] }
	| { kind: 'del'; children: Inline[] }
	// `text`, when set, is shown instead of `title`: the alias of
	// `[[Title|alias]]`, or this line's slice of a link that kp-layout split.
	// `cont` marks the later slices, so link enumeration counts the link once.
	| { kind: 'link'; title: string; text?: string; cont?: boolean }
	| { kind: 'extlink'; text: string; href: string; cont?: boolean }
	| { kind: 'fnref'; label: string };

export type SpanKind = Extract<Inline, { children: Inline[] }>['kind'];

export type LeafInline = Exclude<Inline, { children: Inline[] }>;

export type TableAlign = 'left' | 'center' | 'right';

export interface ListItem {
	// `line` if the item has children, else null
	foldLine: number | null;
	line: number;
	// whether a task item is checked; null for other items
	todo: boolean | null;
	ord: number | null;
	// the ordered marker as typed (`1.`, `2)`, `01.`); null for bullets
	mark: string | null;
	inline: Inline[];
	children: ListItem[];
}

export type Block =
	| { kind: 'p'; line: number; lend: number; inline: Inline[] }
	| { kind: 'list'; items: ListItem[] }
	| {
			kind: 'image';
			line: number;
			lend: number;
			name: string;
			alt: string;
			hash: string;
			w: number;
			h: number;
	  }
	| { kind: 'h'; level: number; line: number; lend: number; inline: Inline[] }
	| { kind: 'quote'; line: number; lend: number; inline: Inline[] }
	// `num` marks a column of figures, which the ledger style sets in mono.
	// `inline` is every cell's tokens in document order, for `firstLink` and
	// `wikilinkTitles`; nothing renders from it.
	| {
			kind: 'table';
			line: number;
			lend: number;
			align: (TableAlign | null)[];
			num: boolean[];
			head: Inline[][];
			rows: Inline[][][];
			inline: Inline[];
	  }
	| { kind: 'codeblock'; line: number; lend: number; lang: string; text: string }
	| { kind: 'hr'; line: number; lend: number }
	| { kind: 'fndef'; label: string; line: number; lend: number; inline: Inline[] };

/** The editor and parseBlocks both read the checkbox grammar from here. */
export const TASK_RE = /^\[([ xX])\](?: (.*))?$/;

export function emptyBox(text: string): boolean {
	const m = text.match(TASK_RE);
	return !!m && !m[2]?.trim();
}

// The leaf regexes are sticky; set lastIndex right before every exec, since
// `parseInline` recurses between uses. A wikilink target may contain `[` but
// not `[[`, so an unclosed `[[` ends at the next one and the link after it
// still parses.
const WIKI_RE = /\[\[(?:[^[\]]|\[(?!\[))+\]\]/y;
const FNREF_RE = /\[\^([^\]\s]+)\](?!:)/y;
// Only http(s) targets link, so `javascript:` and `data:` stay text.
const MDLINK_RE = /\[([^\][]+)\]\((https?:\/\/[^)\s]+)\)/y;
const URL_RE = /https?:\/\/[^\s<>`]+/y;
const BRACKET_RES = [WIKI_RE, FNREF_RE, MDLINK_RE];

type Match = { node: Inline; end: number };

function trimUrl(url: string): string {
	let bal = 0;
	for (const ch of url) {
		if (ch === '(') bal++;
		else if (ch === ')') bal--;
	}
	let end = url.length;
	while (end > 0) {
		const c = url[end - 1]!;
		if ('.,;:!?\'"'.includes(c)) end--;
		else if (c === ')' && bal < 0) {
			end--;
			bal++;
		} else break;
	}
	return url.slice(0, end);
}

/**
 * Index just past the complete bracketed run at `i` (`s[i]` is `[`), or `i`
 * when the bracket opens nothing: `arr[i`, `[[unclosed`, `[a[b]`.
 *
 * A styled span skips a bracketed run whole, so the `**` in `[[A**B]]` can't
 * close it.
 */
function bracketEnd(s: string, i: number): number {
	if (s[i + 1] === '[') {
		WIKI_RE.lastIndex = i;
		return WIKI_RE.test(s) ? WIKI_RE.lastIndex : i;
	}
	const close = s.indexOf(']', i + 1);
	const nested = s.indexOf('[', i + 1);
	if (close === -1 || (nested !== -1 && nested < close)) return i;
	if (s[close + 1] !== '(') return close + 1;
	const paren = s.indexOf(')', close + 2);
	if (paren === -1 || /\s/.test(s.slice(close + 2, paren))) return close + 1;
	return paren + 1;
}

/**
 * A lone `delim[0]` that doesn't start the closer ends the search, so
 * `**a * b**` stays literal.
 */
function findCloser(s: string, from: number, delim: string): number {
	for (let i = from; i < s.length; i = atomEnd(s, i)) {
		if (s[i] === delim[0]) return s.startsWith(delim, i) ? i : -1;
	}
	return -1;
}

/** A bare URL isn't an atom, so `*See https://ex.com/a*b now*` closes the
    em inside the URL. */
function atomEnd(s: string, i: number): number {
	if (s[i] === '[') return Math.max(bracketEnd(s, i), i + 1);
	const close = s[i] === '`' ? s.indexOf('`', i + 1) : -1;
	return close > i + 1 ? close + 1 : i + 1;
}

function span(s: string, i: number, delim: string, kind: SpanKind): Match | null {
	const from = i + delim.length;
	const em = delim.length === 1;
	if (em && /\s/.test(s[from] ?? ' ')) return null;
	const close = findCloser(s, from, delim);
	if (close === -1 || close === from) return null;
	if (em && (/\s/.test(s[close - 1]!) || (delim === '_' && /\w/.test(s[close + 1] ?? ''))))
		return null;
	return { node: { kind, children: parseInline(s.slice(from, close)) }, end: close + delim.length };
}

function styled(s: string, i: number): Match | null {
	const c = s[i]!;
	const doubled = s[i + 1] === c;
	if (c === '~') return doubled ? span(s, i, '~~', 'del') : null;
	if (doubled) return span(s, i, c + c, 'strong');
	if (c === '_' && /\w/.test(s[i - 1] ?? '')) return null;
	return span(s, i, c, 'em');
}

const joined = (s: string) => s.replaceAll('\n', ' ');

/** An unpiped `[[ A ]]` is taken verbatim, since trimming it would move the
    anchors of existing links. */
function wikilink(span: string, end: number): Match | null {
	const inner = joined(span.slice(2, -2));
	const bar = inner.indexOf('|');
	if (bar === -1) return { node: { kind: 'link', title: inner }, end };
	const title = inner.slice(0, bar).trim();
	const alias = inner.slice(bar + 1).trim();
	if (!title) return null;
	return { node: alias ? { kind: 'link', title, text: alias } : { kind: 'link', title }, end };
}

/** FNREF_RE must be before MDLINK_RE in BRACKET_RES, or `[^1](https://e.com)`
    parses as a link. */
function bracketToken(s: string, i: number): Match | null {
	for (const re of BRACKET_RES) {
		re.lastIndex = i;
		const m = re.exec(s);
		if (!m) continue;
		const end = i + m[0].length;
		if (re === WIKI_RE) return wikilink(m[0], end);
		if (re === FNREF_RE) return { node: { kind: 'fnref', label: m[1]! }, end };
		return { node: { kind: 'extlink', text: joined(m[1]!), href: m[2]! }, end };
	}
	return null;
}

export function matchAt(s: string, i: number): Match | null {
	switch (s[i]!) {
		case '`': {
			const close = s.indexOf('`', i + 1);
			return close > i + 1
				? { node: { kind: 'code', text: joined(s.slice(i + 1, close)) }, end: close + 1 }
				: null;
		}
		case '*':
		case '_':
		case '~':
			return styled(s, i);
		case '[':
			return bracketToken(s, i);
		case 'h': {
			URL_RE.lastIndex = i;
			const m = URL_RE.exec(s);
			if (!m) return null;
			const href = trimUrl(m[0]);
			return { node: { kind: 'extlink', text: href, href }, end: i + href.length };
		}
		default:
			return null;
	}
}

export function parseInline(s: string): Inline[] {
	const out: Inline[] = [];
	let last = 0;
	let i = 0;
	while (i < s.length) {
		const m = matchAt(s, i);
		if (!m) {
			i++;
			continue;
		}
		if (i > last) out.push({ kind: 'text', text: s.slice(last, i) });
		out.push(m.node);
		i = last = m.end;
	}
	if (last < s.length) out.push({ kind: 'text', text: s.slice(last) });
	return out;
}

export function shownText(nodes: Inline[]): string {
	let text = '';
	for (const n of nodes) {
		if ('children' in n) text += shownText(n.children);
		else if (n.kind === 'link') text += n.text ?? n.title;
		else if (n.kind !== 'fnref') text += n.text;
	}
	return text;
}

const softened = new WeakMap<Inline[], Inline[]>();
const SOFT_NL = /(?<! {2})\n/g;

/** Returns the same array for the same input, since `kpLayout` caches by
    array. */
export function softBreaks(inline: Inline[]): Inline[] {
	let out = softened.get(inline);
	if (out) return out;
	const mapped = inline.map((t): Inline => {
		if (t.kind === 'text') {
			const text = t.text.replace(SOFT_NL, ' ');
			return text === t.text ? t : { kind: 'text', text };
		}
		if (t.kind !== 'strong' && t.kind !== 'em' && t.kind !== 'del') return t;
		const children = softBreaks(t.children);
		return children === t.children ? t : { kind: t.kind, children };
	});
	out = mapped.every((t, i) => t === inline[i]) ? inline : mapped;
	softened.set(inline, out);
	return out;
}

/** Whether `before`, the text before a caret on its line, leaves a code
    span open. Unlike the parser, this reads a span not yet closed as code. */
export function oddTicks(before: string): boolean {
	let n = 0;
	for (let i = 0; i < before.length; i++) if (before[i] === '`') n++;
	return n % 2 === 1;
}

const LIST_RE = /^(\s*)(?:([-*+])|(\d+)[.)]) (.*)$/;
export const FENCE_RE = /^(`{3,})([^`\s]*)\s*$/;
export const FENCE_CLOSE_RE = /^(`{3,})\s*$/;
export const HEADING_RE = /^(#{1,6}) +(.*)$/;
export const HR_RE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
export const QUOTE_RE = /^ {0,3}> ?(.*)$/;
export const FNDEF_RE = /^\[\^([^\]\s]+)\]: ?(.*)$/;
const DELIM_CELL_RE = /^:?-+:?$/;
// Narrow, since a false positive right-aligns a column of prose.
const NUMERIC_RE = /^[+-]?\d[\d,]*(?:\.\d+)?%?$/;

/** A pipe can't be escaped, so a `|` inside a code span still ends its
    cell. */
function cells(row: string): string[] {
	let s = row.trim();
	if (s.startsWith('|')) s = s.slice(1);
	if (s.endsWith('|')) s = s.slice(0, -1);
	return s.split('|').map((c) => c.trim());
}

/** The `|---|:--:|` row's per-column alignment, or null if it isn't one. */
function delimiters(row: string | undefined): (TableAlign | null)[] | null {
	if (!row?.includes('-')) return null;
	const cs = cells(row);
	if (!cs.every((c) => DELIM_CELL_RE.test(c))) return null;
	return cs.map((c) => {
		const left = c.startsWith(':');
		const right = c.endsWith(':');
		if (left && right) return 'center';
		if (right) return 'right';
		return left ? 'left' : null;
	});
}

export const isTableHead = (line: string, next: string | undefined) =>
	tableHead(line, next) !== null;

function tableHead(line: string, next: string | undefined): (TableAlign | null)[] | null {
	if (!line.includes('|')) return null;
	const align = delimiters(next);
	return align?.length === cells(line).length ? align : null;
}

export const isListLine = (s: string) => LIST_RE.test(s);

/** Must equal the editor's indentUnit ($lib/app/editor), so Tab in insert
    mode and `>>` in reader mode move an item by the same amount. */
export const LIST_INDENT = '  ';

export function listDepth(line: string): number | null {
	const m = line.match(LIST_RE);
	return m ? Math.floor(m[1]!.length / LIST_INDENT.length) : null;
}

const ROMAN: [number, string][] = [
	[1000, 'm'],
	[900, 'cm'],
	[500, 'd'],
	[400, 'cd'],
	[100, 'c'],
	[90, 'xc'],
	[50, 'l'],
	[40, 'xl'],
	[10, 'x'],
	[9, 'ix'],
	[5, 'v'],
	[4, 'iv'],
	[1, 'i']
];

export function ordLabel(mark: string, depth: number): string {
	const ord = parseInt(mark, 10);
	const style = depth % 3;
	if (style === 0 || ord < 1 || (style === 2 && ord > 3999)) return mark;
	return (style === 1 ? letters(ord) : roman(ord)) + mark.slice(-1);
}

/** a..z, then aa, ab: the spreadsheet-column count. */
function letters(n: number): string {
	let out = '';
	for (; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(97 + ((n - 1) % 26)) + out;
	return out;
}

function roman(n: number): string {
	let out = '';
	for (const [value, numeral] of ROMAN) for (; n >= value; n -= value) out += numeral;
	return out;
}

export function listPrefix(line: string): string {
	const m = line.match(LIST_RE);
	return m ? line.slice(0, line.length - m[4]!.length) : '';
}

// A new block kind's first character must be in this set, or it can't
// interrupt a paragraph.
const BLOCK_START_GATE = /^[\s\-*+0-9`#>[_!|]/;

/** Whether this line interrupts a paragraph or a table body by starting
    another block. A bare `a | b` table header fails BLOCK_START_GATE, so it
    can't interrupt a paragraph and requires a blank line above it. */
export function startsBlock(line: string, next?: string): boolean {
	if (!BLOCK_START_GATE.test(line)) return false;
	if (tableHead(line, next)) return true;
	const lm = line.match(LIST_RE);
	// As in CommonMark, only a `1.` or `1)` marker can interrupt a paragraph,
	// so a wrapped line starting `1984.` stays prose
	if (lm) return !lm[3] || lm[3] === '1';
	return (
		FENCE_RE.test(line) ||
		HEADING_RE.test(line) ||
		HR_RE.test(line) ||
		QUOTE_RE.test(line) ||
		FNDEF_RE.test(line) ||
		imageLine(line) !== null
	);
}

// `kpLayout` caches lines by inline array, so returning the same blocks for
// the same source lets it reuse them.
const memo = new Map<string, Block[]>();
const MEMO_KEPT = 16;

export function parseBlocks(md: string): Block[] {
	const blocks = memo.get(md) ?? parseBlocksRaw(md);
	memo.delete(md);
	memo.set(md, blocks);
	if (memo.size > MEMO_KEPT) memo.delete(memo.keys().next().value!);
	return blocks;
}

/** The run of lines around `[a, b]` that blank lines outside a fence bound.
    No block crosses such a line. */
export function runBounds(lines: string[], a: number, b: number): [number, number] {
	let fence = 0;
	let start = 0;
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i]!;
		if (!fence && !l.trim()) {
			if (i < a) start = i + 1;
			else if (i > b) return [start, i - 1];
			continue;
		}
		const close = FENCE_CLOSE_RE.exec(l)?.[1]?.length ?? 0;
		if (fence && close >= fence) fence = 0;
		else if (!fence) fence = FENCE_RE.exec(l)?.[1]?.length ?? 0;
	}
	return [start, lines.length - 1];
}

/** Use this where a parse must not evict the cached parses. */
export function parseBlocksRaw(md: string): Block[] {
	const lines = md.split('\n');
	const blocks: Block[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		if (!line.trim()) {
			i++;
			continue;
		}
		const fence = line.match(FENCE_RE);
		if (fence) {
			const start = i++;
			const body: string[] = [];
			const closes = (l: string) => {
				const c = l.match(FENCE_CLOSE_RE);
				return c !== null && c[1]!.length >= fence[1]!.length;
			};
			while (i < lines.length && !closes(lines[i]!)) body.push(lines[i++]!);
			const lend = i < lines.length ? i++ : i - 1;
			blocks.push({ kind: 'codeblock', line: start, lend, lang: fence[2]!, text: body.join('\n') });
			continue;
		}
		const fndef = line.match(FNDEF_RE);
		if (fndef) {
			blocks.push({
				kind: 'fndef',
				label: fndef[1]!,
				line: i,
				lend: i,
				inline: parseInline(fndef[2]!)
			});
			i++;
			continue;
		}
		const img = imageLine(line);
		if (img) {
			const { name, alt, hash, w, h } = img;
			blocks.push({ kind: 'image', line: i, lend: i, name, alt, hash, w, h });
			i++;
			continue;
		}
		if (HR_RE.test(line)) {
			blocks.push({ kind: 'hr', line: i, lend: i });
			i++;
			continue;
		}
		const h = line.match(HEADING_RE);
		if (h) {
			blocks.push({ kind: 'h', level: h[1]!.length, line: i, lend: i, inline: parseInline(h[2]!) });
			i++;
			continue;
		}
		if (QUOTE_RE.test(line)) {
			const start = i;
			const body: string[] = [];
			while (i < lines.length) {
				const qm = lines[i]!.match(QUOTE_RE);
				if (!qm) break;
				if (qm[1]!.trim()) body.push(qm[1]!);
				i++;
			}
			blocks.push({
				kind: 'quote',
				line: start,
				lend: i - 1,
				inline: parseInline(body.join('\n'))
			});
			continue;
		}
		if (LIST_RE.test(line)) {
			const items: { depth: number; node: ListItem }[] = [];
			while (i < lines.length) {
				const lm = lines[i]!.match(LIST_RE);
				if (!lm) break;
				const tm = lm[4]!.match(TASK_RE);
				items.push({
					depth: Math.floor(lm[1]!.length / LIST_INDENT.length),
					node: {
						foldLine: null,
						line: i,
						todo: tm ? tm[1] !== ' ' : null,
						ord: lm[3] ? parseInt(lm[3], 10) : null,
						mark: lm[3] ? lm[0].slice(lm[1]!.length, lm[1]!.length + lm[3].length + 1) : null,
						inline: parseInline(tm ? (tm[2] ?? '') : lm[4]!),
						children: []
					}
				});
				i++;
			}
			const root: ListItem = {
				foldLine: null,
				line: -1,
				todo: null,
				ord: null,
				mark: null,
				inline: [],
				children: []
			};
			const stack: ListItem[] = [root];
			for (const it of items) {
				while (stack.length > it.depth + 1) stack.pop();
				// a skipped level repeats the deepest open item, which becomes the
				// parent (as in CommonMark), so the stack stays indexed by depth
				while (stack.length < it.depth + 1) stack.push(stack.at(-1)!);
				stack.at(-1)!.children.push(it.node);
				stack.push(it.node);
			}
			// a fold's id is its source line, not a document-order counter, so an
			// edit above it shifts it predictably (app/folds.ts) instead of moving
			// a pane's closed folds onto other items
			const assignFoldLines = (nodes: ListItem[]) => {
				for (const n of nodes) {
					if (n.children.length) {
						n.foldLine = n.line;
						assignFoldLines(n.children);
					}
				}
			};
			assignFoldLines(root.children);
			blocks.push({ kind: 'list', items: root.children });
			continue;
		}
		// After the list branch, so `- a | b` over a delimiter row reads as a
		// list item, not as a table header.
		const delim = tableHead(line, lines[i + 1]);
		if (delim) {
			const start = i;
			const head = cells(line).map((c) => parseInline(c));
			i += 2;
			const body: string[][] = [];
			while (
				i < lines.length &&
				lines[i]!.trim() &&
				lines[i]!.includes('|') &&
				!startsBlock(lines[i]!, lines[i + 1])
			) {
				const row = cells(lines[i]!).slice(0, head.length);
				while (row.length < head.length) row.push('');
				body.push(row);
				i++;
			}
			const num = head.map((_, c) => {
				const vals = body.map((r) => r[c]!).filter((v) => v !== '');
				return vals.length > 0 && vals.every((v) => NUMERIC_RE.test(v));
			});
			const rows = body.map((r) => r.map((c) => parseInline(c)));
			blocks.push({
				kind: 'table',
				line: start,
				lend: i - 1,
				align: delim.map((a, c) => a ?? (num[c] ? 'right' : null)),
				num,
				head,
				rows,
				inline: [...head.flat(), ...rows.flat(2)]
			});
			continue;
		}
		const pStart = i;
		const para: string[] = [];
		while (i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!, lines[i + 1])) {
			para.push(lines[i]!);
			i++;
		}
		blocks.push({ kind: 'p', line: pStart, lend: i - 1, inline: parseInline(para.join('\n')) });
	}
	return blocks;
}

export interface CursorTarget {
	line: number;
	// last source line of the block's text, without a list item's children
	lend: number;
	inline: Inline[];
	foldLine: number | null;
	// 0 for blocks other than lists, and for top-level items
	depth: number;
}

export function cursorTargets(
	blocks: Block[],
	isClosed: (foldLine: number) => boolean
): CursorTarget[] {
	const out: CursorTarget[] = [];
	const walkItems = (items: ListItem[], depth: number) => {
		for (const it of items) {
			out.push({ line: it.line, lend: it.line, inline: it.inline, foldLine: it.foldLine, depth });
			if (it.children.length && it.foldLine !== null && !isClosed(it.foldLine))
				walkItems(it.children, depth + 1);
		}
	};
	for (const b of blocks) {
		if (b.kind === 'list') walkItems(b.items, 0);
		else
			out.push({
				line: b.line,
				lend: b.lend,
				inline: 'inline' in b ? b.inline : [],
				foldLine: null,
				depth: 0
			});
	}
	return out;
}

export type FollowTarget = Extract<Inline, { kind: 'link' | 'extlink' }>;

export function firstLink(inline: Inline[]): FollowTarget | undefined {
	for (const t of inline) {
		if (t.kind === 'link' || t.kind === 'extlink') return t;
		// listed by name, not `'children' in t`, so a new kind with `children`
		// has to opt in
		if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del') {
			const nested = firstLink(t.children);
			if (nested !== undefined) return nested;
		}
	}
	return undefined;
}

/** Must match the server's scan in `core/src/links.rs`; `wikilink-fixtures.json`
    is the contract both run against. */
export function wikilinkTitles(md: string): string[] {
	const out: string[] = [];
	const walk = (inline: Inline[]) => {
		for (const t of inline) {
			if (t.kind === 'link') out.push(t.title);
			else if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del') walk(t.children);
		}
	};
	const walkItems = (items: ListItem[]) => {
		for (const it of items) {
			walk(it.inline);
			walkItems(it.children);
		}
	};
	for (const b of parseBlocksRaw(md)) {
		if (b.kind === 'list') walkItems(b.items);
		else if ('inline' in b) walk(b.inline);
	}
	return out;
}

function walkFoldLines(items: ListItem[], out: number[]) {
	for (const it of items) {
		if (it.foldLine !== null) out.push(it.foldLine);
		walkFoldLines(it.children, out);
	}
}

export function itemPath(blocks: Block[], line: number): ListItem[] | null {
	const path: ListItem[] = [];
	const find = (items: ListItem[]): boolean => {
		for (const it of items) {
			path.push(it);
			if (it.line === line || find(it.children)) return true;
			path.pop();
		}
		return false;
	};
	for (const b of blocks) if (b.kind === 'list' && find(b.items)) return path;
	return null;
}

export function subtreeFoldLines(blocks: Block[], line: number): number[] {
	const out: number[] = [];
	const it = itemPath(blocks, line)?.at(-1);
	if (it) walkFoldLines([it], out);
	return out;
}

export function subtreeLastLine(blocks: Block[], line: number): number {
	const lastOf = (it: ListItem): number =>
		it.children.length ? lastOf(it.children.at(-1)!) : it.line;
	const it = itemPath(blocks, line)?.at(-1);
	return it ? lastOf(it) : line;
}

export function foldableAncestor(blocks: Block[], line: number): number | null {
	return itemPath(blocks, line)?.at(-2)?.foldLine ?? null;
}

export interface FoldCounts {
	descendants: number;
	done: number;
	tasks: number;
}

export function foldCounts(items: ListItem[]): FoldCounts {
	const out: FoldCounts = { descendants: 0, done: 0, tasks: 0 };
	for (const it of items) {
		out.descendants++;
		if (it.todo !== null) {
			out.tasks++;
			if (it.todo) out.done++;
		}
		const sub = foldCounts(it.children);
		out.descendants += sub.descendants;
		out.done += sub.done;
		out.tasks += sub.tasks;
	}
	return out;
}

export function allFoldLines(blocks: Block[]): number[] {
	const out: number[] = [];
	for (const b of blocks) if (b.kind === 'list') walkFoldLines(b.items, out);
	return out;
}
