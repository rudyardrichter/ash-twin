// Only reads the blocks between the blank lines around the two ends, never
// the whole note.

import { removeItem, subtreeEnd } from './edit';
import {
	FENCE_CLOSE_RE,
	FENCE_RE,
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

export interface Removal {
	body: string;
	/** A source offset into `body`. */
	caret: number;
}

/** An inline construct of a block's content, with content offsets. `[bf, bt)`
    is the text it draws; `open` and `close` are what a cut writes around a
    kept part of that text. */
interface Node {
	kind: 'mark' | 'code' | 'link' | 'url' | 'ref';
	from: number;
	to: number;
	bf: number;
	bt: number;
	open: string;
	close: string;
	tag: string;
	kids: Node[];
}

interface Unit {
	c: string;
	at: number;
	tags: string;
}

/** A block, or one list item, with its content: the text without line
    markers, and the source line of each line of that text. */
interface Piece {
	kind: string;
	line: number;
	lend: number;
	item: boolean;
	joins: boolean;
	rows: number[];
	marks: string[];
	text: string;
	code: { open: string; close: string | null } | null;
	src: string;
}

const MARK_TAG = { strong: 's', em: 'e', del: 'd' } as const;
const isBlank = (s: string | undefined) => s !== undefined && !s.trim();
const nonBlank = (s: string | undefined) => s !== undefined && !!s.trim();
const hasText = (us: Unit[], a: number, b: number) =>
	us.some((u) => u.at >= a && u.at < b && /\S/.test(u.c));

function shownSpan(s: string, i: number, end: number): [number, number] {
	const inner = s.slice(i + 2, end - 2);
	const bar = inner.indexOf('|');
	if (bar < 0) return [i + 2, end - 2];
	const alias = inner.slice(bar + 1);
	const part = alias.trim() ? alias : inner.slice(0, bar);
	const at = i + 2 + (alias.trim() ? bar + 1 : 0) + part.length - part.trimStart().length;
	return [at, at + part.trim().length];
}

function scan(s: string, base = 0): Node[] {
	const out: Node[] = [];
	for (let i = 0; i < s.length;) {
		const m = matchAt(s, i);
		if (!m) {
			i++;
			continue;
		}
		const n = m.node;
		const from = base + i;
		const to = base + m.end;
		const leaf = (kind: Node['kind'], bf: number, bt: number, open = '', close = '', tag = '') =>
			out.push({ kind, from, to, bf, bt, open, close, tag, kids: [] });
		if (n.kind === 'strong' || n.kind === 'em' || n.kind === 'del') {
			const d = n.kind === 'em' ? 1 : 2;
			const delim = s.slice(i, i + d);
			const kids = scan(s.slice(i + d, m.end - d), from + d);
			out.push({
				kind: 'mark',
				from,
				to,
				bf: from + d,
				bt: to - d,
				open: delim,
				close: delim,
				tag: MARK_TAG[n.kind],
				kids
			});
		} else if (n.kind === 'code') leaf('code', from + 1, to - 1, '`', '`', 'c');
		else if (n.kind === 'link') {
			const [bf, bt] = shownSpan(s, i, m.end);
			leaf('link', base + bf, base + bt, `[[${n.title}|`, ']]', `w:${n.title}`);
		} else if (n.kind === 'extlink' && s[i] === '[')
			leaf('link', from + 1, from + 1 + n.text.length, '[', `](${n.href})`, `u:${n.href}`);
		else if (n.kind === 'extlink') leaf('url', from, to);
		else if (n.kind === 'fnref') leaf('ref', from, to, '', '', n.label);
		i = m.end;
	}
	return out;
}

const tagKey = (tags: string[]) => [...new Set(tags)].sort().join('\u0001');

function walk(s: string, nodes: Node[], lo: number, hi: number, tags: string[], out: Unit[]) {
	let p = lo;
	const plain = (to: number, t: string[]) => {
		const key = tagKey(t);
		for (; p < to; p++) out.push({ c: s[p]!, at: p, tags: key });
	};
	for (const n of nodes) {
		plain(n.from, tags);
		if (n.kind === 'mark') walk(s, n.kids, n.bf, n.bt, [...tags, n.tag], out);
		else if (n.kind === 'ref') out.push({ c: `^${n.tag}`, at: n.from, tags: tagKey(tags) });
		else {
			p = n.bf;
			plain(n.bt, n.kind === 'url' ? tags : [...tags, n.tag]);
		}
		p = n.to;
	}
	plain(hi, tags);
}

function unitsOf(piece: Piece): Unit[] {
	const s = piece.text;
	if (piece.code) return [...s].map((c, at) => ({ c, at, tags: '' }));
	const out: Unit[] = [];
	walk(s, scan(s), 0, s.length, [], out);
	return out;
}

/** Whitespace draws as one space between words and nothing at a block's
    edges, whatever its marks. */
function sig(us: Unit[]): string {
	let out = '';
	let gap = false;
	for (const u of us) {
		if (/^\s$/.test(u.c)) {
			gap = true;
			continue;
		}
		if (gap && out) out += ' ';
		gap = false;
		out += `${u.c}\u0002${u.tags}\u0003`;
	}
	return out;
}

const stopSig = (p: Piece, us: Unit[]) =>
	p.kind === 'table' || p.kind === 'image' || p.kind === 'hr'
		? `${p.kind}#${p.src}`
		: `${p.kind}#${sig(us)}`;

function piece(lines: string[], kind: string, line: number, lend: number): Piece {
	const own = lines.slice(line, lend + 1);
	const base = {
		kind,
		line,
		lend,
		item: false,
		joins: true,
		rows: [line],
		code: null,
		src: own.join('\n')
	};
	const one = (text: string) => ({
		...base,
		marks: [own[0]!.slice(0, own[0]!.length - text.length)],
		text
	});
	if (kind === 'p')
		return { ...base, rows: own.map((_, i) => line + i), marks: own.map(() => ''), text: base.src };
	if (kind === 'quote') {
		const texts = own.map((l) => QUOTE_RE.exec(l)?.[1] ?? l);
		return {
			...base,
			rows: own.map((_, i) => line + i),
			marks: own.map((l, i) => l.slice(0, l.length - texts[i]!.length)),
			text: texts.join('\n')
		};
	}
	if (/^h\d$/.test(kind)) return one(HEADING_RE.exec(own[0]!)?.[2] ?? '');
	if (kind === 'fndef') return one(FNDEF_RE.exec(own[0]!)?.[2] ?? '');
	if (kind.startsWith('item')) {
		const rest = own[0]!.slice(listPrefix(own[0]!).length);
		const tm = TASK_RE.exec(rest);
		return { ...one(tm ? (tm[2] ?? '') : rest), item: true };
	}
	if (kind === 'code') {
		const fence = FENCE_RE.exec(own[0]!)?.[1] ?? '```';
		const shut =
			own.length > 1 && (FENCE_CLOSE_RE.exec(own.at(-1)!)?.[1]?.length ?? 0) >= fence.length;
		const body = own.slice(1, shut ? -1 : undefined);
		return {
			...base,
			joins: false,
			rows: body.map((_, i) => line + 1 + i),
			marks: body.map(() => ''),
			text: body.join('\n'),
			code: { open: own[0]!, close: shut ? own.at(-1)! : null }
		};
	}
	return { ...base, joins: false, rows: [], marks: [], text: '' };
}

/** The blocks of `lines[lo..hi]`, each list item one piece, in line order. */
function pieces(lines: string[], lo: number, hi: number): Piece[] {
	const out: Piece[] = [];
	const items = (its: ListItem[]) => {
		for (const it of its) {
			const kind = `item:${it.todo}:${it.ord !== null}`;
			out.push(piece(lines, kind, lo + it.line, lo + it.line));
			items(it.children);
		}
	};
	for (const b of parseBlocksRaw(lines.slice(lo, hi + 1).join('\n'))) {
		if (b.kind === 'list') items(b.items);
		else {
			const kind = b.kind === 'h' ? `h${b.level}` : b.kind === 'codeblock' ? 'code' : b.kind;
			out.push(piece(lines, kind, lo + b.line, lo + b.lend));
		}
	}
	return out;
}

const stops = (lines: string[], lo: number, hi: number) =>
	pieces(lines, lo, hi).map((p) => stopSig(p, unitsOf(p)));

/** The content offset of source offset `at`. An offset in a line marker is
    the start of that line's content. */
function contentAt(p: Piece, starts: number[], lines: string[], at: number): number {
	let acc = 0;
	for (const [k, row] of p.rows.entries()) {
		const len = lines[row]!.length - p.marks[k]!.length;
		if (at <= starts[row]! + lines[row]!.length) {
			if (at < starts[row]!) return acc;
			return acc + Math.max(0, Math.min(len, at - starts[row]! - p.marks[k]!.length));
		}
		acc += len + 1;
	}
	return p.text.length;
}

function framesAt(nodes: Node[], at: number, start: boolean): { at: number; frames: Node[] } {
	const frames: Node[] = [];
	for (let list = nodes; ;) {
		const n = list.find((n) => n.from < at && at < n.to);
		if (!n || n.kind === 'url') break;
		if (n.kind === 'ref') return { at: start ? n.from : n.to, frames };
		if (at < n.bf) return { at: n.from, frames };
		if (at > n.bt) return { at: n.to, frames };
		frames.push(n);
		list = n.kids;
	}
	return { at, frames };
}

const frameId = (n: Node) => n.open + n.close + n.tag;

interface Ctx {
	lines: string[];
	cs: number;
	ce: number;
	all: Piece[];
	first: Piece;
	last: Piece;
	ai: number;
	bi: number;
	A: Node[];
	B: Node[];
	n1: Node[];
	n2: Node[];
	u1: Unit[];
	u2: Unit[];
	insert: string;
	hidden: Set<number>;
}

function read(
	body: string,
	from: number,
	to: number,
	insert: string,
	closed: readonly number[]
): Ctx | null {
	const lines = body.split('\n');
	const starts = [0];
	for (const l of lines) starts.push(starts.at(-1)! + l.length + 1);
	const lineOf = (at: number) => {
		let lo = 0;
		let hi = lines.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid]! <= at) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	};
	const fl = lineOf(from);
	const tl = lineOf(to);
	const [cs, ce] = runBounds(lines, fl, tl);
	const all = pieces(lines, cs, ce);
	const first = all.find((p) => p.line <= fl && fl <= p.lend);
	const last = all.find((p) => p.line <= tl && tl <= p.lend);
	if (!first || !last || first.kind === 'table' || last.kind === 'table') return null;
	const voidEnd = (p: Piece, at: number, edge: number) => !p.joins && !p.code && at !== edge;
	if (voidEnd(first, from, starts[first.line]!)) return null;
	if (voidEnd(last, to, starts[last.line]! + lines[last.line]!.length)) return null;
	const hidden = new Set<number>();
	for (const f of closed)
		if (f >= first.line && f < last.line)
			for (let j = f + 1; j <= subtreeEnd(lines, f); j++) hidden.add(j);
	if (hidden.has(fl) || hidden.has(tl)) return null;
	const u1 = unitsOf(first);
	const u2 = first === last ? u1 : unitsOf(last);
	const nodes1 = first.code ? [] : scan(first.text);
	const nodes2 = first === last ? nodes1 : last.code ? [] : scan(last.text);
	const a = framesAt(nodes1, contentAt(first, starts, lines, from), true);
	const b = framesAt(nodes2, contentAt(last, starts, lines, to), false);
	if (first === last && a.at > b.at) return null;
	return {
		lines,
		cs,
		ce,
		all,
		first,
		last,
		ai: a.at,
		bi: b.at,
		A: a.frames,
		B: b.frames,
		n1: nodes1,
		n2: nodes2,
		u1,
		u2,
		insert,
		hidden
	};
}

