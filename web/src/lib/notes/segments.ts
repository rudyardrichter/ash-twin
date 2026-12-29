// A stop's drawn text is what `renderedPrefix` (tap-prefix.ts) counts. Build
// the segment list for one stop at a time, so its cost is the block's, not
// the note's.

import { FNDEF_RE, HEADING_RE, listPrefix, matchAt, parseBlocksRaw, QUOTE_RE, TASK_RE } from './md';

/**
 * `n` drawn characters from drawn offset `r`, drawn from the `sn` source
 * characters at body offset `s`. `sn` equals `n`, except for two kinds that
 * go whole: a footnote reference, which draws its label for its whole
 * `[^label]`, and a run of spaces that a justified paragraph draws as one.
 * The list is in drawn order and in source order, with no gap in `r`.
 */
export interface Segment {
	r: number;
	s: number;
	n: number;
	sn: number;
}

/** As kp-layout reads a space: a non-breaking space is a character. */
const SPACE = /[^\S\u00a0]/;

type Leaf =
	| { kind: 'text' | 'code'; c: number; n: number }
	| { kind: 'ref'; c: number; n: number; label: number };

/** Mirrors parseInline token for token, with each token's drawn text as a
    range of `s`. A span's children are parsed from its body alone, as the
    parser does. */
function leaves(s: string, base: number, out: Leaf[]) {
	let last = 0;
	let i = 0;
	const text = (from: number, to: number) => {
		if (to > from) out.push({ kind: 'text', c: base + from, n: to - from });
	};
	while (i < s.length) {
		const m = matchAt(s, i);
		if (!m) {
			i++;
			continue;
		}
		text(last, i);
		const t = m.node;
		if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del') {
			const d = t.kind === 'em' ? 1 : 2;
			leaves(s.slice(i + d, m.end - d), base + i + d, out);
		} else if (t.kind === 'code') out.push({ kind: 'code', c: base + i + 1, n: m.end - i - 2 });
		else if (t.kind === 'fnref')
			out.push({ kind: 'ref', c: base + i, n: m.end - i, label: t.label.length });
		else if (t.kind === 'extlink')
			out.push({ kind: 'text', c: base + i + (s[i] === '[' ? 1 : 0), n: t.text.length });
		else if (t.kind === 'link') {
			// with a bar, the link draws its alias trimmed, or its title trimmed
			// when the alias is blank; without one, its target verbatim
			const inner = s.slice(i + 2, m.end - 2);
			const bar = inner.indexOf('|');
			let at = 0;
			if (bar !== -1) {
				const half = t.text === undefined ? inner.slice(0, bar) : inner.slice(bar + 1);
				at = (t.text === undefined ? 0 : bar + 1) + half.length - half.trimStart().length;
			}
			out.push({ kind: 'text', c: base + i + 2 + at, n: (t.text ?? t.title).length });
		}
		i = last = m.end;
	}
	text(last, s.length);
}

/** A stretch of content whose offsets map one for one onto the body. */
type Piece = { c: number; s: number; n: number };

class Builder {
	readonly segs: Segment[] = [];

	constructor(
		private pieces: Piece[],
		public r: number
	) {}

	private piece(c: number): Piece {
		return this.pieces.find((p) => c < p.c + p.n) ?? this.pieces.at(-1)!;
	}

	plain(c: number, n: number) {
		while (n > 0) {
			const p = this.piece(c);
			const k = Math.min(n, p.c + p.n - c);
			const s = p.s + c - p.c;
			const prev = this.segs.at(-1);
			if (prev && prev.n === prev.sn && prev.s + prev.sn === s) {
				prev.n += k;
				prev.sn += k;
			} else this.segs.push({ r: this.r, s, n: k, sn: k });
			this.r += k;
			c += k;
			n -= k;
		}
	}

	whole(c: number, cn: number, n: number) {
		const p = this.piece(c);
		const s = p.s + c - p.c;
		const q = this.piece(c + cn - 1);
		this.segs.push({ r: this.r, s, n, sn: q.s + c + cn - q.c - s });
		this.r += n;
	}
}

