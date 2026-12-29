// Each side inserts characters only it uses (ours digits, theirs capitals),
// so counting them shows any insert lost or written twice, and counting the
// base's letters shows a delete that took text it shouldn't.

import { describe, expect, it } from 'vitest';

import { diffEdits, rebase, type Splice } from './diff';

function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// Few letters and many repeats, so alignment is often ambiguous.
const BASE = 'aab b\n';
const OURS = '0123';
const THEIRS = 'WXYZ';

function apply(text: string, edits: Splice[]): string {
	let out = text;
	for (const e of [...edits].reverse())
		out = out.slice(0, e.at) + e.insert + out.slice(e.at + e.del);
	return out;
}

function pick(next: () => number, alphabet: string, max: number): string {
	let s = '';
	const n = Math.floor(next() * (max + 1));
	for (let i = 0; i < n; i++) s += alphabet[Math.floor(next() * alphabet.length)];
	return s;
}

function edits(next: () => number, body: string, alphabet: string): Splice[] {
	const cuts = Array.from({ length: Math.floor(next() * 4) }, () =>
		Math.floor(next() * (body.length + 1))
	).sort((x, y) => x - y);
	const out: Splice[] = [];
	let floor = 0;
	for (const at of cuts) {
		if (at < floor) continue;
		const del = Math.min(Math.floor(next() * 4), body.length - at);
		const insert = pick(next, alphabet, 3);
		if (del === 0 && !insert) continue;
		out.push({ at, del, insert });
		floor = at + del + 1;
	}
	return out;
}

function counts(text: string, alphabet: string): Record<string, number> {
	const out: Record<string, number> = {};
	for (const c of alphabet) out[c] = 0;
	for (const c of text) if (c in out) out[c]!++;
	return out;
}

describe('rebase, on random concurrent edits', () => {
	it('keeps every insert of both sides once, and only deletes what we deleted', () => {
		const next = random(20261013);
		for (let n = 0; n < 4000; n++) {
			const base = pick(next, BASE, 24);
			const mine = apply(base, edits(next, base, OURS));
			const onto = apply(base, edits(next, base, THEIRS));
			const got = apply(onto, rebase(diffEdits(base, mine), base, onto));
			const at = `case ${n}: ${JSON.stringify({ base, mine, onto, got })}`;

			expect(counts(got, OURS), at).toEqual(counts(mine, OURS));
			expect(counts(got, THEIRS), at).toEqual(counts(onto, THEIRS));
			const [b, m, o, g] = [base, mine, onto, got].map((t) => counts(t, BASE));
			for (const c of new Set(BASE)) {
				expect(g![c], `${at} '${c}'`).toBeLessThanOrEqual(o![c]!);
				expect(g![c], `${at} '${c}'`).toBeGreaterThanOrEqual(o![c]! - (b![c]! - m![c]!));
			}
		}
	});

	it('is the identity when the other side made no change', () => {
		const next = random(7);
		for (let n = 0; n < 2000; n++) {
			const base = pick(next, BASE, 24);
			const mine = apply(base, edits(next, base, OURS));
			expect(apply(base, rebase(diffEdits(base, mine), base, base))).toBe(mine);
		}
	});

	it('turns one body into the other', () => {
		const next = random(99);
		for (let n = 0; n < 2000; n++) {
			const a = pick(next, BASE + OURS, 30);
			const b = pick(next, BASE + THEIRS, 30);
			expect(apply(a, diffEdits(a, b)), JSON.stringify({ a, b })).toBe(b);
		}
	});
});