const urlsIn = (nodes: Node[]): Node[] =>
	nodes.flatMap((n) => (n.kind === 'url' ? [n] : n.kind === 'mark' ? urlsIn(n.kids) : []));
const marksIn = (nodes: Node[]): Node[] =>
	nodes.flatMap((n) => (n.kind === 'mark' ? [n, ...marksIn(n.kids)] : []));
const star = (d: string) => d.replace(/_/g, '*');

function starred(text: string, ns: Node[]): string {
	const chars = [...text];
	for (const n of ns) chars[n.from] = chars[n.to - 1] = '*';
	return chars.join('');
}

/** SIDE_A is the spans before the cut that it leaves open or that close at
    it. SIDE_B is the spans after the cut that it leaves open or that open at
    it. */
const SIDE_A = 1;
const SIDE_B = 2;

/**
 * The kept text before the cut with the inserted text, and the kept text
 * after it, each with its marks balanced. With `merge`, a
 * construct open on both sides with the same delimiters stays one.
 *
 * A `_` em next to a letter outside it reads as text. On the sides set in
 * `swap`, the `_` ems at the cut are written as `*`.
 */
function halves(c: Ctx, merge: boolean, swap = 0) {
	const { first, last, ai, bi, A, B, u1, u2, insert } = c;
	let k = 0;
	while (
		merge &&
		k < A.length &&
		k < B.length &&
		frameId(A[k]!) === frameId(B[k]!) &&
		(insert || hasText(u1, A[k]!.bf, ai)) &&
		hasText(u2, bi, B[k]!.bt)
	)
		k++;
	const em = (n: Node) => n.kind === 'mark' && n.open === '_';
	const sa =
		swap & SIDE_A ? marksIn(c.n1).filter((n) => em(n) && (n.to === ai || A.indexOf(n) >= k)) : [];
	const sb =
		swap & SIDE_B ? marksIn(c.n2).filter((n) => em(n) && (n.from === bi || B.indexOf(n) >= k)) : [];
	const open = (f: Node, s: Node[]) => (s.includes(f) ? star(f.open) : f.open);
	const close = (f: Node, s: Node[]) => (s.includes(f) ? star(f.close) : f.close);
	let before = starred(first.text, sa).slice(0, ai);
	let closers = '';
	for (let i = A.length - 1; i >= 0; i--) {
		const f = A[i]!;
		const gone = i >= k && !insert && !hasText(u1, f.bf, ai);
		before = before.slice(0, f.from) + (gone ? '' : open(f, sa)) + before.slice(f.bf);
		if (i >= k && !gone) closers += close(f, sa);
	}
	const core = insert || !closers ? before : before.trimEnd();
	const head = core + insert + closers + before.slice(core.length);
	let after = starred(last.text, sb).slice(bi);
	let openers = '';
	for (const [i, f] of B.entries()) {
		const gone = i >= k && !hasText(u2, bi, f.bt);
		after = after.slice(0, f.bt - bi) + (gone ? '' : close(f, sb)) + after.slice(f.to - bi);
		if (i >= k && !gone) openers += open(f, sb);
	}
	const lead = openers ? after.length - after.trimStart().length : 0;
	const tail = after.slice(0, lead) + openers + after.slice(lead);
	const ws = head.length - core.length - insert.length - closers.length;
	return { head, tail, caret: ws ? head.length : core.length + insert.length };
}

