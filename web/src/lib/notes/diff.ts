// A splice that spans unchanged text deletes and retypes it, and as CRDT ops
// that erases whatever anyone else wrote in that span, or brings back what
// they deleted. So edits align by character, and by lines or words only for
// a change too big for that.

import { diffSplice } from './splice';

const MAX_CELLS = 1 << 20;

/** The tokens of LINES and of WORDS concatenate back to the text. */
const LINES = /[^\n]*\n|[^\n]+/g;
const WORDS = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

/** `del` UTF-16 units at `at` in the old body became `insert`. */
export interface Splice {
	at: number;
	del: number;
	insert: string;
}

interface Gap {
	at: number;
	was: string;
	now: string;
}

function trim(a: string[], b: string[]): [number, number] {
	let pre = 0;
	while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
	let suf = 0;
	while (
		suf < a.length - pre &&
		suf < b.length - pre &&
		a[a.length - 1 - suf] === b[b.length - 1 - suf]
	)
		suf++;
	return [pre, suf];
}

const cells = (a: string[], b: string[]) => {
	const [pre, suf] = trim(a, b);
	return (a.length - pre - suf) * (b.length - pre - suf);
};

function match(a: string[], b: string[]): (number | null)[] {
	const to: (number | null)[] = Array(a.length).fill(null);
	const [pre, suf] = trim(a, b);
	for (let i = 0; i < pre; i++) to[i] = i;
	for (let i = 1; i <= suf; i++) to[a.length - i] = b.length - i;
	const n = a.length - pre - suf;
	const m = b.length - pre - suf;
	if (n === 0 || m === 0 || n * m > MAX_CELLS) return to;
	const w = m + 1;
	const lcs = new Uint32Array((n + 1) * w);
	for (let x = n - 1; x >= 0; x--)
		for (let y = m - 1; y >= 0; y--)
			lcs[x * w + y] =
				a[pre + x] === b[pre + y]
					? lcs[(x + 1) * w + y + 1]! + 1
					: Math.max(lcs[(x + 1) * w + y]!, lcs[x * w + y + 1]!);
	let x = 0;
	let y = 0;
	while (x < n && y < m) {
		if (a[pre + x] === b[pre + y]) to[pre + x++] = pre + y++;
		else if (lcs[(x + 1) * w + y]! >= lcs[x * w + y + 1]!) x++;
		else y++;
	}
	return to;
}

function gaps(a: string[], b: string[]): Gap[] {
	const to = match(a, b);
	const out: Gap[] = [];
	let i0 = 0;
	let j0 = 0;
	let at = 0;
	let offset = 0;
	const close = (i: number, j: number) => {
		const was = a.slice(i0, i).join('');
		const now = b.slice(j0, j).join('');
		if (was !== now) out.push({ at, was, now });
	};
	for (let i = 0; i < a.length; i++) {
		const j = to[i];
		if (j !== null && j !== undefined) {
			close(i, j);
			i0 = i + 1;
			j0 = j + 1;
			at = offset + a[i]!.length;
		}
		offset += a[i]!.length;
	}
	close(a.length, b.length);
	return out;
}

const tokens = (text: string, re: RegExp) => text.match(re) ?? [];

const COARSER = [LINES, WORDS];

function into(out: Splice[], old: string, next: string, at: number, coarse: number) {
	const a = Array.from(old);
	const b = Array.from(next);
	if (coarse === COARSER.length || cells(a, b) <= MAX_CELLS) {
		for (const c of gaps(a, b)) out.push({ at: at + c.at, del: c.was.length, insert: c.now });
		return;
	}
	const re = COARSER[coarse]!;
	for (const g of gaps(tokens(old, re), tokens(next, re)))
		into(out, g.was, g.now, at + g.at, coarse + 1);
}

/** In order of `at`. The diff aligns by code point, so no splice parts a
    surrogate pair; the server's doc stores UTF-8, which can't encode half of
    one. */
export function diffEdits(old: string, next: string): Splice[] {
	const out: Splice[] = [];
	// Only trim whole lines, so a coarse pass tokenizes the middle as it
	// would the whole text.
	const s = diffSplice(old, next);
	if (!s.del && !s.insert) return out;
	const a = s.at && old.lastIndexOf('\n', s.at - 1) + 1;
	const nl = old.indexOf('\n', s.at + s.del);
	const tail = nl < 0 ? 0 : old.length - nl;
	into(out, old.slice(a, old.length - tail), next.slice(a, next.length - tail), a, 0);
	return out;
}

export function editsOnto(onto: string, body: string, from?: string): Splice[] {
	return from === undefined ? diffEdits(onto, body) : rebase(diffEdits(from, body), from, onto);
}

/** `edits` must be in order of `at`. */
export function applyEdits(
	text: { delete(at: number, n: number): void; insert(at: number, s: string): void },
	edits: Splice[]
) {
	for (let i = edits.length - 1; i >= 0; i--) {
		const s = edits[i]!;
		if (s.del > 0) text.delete(s.at, s.del);
		if (s.insert) text.insert(s.at, s.insert);
	}
}

/**
 * `edits` made on `from`, moved onto `onto`. Text the two share keeps its
 * place; an insert inside text `onto` replaced goes after the replacement,
 * and after an insert of `onto`'s at the same point. A delete only takes text
 * `onto` still has. In order of `at`, an insert before a delete at the same
 * point.
 */
export function rebase(edits: Splice[], from: string, onto: string): Splice[] {
	if (from === onto || !edits.length) return edits;
	const moves = diffEdits(from, onto);
	const place = (p: number): number => {
		let shift = 0;
		for (const m of moves) {
			if (m.at + m.del <= p) shift += m.insert.length - m.del;
			else if (m.at < p) return m.at + shift + m.insert.length;
			else break;
		}
		return p + shift;
	};
	// Split at `onto`'s inserts too, so a delete never takes text that `onto` inserted.
	const kept = (a: number, b: number): [number, number][] => {
		const out: [number, number][] = [];
		let s = a;
		for (const m of moves) {
			if (m.at + m.del < s || (m.del > 0 && m.at + m.del === s)) continue;
			if (m.at >= b) break;
			if (m.at > s) out.push([s, m.at]);
			s = Math.max(s, m.at + m.del);
		}
		if (s < b) out.push([s, b]);
		return out;
	};
	const out: Splice[] = [];
	for (const e of edits) {
		if (e.insert) out.push({ at: place(e.at), del: 0, insert: e.insert });
		for (const [s, t] of kept(e.at, e.at + e.del))
			out.push({ at: place(s), del: t - s, insert: '' });
	}
	return out;
}
