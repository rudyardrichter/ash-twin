import { vi } from 'vitest';

import { buildBase, buildWordIndex, type Base, type Build, type Indexed } from './word-index';

const WORD = /[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu;

export const refWords = (s: string) =>
	(s.toLowerCase().normalize('NFD').match(WORD) ?? []).map((w) =>
		w.replace(/[̀-ͯ]/g, '').replaceAll('ς', 'σ').normalize('NFC')
	);

interface RefTerm {
	raw: string;
	bare: boolean;
}

function refTerms(q: string): RefTerm[] | null {
	const out: RefTerm[] = [];
	for (const m of q.replaceAll('\0', '').matchAll(/[ \t\n\r]+|"([^"]*)"|"[^"]*$|[^ \t\n\r]+/g)) {
		const t = m[0];
		if (/^[ \t\n\r]/.test(t)) continue;
		if (t.startsWith('"')) {
			if (m[1] === undefined) return null;
			out.push({ raw: m[1], bare: false });
		} else out.push({ raw: t, bare: true });
	}
	return out;
}

function count(tokens: string[], ws: string[], prefix: boolean): number {
	let n = 0;
	outer: for (let i = 0; i <= tokens.length - ws.length; i++) {
		for (let j = 0; j < ws.length; j++) {
			const t = tokens[i + j]!;
			const ok = prefix && j === ws.length - 1 ? t.startsWith(ws[j]!) : t === ws[j];
			if (!ok) continue outer;
		}
		n++;
	}
	return n;
}

/** The hits of free text `q`, in order, from a scan of every note with no index. */
export function reference<N extends Indexed>(notes: readonly N[], q: string): N[] {
	const parsed = refTerms(q);
	if (!parsed) return [];
	const ts = parsed
		.map((t) => ({ ...t, ws: refWords(t.raw), low: t.raw.toLowerCase() }))
		.filter((t) => t.ws.length > 0);
	if (ts.length === 0) return [];
	let typingAt = -1;
	ts.forEach((t, i) => {
		if (t.bare) typingAt = i;
	});
	const rows = notes.map((n) => {
		const tw = refWords(n.title);
		const bw = refWords(n.body);
		return { n, tw, bw, low: n.title.toLowerCase(), len: tw.length + bw.length };
	});
	const N = rows.length;
	const avg = rows.reduce((a, r) => a + r.len, 0) / N;
	const score = new Map<N, number>(notes.map((n) => [n, 0]));
	let hits = new Set(notes);
	ts.forEach((t, i) => {
		const tf = new Map<N, number>();
		for (const r of rows) {
			const whole = 4 * count(r.tw, t.ws, false) + count(r.bw, t.ws, false);
			const prefix = i === typingAt && count(r.tw, t.ws, true) > 0;
			if (whole > 0 || prefix || r.low.includes(t.low)) tf.set(r.n, whole || 4);
		}
		const idf = Math.log(1 + (N - tf.size + 0.5) / (tf.size + 0.5));
		for (const r of rows) {
			const f = tf.get(r.n);
			if (f === undefined) continue;
			const sat = (f * (1.2 + 1)) / (f + 1.2 * (1 - 0.75 + (0.75 * r.len) / (avg || 1)));
			score.set(r.n, (score.get(r.n) ?? 0) + idf * sat);
		}
		hits = new Set([...hits].filter((n) => tf.has(n)));
	});
	const typed = ts[typingAt];
	const group = (r: (typeof rows)[number]) => {
		if (!typed) return 2;
		const word = typed.ws.at(-1)!;
		const raw = (typed.low.match(WORD) ?? []).at(-1)!;
		return r.tw.some((w) => w.startsWith(word)) ? 0 : r.low.includes(raw) ? 1 : 2;
	};
	return rows
		.filter((r) => hits.has(r.n))
		.map((r) => ({ r, g: group(r), s: score.get(r.n) ?? 0 }))
		.sort(
			(a, b) =>
				a.g - b.g ||
				b.s - a.s ||
				(b.r.n.updated_at > a.r.n.updated_at ? 1 : b.r.n.updated_at < a.r.n.updated_at ? -1 : 0) ||
				(b.r.n.id > a.r.n.id ? 1 : b.r.n.id < a.r.n.id ? -1 : 0)
		)
		.map((x) => x.r.n);
}

export const tick = () => new Promise((r) => setTimeout(r, 0));

export function deferred() {
	const queue: (() => void)[] = [];
	const build = vi.fn<Build>(
		(notes) => new Promise<Base>((r) => queue.push(() => r(buildWordIndex(notes))))
	);
	const drain = async () => {
		while (queue.length > 0) {
			queue.shift()?.();
			await tick();
		}
	};
	return { build, queue, drain };
}

/**
 * Resolves once the word index of `store` matches its current corpus. Only
 * for a store on the default build, which runs builds in order, so the build
 * awaited here ends after the store's. The second round covers a build begun
 * on an older corpus; the read after its swap starts one more.
 */
export async function swapped(store: { count(q: string): number | null }): Promise<void> {
	for (let round = 0; round < 2; round++) {
		store.count('a');
		await buildBase([]);
	}
}