/** A piece's content as source lines. Row `i` of `text` takes the marker
    of source row `row(i)`, or the kind's marker past the piece's rows. */
function write(p: Piece, text: string, row: (i: number) => number = (i) => i): string[] {
	if (p.code)
		return [p.code.open, ...text.split('\n'), ...(p.code.close === null ? [] : [p.code.close])];
	if (p.kind !== 'p' && p.kind !== 'quote') return [p.marks[0]! + text.replace(/\n/g, ' ')];
	const own = p.kind === 'quote' ? '> ' : '';
	return text.split('\n').map((t, i) => (p.marks[row(i)] ?? own) + t);
}

/** The row and column of content offset `at` in the lines `write` made. */
function rowCol(p: Piece, out: string[], text: string, at: number): [number, number] {
	const before = text.slice(0, at);
	const row = before.split('\n').length - 1;
	const col = at - before.lastIndexOf('\n') - 1;
	if (p.code) return [row + 1, col];
	if (p.kind !== 'p' && p.kind !== 'quote') return [0, p.marks[0]!.length + at];
	return [row, out[row]!.length - (text.split('\n')[row]!.length - col)];
}

const rowOf = (text: string, at: number) => text.slice(0, at).split('\n').length - 1;

/** What stays when no text does: an empty paragraph, or an empty block of
    the first block's kind. */