/** The DOM's text where no justifier set it: every character, with a
    newline drawn as a `<br>` or a space, one unit either way. */
function verbatim(b: Builder, ls: Leaf[]) {
	for (const l of ls) {
		if (l.kind === 'ref') b.whole(l.c, l.n, l.label);
		else b.plain(l.c, l.n);
	}
}

/**
 * What kp-layout sets. A run of spaces draws one space, which stands for
 * the whole run in its token; the part of a run in a later token draws
 * nothing. A run before the first drawn character or after the last draws
 * nothing. A line break draws as the space it broke at. A code span is one
 * box; its own runs collapse, and none of them drops.
 */
function justified(b: Builder, content: string, ls: Leaf[]) {
	let any = false;
	let run: { c: number; n: number } | null = null;
	const flush = () => {
		if (run && any) b.whole(run.c, run.n, 1);
		run = null;
	};
	for (const l of ls) {
		let open = false;
		if (l.kind === 'ref') {
			flush();
			b.whole(l.c, l.n, l.label);
			any = true;
			continue;
		}
		if (l.kind === 'code') {
			flush();
			any = true;
		}
		for (let j = l.c; j < l.c + l.n; j++) {
			if (!SPACE.test(content[j]!)) {
				if (l.kind === 'code') {
					if (run) b.whole(run.c, run.n, 1);
					run = null;
				} else flush();
				b.plain(j, 1);
				any = true;
			} else if (run && open) run.n++;
			else if (!run) {
				run = { c: j, n: 1 };
				open = true;
			}
		}
		if (l.kind === 'code' && run) {
			b.whole(run.c, run.n, 1);
			run = null;
		}
	}
}

function content(segs: Segment[], r: number, text: string, pieces: Piece[], justify: boolean) {
	const b = new Builder(pieces, r);
	const ls: Leaf[] = [];
	leaves(text, 0, ls);
	if (justify) justified(b, text, ls);
	else verbatim(b, ls);
	segs.push(...b.segs);
	return b.r;
}

/** A table row's cells with their offsets in the row, split as md.ts
    splits them: the row and each cell trimmed, the outer pipes optional. */
function cells(row: string): { at: number; text: string }[] {
	let a = 0;
	let z = row.length;
	while (a < z && /\s/.test(row[a]!)) a++;
	while (z > a && /\s/.test(row[z - 1]!)) z--;
	if (row[a] === '|') a++;
	if (z > a && row[z - 1] === '|') z--;
	const out: { at: number; text: string }[] = [];
	for (let from = a; ;) {
		const bar = row.indexOf('|', from);
		const to = bar === -1 || bar >= z ? z : bar;
		const raw = row.slice(from, to);
		out.push({ at: from + raw.length - raw.trimStart().length, text: raw.trim() });
		if (to === z) return out;
		from = to + 1;
	}
}

/** The body offsets of source lines `line` to `lend`, without the newline
    after them. Scans the body from its start. */
export function lineSpan(body: string, line: number, lend: number): [number, number] {
	let from = 0;
	for (let l = 0; l < line; l++) {
		const nl = body.indexOf('\n', from);
		if (nl === -1) return [body.length, body.length];
		from = nl + 1;
	}
	let to = from - 1;
	for (let l = line; l <= lend; l++) {
		const nl = body.indexOf('\n', to + 1);
		to = nl === -1 ? body.length : nl;
		if (nl === -1) break;
	}
	return [from, to];
}

/**
 * The segment list of the stop that draws the source lines at `[from, to]`
 * (from `lineSpan`): a list item's line, or a whole block. `justify` says
 * that the justifier set the stop's text; `isJustified` (tap-prefix.ts) reads
 * it from the drawn stop. An image, a rule and an empty item have no segments.
 */