type Placeholder = 'p' | 'kind';

interface Draft {
	lines: string[];
	caret: [number, number];
	expected: string[];
	hi: number;
}

/** The new lines, and the stops that the run of blocks around them should
    read as. Kept text only joins where it draws as it did. */
function draft(c: Ctx, join: boolean): Draft | null {
	const { first, last, ai, bi, u1, u2, insert, hidden } = c;
	const lines = [...c.lines];
	const same = first === last;
	const inA = tagKey(c.A.map((f) => f.tag));
	const ins: Unit[] = [...insert].map((ch) => ({ c: ch, at: -1, tags: inA }));
	const kept1 = u1.filter((u) => u.at < ai);
	const kept2 = u2.filter((u) => u.at >= bi);
	// an image or a rule doesn't take text, so the insert goes to what follows it
	const takesInsert = first.joins || first.code !== null;
	const lead = takesInsert ? '' : insert;
	const hasBefore = hasText(u1, 0, ai) || (takesInsert && !!insert);
	const hasAfter = hasText(u2, bi, Infinity);
	const ra = rowOf(first.text, ai);
	const rb = rowOf(last.text, bi);

	let firstOut: string[] | null = null;
	let lastOut: string[] | null = null;
	let caret: [number, number] = [0, 0];
	let lastCaret: [number, number] = [0, 0];
	let placeholder: Placeholder | null = null;
	let joined = false;
	const firstStops: string[] = [];
	let lastStop: string | null = null;

	/** The first of the `swaps` whose lines read as `want`, else the first. */
	const fit = (
		p: Piece,
		swaps: number[],
		want: string,
		make: (swap: number) => { text: string; at: number; row: (i: number) => number }
	) => {
		let pick: { out: string[]; caret: [number, number]; ok: boolean } | null = null;
		for (const swap of swaps) {
			const m = make(swap);
			const out = write(p, m.text, m.row);
			const got = stops(out, 0, out.length - 1);
			const ok = got.length === 1 && got[0] === want;
			if (ok || !pick) pick = { out, caret: rowCol(p, out, m.text, m.at), ok };
			if (ok) break;
		}
		return pick!;
	};
	const firstSig = (us: Unit[]) => `${first.kind}#${sig(us)}`;
	// A bare URL runs on through any text that follows it with no space.
	const inUrl = urlsIn(c.n1).some((u) => u.from < ai && ai <= u.to);
	const runsOn = (tail: string) => inUrl && /^\S/.test(tail);
	const sideA = insert || same ? [0, SIDE_A] : [0];

	if (same && (hasBefore || hasAfter)) {
		if (runsOn(halves(c, join).tail)) return null;
		const want = firstSig([...kept1, ...ins, ...kept2]);
		const f = fit(first, [0, SIDE_A, SIDE_B, SIDE_A | SIDE_B], want, (swap) => {
			const h = halves(c, join, swap);
			return { text: h.head + h.tail, at: h.caret, row: (i) => (i <= ra ? i : rb + i - ra) };
		});
		[firstOut, caret] = [f.out, f.caret];
		firstStops.push(want);
	} else if (
		!same &&
		hasBefore &&
		hasAfter &&
		first.joins &&
		last.joins &&
		join &&
		!runsOn(halves(c, true).tail)
	) {
		const want = firstSig([...kept1, ...ins, ...kept2]);
		const f = fit(first, sideA, want, (swap) => {
			const h = halves(c, true, swap);
			return { text: h.head + h.tail, at: h.caret, row: (i) => (i <= ra ? i : -1) };
		});
		// Two parts that wouldn't draw as they did side by side stay two blocks.
		if (f.ok) {
			[firstOut, caret, joined] = [f.out, f.caret, true];
			firstStops.push(want);
		}
	}
	if (!same && !joined) {
		if (hasBefore) {
			const want = firstSig([...kept1, ...ins]);
			const f = fit(first, sideA, want, (swap) => {
				const h = halves(c, false, swap);
				const text = first.code ? h.head.replace(/\n+$/, '') : h.head.trimEnd();
				return { text, at: Math.min(h.caret, text.length), row: (i) => i };
			});
			[firstOut, caret] = [f.out, f.caret];
			firstStops.push(want);
		}
		if (hasAfter) {
			lastStop = `${last.kind}#${sig([...(takesInsert ? [] : ins), ...kept2])}`;
			const f = fit(last, lead ? [0, SIDE_B] : [0], lastStop, (swap) => {
				const tail = halves(c, false, swap).tail;
				const text = last.code ? tail.replace(/^\n+/, '') : tail.trimStart();
				const skipped = rowOf(tail, tail.length - text.length);
				const gap = lead && text.length < tail.length ? ' ' : '';
				return { text: lead + gap + text, at: lead.length, row: (i) => rb + skipped + i };
			});
			[lastOut, lastCaret] = [f.out, f.caret];
		}
	}
	if (!firstOut && !lastOut) {
		placeholder = first.joins && first.kind !== 'p' ? 'kind' : 'p';
		if (placeholder === 'kind') firstStops.push(`${first.kind}#`);
		else if (insert) firstStops.push(`p#${sig(ins)}`);
	}

	const itemLines = new Set(c.all.filter((p) => p.item).map((p) => p.line));
	const remove = (line: number, lend: number) => {
		if (itemLines.has(line)) removeItem(lines, line, listDepth(lines[line]!) ?? 0);
		else lines.splice(line, lend - line + 1);
	};
	// bottom up, so the line numbers above each edit stay put
	if (!same) {
		if (lastOut) lines.splice(last.line, last.lend - last.line + 1, ...lastOut);
		else remove(last.line, last.lend);
	}
	for (let j = last.line - 1; j > first.lend; j--) if (!hidden.has(j)) remove(j, j);
	const top = first.line;
	if (firstOut) lines.splice(top, first.lend - top + 1, ...firstOut);
	else if (placeholder === 'kind' && first.item) {
		remove(top, top);
		lines.splice(top, 0, first.marks[0]!);
	} else if (placeholder)
		lines.splice(top, first.lend - top + 1, placeholder === 'p' ? lead : first.marks[0]!);
	else remove(top, first.lend);

	const nHidden = [...hidden].filter((j) => j > first.lend && j < last.line).length;
	const firstLen = firstOut ? firstOut.length : placeholder ? 1 : 0;
	const lastLen = lastOut ? lastOut.length : 0;
	let caretLine = top;
	let caretCol = lines[top]?.length ?? 0;
	if (firstOut) [caretLine, caretCol] = [top + caret[0], caret[1]];
	else if (lastOut) {
		caretLine = top + firstLen + nHidden + lastCaret[0];
		// removing an item above outdents the lines of its subtree
		const outdent = lastOut[lastCaret[0]]!.length - lines[caretLine]!.length;
		caretCol = Math.max(0, lastCaret[1] - outdent);
	}

	// After a list item, CommonMark reads a paragraph line as part of the item
	// and md.ts doesn't, and two paragraphs or quotes with no blank line
	// between them become one.
	const emptyP = placeholder === 'p' && !lead;
	const solid = (i: number) => nonBlank(lines[i]) || (emptyP && i === top);
	const list = (i: number) => lines[i] !== undefined && listDepth(lines[i]!) !== null;
	let shift = 0;
	const seam = (i: number) => {
		if (i <= 0 || i >= lines.length || !solid(i - 1) || !solid(i) || (list(i - 1) && list(i)))
			return;
		lines.splice(i, 0, '');
		if (i <= caretLine) caretLine++;
		return true;
	};
	const end = top + firstLen + nHidden + lastLen;
	if ((!same && !lastOut) || placeholder) seam(end);
	if (nHidden && lastLen && seam(top + firstLen + nHidden)) shift++;
	if (firstLen && end > top + firstLen && seam(top + firstLen)) shift++;
	if (!firstOut && seam(top)) shift++;

	const hi = c.ce + lines.length - c.lines.length;
	const gap = end + shift;
	if (joined && first.item && !last.item && isBlank(lines[gap]) && list(gap + 1))
		lines.splice(gap, 1);

	const sigOf = (p: Piece) => stopSig(p, unitsOf(p));
	const between = (p: Piece) => hidden.has(p.line) && p.line > first.lend && p.line < last.line;
	const expected = [
		...c.all.filter((p) => p.lend < top).map(sigOf),
		...firstStops,
		...c.all.filter(between).map(sigOf),
		...(lastStop ? [lastStop] : []),
		...c.all.filter((p) => p.line > last.lend).map(sigOf)
	];
	return { lines, caret: [caretLine, caretCol], expected, hi };
}

function passes(c: Ctx, d: Draft): boolean {
	const got = stops(d.lines, c.cs, d.hi);
	return got.length === d.expected.length && got.every((s, i) => s === d.expected[i]);
}

function result(d: Draft): Removal {
	let caret = d.caret[1];
	for (let l = 0; l < d.caret[0]; l++) caret += d.lines[l]!.length + 1;
	return { body: d.lines.join('\n'), caret };
}

/**
 * Removes the drawn text between source offsets `from` and `to` of `body`
 * and inserts `insert` there. `closed` lists a pane's shut folds as source
 * lines; the children they hide stay. Null when the result wouldn't draw the
 * kept text as it was drawn, or an end is in a table, image, rule or shut fold.
 */
export function removeRange(
	body: string,
	from: number,
	to: number,
	insert: string,
	closed: readonly number[]
): Removal | null {
	if (from === to && !insert) return { body, caret: from };
	const c = read(body, from, to, insert, closed);
	if (!c) return null;
	for (const join of [true, false]) {
		const d = draft(c, join);
		if (d && passes(c, d)) return result(d);
	}
	return null;
}

/** The first draft, with no retry, and whether it passes the check. */
export function firstDraft(
	body: string,
	from: number,
	to: number,
	insert: string,
	closed: readonly number[]
): (Removal & { passes: boolean }) | null {
	const c = read(body, from, to, insert, closed);
	if (!c) return null;
	const d = draft(c, true);
	return d && { ...result(d), passes: passes(c, d) };
}