export function segments(
	body: string,
	[from, to]: readonly [number, number],
	justify: boolean
): Segment[] {
	const src = body.slice(from, to);
	const block = parseBlocksRaw(src)[0];
	const segs: Segment[] = [];
	const tail = (text = '') =>
		content(segs, 0, text, [{ c: 0, s: to - text.length, n: text.length }], justify);
	switch (block?.kind) {
		case 'p':
			content(segs, 0, src, [{ c: 0, s: from, n: src.length }], justify);
			break;
		case 'h':
			tail(src.match(HEADING_RE)?.[2]);
			break;
		case 'fndef':
			tail(src.match(FNDEF_RE)?.[2]);
			break;
		case 'list': {
			const rest = src.slice(listPrefix(src).length);
			const task = rest.match(TASK_RE);
			tail(task ? task[2] : rest);
			break;
		}
		case 'quote': {
			const pieces: Piece[] = [];
			const texts: string[] = [];
			let c = 0;
			let at = from;
			for (const l of src.split('\n')) {
				const q = l.match(QUOTE_RE)?.[1] ?? '';
				if (q.trim()) {
					// the newline that joins two lines' text is the first one's
					if (pieces.length) pieces.at(-1)!.n++;
					pieces.push({ c, s: at + l.length - q.length, n: q.length });
					texts.push(q);
					c += q.length + 1;
				}
				at += l.length + 1;
			}
			if (pieces.length) content(segs, 0, texts.join('\n'), pieces, justify);
			break;
		}
		case 'codeblock': {
			const n = block.text.length;
			if (n) segs.push({ r: 0, s: from + src.indexOf('\n') + 1, n, sn: n });
			break;
		}
		case 'table': {
			let r = 0;
			let at = from;
			for (const [k, row] of src.split('\n').entries()) {
				// a row's cells past the head's count aren't drawn
				if (k !== 1)
					for (const cell of cells(row).slice(0, block.head.length))
						r = content(
							segs,
							r,
							cell.text,
							[{ c: 0, s: at + cell.at, n: cell.text.length }],
							false
						);
				at += row.length + 1;
			}
			break;
		}
		case 'image':
		case 'hr':
		case undefined:
			break;
	}
	return segs;
}

/** The body offset where a range that starts before drawn character `k`
    starts. A footnote reference and a run of spaces start whole. Null for
    a stop that draws nothing. */
export function sourceStart(segs: readonly Segment[], k: number): number | null {
	for (const g of segs) if (k < g.r + g.n) return g.n === g.sn ? g.s + Math.max(0, k - g.r) : g.s;
	const last = segs.at(-1);
	return last ? last.s + last.sn : null;
}

/** The body offset where a range that ends after drawn character `k - 1`
    ends. An end inside a footnote reference ends after it. Null for a stop
    that draws nothing. */
export function sourceEnd(segs: readonly Segment[], k: number): number | null {
	const first = segs[0];
	if (!first) return null;
	if (k <= 0) return first.s;
	for (const g of segs) if (k <= g.r + g.n) return g.n === g.sn ? g.s + k - g.r : g.s + g.sn;
	const last = segs.at(-1)!;
	return last.s + last.sn;
}

/** How many drawn characters come before body offset `pos`. A position
    inside a footnote reference or a run of spaces comes before it. */
export function drawnOffset(segs: readonly Segment[], pos: number): number {
	let k = 0;
	for (const g of segs) {
		if (pos >= g.s + g.sn) k = g.r + g.n;
		else {
			if (pos > g.s && g.n === g.sn) k = g.r + pos - g.s;
			break;
		}
	}
	return k;
}

/** The text that the segments say the stop draws, with each space as a
    plain space: a run of spaces is one, and a footnote reference its label. */
export function segmentsText(body: string, segs: readonly Segment[]): string {
	let out = '';
	for (const g of segs) {
		if (g.n === g.sn) out += body.slice(g.s, g.s + g.n);
		else if (g.n === 1 && SPACE.test(body[g.s]!)) out += ' ';
		else out += body.slice(g.s + 2, g.s + g.sn - 1);
	}
	return out.replace(/[^\S\u00a0]/g, ' ');
}
