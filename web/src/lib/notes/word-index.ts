// A term matches a note when its words appear in a row, as whole words, in the
// title or in the body.
// The last word of the last bare term also matches the start of a title word.
// Any term also matches inside the lowercased title.

import { recordError } from '$lib/report/errors';

export interface Indexed {
	id: string;
	title: string;
	body: string;
	updated_at: string;
}

export interface Corpus<N extends Indexed = Indexed> {
	readonly all: readonly N[];
	byId(id: string): N | undefined;
}

type Text = Pick<Indexed, 'title' | 'body'>;

/** Postings are grouped by word in `words` order and by note within a word. */
export interface Base {
	/** Sorted by UTF-16 code unit, as `<` compares strings. */
	words: string[];
	/** Word i's postings are `start[i]` up to `start[i + 1]`. */
	start: Uint32Array<ArrayBuffer>;
	/** The note's position in the array the base was built from. */
	docs: Uint32Array<ArrayBuffer>;
	/** Counts saturate at the type's maximum. */
	title: Uint8Array<ArrayBuffer>;
	body: Uint16Array<ArrayBuffer>;
	/** Each note's word count, title and body together. */
	length: Uint32Array<ArrayBuffer>;
	titleLength: Uint32Array<ArrayBuffer>;
	/** Each note's words in order as indexes into `words`, title first, notes
	    one after another. */
	forward: Uint32Array<ArrayBuffer>;
}

/** Owed notes and notes indexed since the last build, past this many, start a
    rebuild instead of being applied on the calling thread. */
export const REBUILD_SIZE = 200;

export const BUILD_TIMEOUT_MS = 10_000;

const TITLE_WEIGHT = 4;
const K1 = 1.2;
const B = 0.75;

const ASCII = new Uint8Array(128);
for (let c = 48; c <= 57; c++) ASCII[c] = 1;
for (let c = 97; c <= 122; c++) ASCII[c] = 1;
for (let c = 65; c <= 90; c++) ASCII[c] = 2;

const WORD = /[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu;
const LATIN_DIACRITICS = /[\u0300-\u036f]+/g;

/** Notes and queries must both split through this, or they stop matching. */
function eachWord(s: string, emit: (w: string) => boolean | void): number {
	let start = 0;
	let upper = false;
	let ascii = true;
	for (let i = 0; i <= s.length; i++) {
		const c = i < s.length ? s.charCodeAt(i) : 32;
		if (c >= 128) {
			ascii = false;
			continue;
		}
		const kind = ASCII[c];
		if (kind === 2) upper = true;
		if (kind !== 0) continue;
		if (i > start) {
			const seg = s.slice(start, i);
			if (!ascii) {
				for (const m of seg.toLowerCase().normalize('NFD').matchAll(WORD)) {
					// NFC puts Hangul syllables back together. Final sigma folds to sigma
					// because `toLowerCase` picks it by context a query doesn't have.
					const w = m[0].replace(LATIN_DIACRITICS, '').replaceAll('ς', 'σ').normalize('NFC');
					if (emit(w)) return start + sourceIndex(seg, m.index);
				}
			} else if (emit(upper ? seg.toLowerCase() : seg)) return start;
		}
		start = i + 1;
		upper = false;
		ascii = true;
	}
	return -1;
}

/** The index in `seg` of the code point that index `at` of its lowercased
    NFD form came from. Lowercasing and NFD map each code point on its own,
    so the lengths add up. */
function sourceIndex(seg: string, at: number): number {
	let made = 0;
	let i = 0;
	for (const ch of seg) {
		made += ch.toLowerCase().normalize('NFD').length;
		if (made > at) break;
		i += ch.length;
	}
	return i;
}

export function words(s: string): string[] {
	const out: string[] = [];
	eachWord(s, (w) => {
		out.push(w);
	});
	return out;
}

const PLAIN = /^[0-9a-z]+$/;
const OUTSIDE_ASCII = /[\u0080-￿]/g;
const WORD_CHAR = /[\p{L}\p{N}\p{Co}\p{M}]/uy;
/** A character that `eachWord` doesn't split at. */
const inRun = (c: number) => c >= 128 || ASCII[c] !== 0;

function wordCharAfter(s: string, at: number): number {
	OUTSIDE_ASCII.lastIndex = at;
	for (let m = OUTSIDE_ASCII.exec(s); m; m = OUTSIDE_ASCII.exec(s)) {
		WORD_CHAR.lastIndex = m.index;
		if (WORD_CHAR.test(s)) return m.index;
	}
	return -1;
}

/**
 * A function that returns where the earliest of `query`'s words in a text
 * starts, or -1. The regular expressions only find the runs to read, and
 * `eachWord` defines what a word is.
 */
export function wordFinder(query: string): (s: string) => number {
	const wanted = words(query);
	if (wanted.length === 0) return () => -1;
	const has = (w: string) => wanted.includes(w);
	const plain = [...new Set(wanted.filter((w) => PLAIN.test(w)))];
	const whole =
		plain.length > 0 ? new RegExp(`(?<![0-9a-z])(?:${plain.join('|')})(?![0-9a-z])`, 'gi') : null;
	const next = (s: string, at: number) => {
		if (!whole) return -1;
		whole.lastIndex = at;
		return whole.exec(s)?.index ?? -1;
	};
	return (s) => {
		let at = 0;
		let a = next(s, 0);
		for (;;) {
			// A word character outside ASCII can fold to any word, so its run is read too.
			const b = wordCharAfter(a < 0 ? s : s.slice(0, a), at);
			const p = b < 0 ? a : b;
			if (p < 0) return -1;
			let from = p;
			while (from > at && inRun(s.charCodeAt(from - 1))) from--;
			let to = p + 1;
			while (to < s.length && inRun(s.charCodeAt(to))) to++;
			const found = eachWord(s.slice(from, to), has);
			if (found >= 0) return from + found;
			at = to;
			if (a >= 0 && a < at) a = next(s, at);
		}
	};
}

export function buildWordIndex(notes: readonly Text[]): Base {
	const ids = new Map<string, number>();
	const vocab: string[] = [];
	let inTitle = new Uint32Array(1024);
	let inBody = new Uint32Array(1024);
	const touched: number[] = [];
	let pWord = new Uint32Array(1 << 16);
	let pTitle = new Uint32Array(1 << 16);
	let pBody = new Uint32Array(1 << 16);
	let used = 0;
	let forward = new Uint32Array(1 << 16);
	let at = 0;
	const docEnd = new Uint32Array(notes.length);
	const length = new Uint32Array(notes.length);
	const titleLength = new Uint32Array(notes.length);

	let title = true;
	const emit = (w: string) => {
		let id = ids.get(w);
		if (id === undefined) {
			id = vocab.length;
			ids.set(w, id);
			vocab.push(w);
			if (id >= inTitle.length) {
				inTitle = grow(inTitle, id + 1);
				inBody = grow(inBody, id + 1);
			}
		}
		if (at >= forward.length) forward = grow(forward, at + 1);
		forward[at++] = id;
		if (inTitle[id] === 0 && inBody[id] === 0) touched.push(id);
		if (title) inTitle[id]!++;
		else inBody[id]!++;
	};
	for (let d = 0; d < notes.length; d++) {
		const n = notes[d]!;
		const from = at;
		title = true;
		eachWord(n.title, emit);
		titleLength[d] = at - from;
		title = false;
		eachWord(n.body, emit);
		length[d] = at - from;
		if (used + touched.length > pWord.length) {
			pWord = grow(pWord, used + touched.length);
			pTitle = grow(pTitle, used + touched.length);
			pBody = grow(pBody, used + touched.length);
		}
		for (const id of touched) {
			pWord[used] = id;
			pTitle[used] = inTitle[id]!;
			pBody[used] = inBody[id]!;
			inTitle[id] = 0;
			inBody[id] = 0;
			used++;
		}
		touched.length = 0;
		docEnd[d] = used;
	}

	const order = vocab.map((_, id) => id).sort((a, b) => compare(vocab[a]!, vocab[b]!));
	const sorted = order.map((id) => vocab[id]!);
	const rank = new Uint32Array(vocab.length);
	order.forEach((id, r) => (rank[id] = r));
	const start = new Uint32Array(vocab.length + 1);
	for (let i = 0; i < used; i++) start[rank[pWord[i]!]! + 1]!++;
	for (let r = 0; r < vocab.length; r++) start[r + 1]! += start[r]!;
	const fill = start.slice(0, vocab.length);
	const docs = new Uint32Array(used);
	const titles = new Uint8Array(used);
	const bodies = new Uint16Array(used);
	let i = 0;
	for (let d = 0; d < notes.length; d++) {
		for (; i < docEnd[d]!; i++) {
			const p = fill[rank[pWord[i]!]!]!++;
			docs[p] = d;
			titles[p] = Math.min(pTitle[i]!, 0xff);
			bodies[p] = Math.min(pBody[i]!, 0xffff);
		}
	}
	const ranked = forward.slice(0, at);
	for (let j = 0; j < at; j++) ranked[j] = rank[ranked[j]!]!;
	return {
		words: sorted,
		start,
		docs,
		title: titles,
		body: bodies,
		length,
		titleLength,
		forward: ranked
	};
}

function grow(a: Uint32Array, need: number): Uint32Array<ArrayBuffer> {
	let size = a.length;
	while (size < need) size *= 2;
	const b = new Uint32Array(size);
	b.set(a);
	return b;
}

export const transferables = (b: Base): ArrayBuffer[] =>
	[b.start, b.docs, b.title, b.body, b.length, b.titleLength, b.forward].map((a) => a.buffer);

export interface BuildRequest {
	id: number;
	titles: string[];
	bodies: string[];
}

export type BuildReply = { id: number; base: Base } | { id: number; error: string };

const spawnWorker = (): Worker | null =>
	typeof Worker === 'undefined'
		? null
		: new Worker(new URL('./word-index.worker.ts', import.meta.url), { type: 'module' });

export type Build = (notes: readonly Text[]) => Promise<Base>;

/**
 * A spawn that returns null means the platform has no workers, and builds run
 * on the calling thread without a log. After the worker fails once, every
 * build runs on the calling thread.
 */
export function workerBuild(spawn: () => Worker | null = spawnWorker): Build {
	let worker: Worker | null | undefined;
	let next = 0;
	const waiting = new Map<number, (base: Base | null) => void>();
	const fail = (err: unknown) => {
		recordError('word index: the worker failed, so builds run on the main thread', err);
		worker?.terminate();
		worker = null;
		for (const done of waiting.values()) done(null);
		waiting.clear();
	};
	const start = () => {
		try {
			worker = spawn();
		} catch (err) {
			fail(err);
			return;
		}
		if (!worker) return;
		worker.onmessage = ({ data }: MessageEvent<BuildReply>) => {
			if ('error' in data) fail(data.error);
			else {
				waiting.get(data.id)?.(data.base);
				waiting.delete(data.id);
			}
		};
		worker.onerror = (e) => {
			e.preventDefault();
			fail(e);
		};
		worker.onmessageerror = fail;
	};
	return async (notes) => {
		if (worker === undefined) start();
		const w = worker;
		if (!w) return buildWordIndex(notes);
		const id = next++;
		const base = await new Promise<Base | null>((resolve) => {
			const timer = setTimeout(
				() => fail(new Error(`no answer in ${BUILD_TIMEOUT_MS} ms`)),
				BUILD_TIMEOUT_MS
			);
			waiting.set(id, (base) => {
				clearTimeout(timer);
				resolve(base);
			});
			const request: BuildRequest = {
				id,
				titles: notes.map((n) => n.title),
				bodies: notes.map((n) => n.body)
			};
			try {
				w.postMessage(request);
			} catch (err) {
				fail(err);
			}
		});
		return base ?? buildWordIndex(notes);
	};
}

export const buildBase: Build = workerBuild();

interface Term {
	low: string;
	lastLow: string;
	words: string[];
	bare: boolean;
}

const isWs = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

function terms(text: string): Term[] | null {
	const s = text.replaceAll('\0', '');
	const out: Term[] = [];
	let i = 0;
	while (i < s.length) {
		if (isWs(s[i]!)) {
			i++;
			continue;
		}
		let raw: string;
		const bare = s[i] !== '"';
		if (bare) {
			const from = i;
			while (i < s.length && !isWs(s[i]!)) i++;
			raw = s.slice(from, i);
		} else {
			const close = s.indexOf('"', i + 1);
			if (close < 0) return null;
			raw = s.slice(i + 1, close);
			i = close + 1;
		}
		const ws = words(raw);
		const last = ws.at(-1);
		if (last !== undefined) {
			const low = raw.toLowerCase();
			out.push({ low, lastLow: low.match(WORD)?.at(-1) ?? last, words: ws, bare });
		}
	}
	return out;
}

function rankRuns(
	fw: Uint32Array,
	from: number,
	to: number,
	first: readonly number[],
	lo: number,
	hi: number
): number {
	const k = first.length;
	let n = 0;
	for (let i = from; i + k < to; i++) {
		let j = 0;
		while (j < k && fw[i + j] === first[j]) j++;
		const r = fw[i + k]!;
		if (j === k && r >= lo && r < hi) n++;
	}
	return n;
}

function wordRuns(
	seq: readonly string[],
	from: number,
	to: number,
	ws: readonly string[],
	prefix: boolean
): number {
	const k = ws.length - 1;
	const last = ws[k]!;
	let n = 0;
	for (let i = from; i + k < to; i++) {
		let j = 0;
		while (j < k && seq[i + j] === ws[j]) j++;
		const w = seq[i + k]!;
		if (j === k && (prefix ? w.startsWith(last) : w === last)) n++;
	}
	return n;
}

function lowerBound(a: readonly string[], x: string): number {
	let lo = 0;
	let hi = a.length;
	while (lo < hi) {
		const m = (lo + hi) >> 1;
		if (a[m]! < x) lo = m + 1;
		else hi = m;
	}
	return lo;
}

const loweredTitles = new WeakMap<Indexed, string>();
function lowTitle(n: Indexed): string {
	let low = loweredTitles.get(n);
	if (low === undefined) loweredTitles.set(n, (low = n.title.toLowerCase()));
	return low;
}

/** NaN unless the stamp has the fixed 24-character form the server and
    `toISOString` write. Only then does the number order as the string does. */
const when = (n: Indexed) => (n.updated_at.length === 24 ? Date.parse(n.updated_at) : NaN);

type Counts = [title: number, body: number];

interface PhraseRanks {
	first: number[];
	lo: number;
	hi: number;
}
type Visit = (doc: number, title: number, body: number) => void;

interface Seq {
	words: string[];
	titleLength: number;
}

interface Hits {
	docs: number[];
	typing: string | null;
}

export interface WordIndexOptions {
	build?: Build;
	rebuildSize?: number;
	/** Runs each time a build's base is swapped in, the first one included. */
	onSwap?: () => void;
	/** Runs when a build fails and the index has no base to search. */
	onFail?: () => void;
}

/**
 * The caller must report each change. Call `owe` for a note that was added,
 * changed or removed, and `replaced` for a new corpus. A read applies
 * what is owed first. Past the rebuild size it starts a build instead and
 * reads the old index until the swap.
 */
export class WordIndex<N extends Indexed = Indexed> {
	#build: Build;
	#rebuildSize: number;
	#onSwap: (() => void) | undefined;
	#onFail: (() => void) | undefined;

	#base: Base | null = null;
	#offset = new Uint32Array(1);
	#building = false;
	/** After a rejected build, the next build waits for `replaced`. */
	#failed = false;
	/** The base's notes come first, and notes indexed since the build after them. */
	#notes: (N | undefined)[] = [];
	#low: string[] = [];
	#lens: number[] = [];
	/** NaN falls through to the string comparison. */
	#when: number[] = [];
	#byId = new Map<string, number>();
	#live = 0;
	#total = 0;
	#extra = new Map<string, Map<number, Counts>>();
	#extraDocs = new Map<number, Seq>();

	#owed = new Set<string>();
	#compare = false;

	#tf = new Float64Array(0);
	#stamp = new Int32Array(0);
	#gen = 0;
	#matched = new Int32Array(0);
	#score = new Float64Array(0);
	#prefixed = new Uint8Array(0);
	#group = new Uint8Array(0);
	#seen = new Uint32Array(0);

	constructor(opts: WordIndexOptions = {}) {
		this.#build = opts.build ?? buildBase;
		this.#rebuildSize = opts.rebuildSize ?? REBUILD_SIZE;
		this.#onSwap = opts.onSwap;
		this.#onFail = opts.onFail;
	}

	get ready(): boolean {
		return this.#base !== null;
	}

	replaced(corpus: Corpus<N>): void {
		this.#compare = true;
		this.#failed = false;
		this.#firstBuild(corpus);
	}

	owe(id: string): void {
		this.#owed.add(id);
	}

	/** Returns the note objects from `corpus`, never copies. */
	search(text: string, corpus: Corpus<N>): N[] {
		const hits = this.#hits(text, corpus);
		if (!hits) return [];
		const { docs, typing } = hits;
		const notes = this.#notes;
		const score = this.#score;
		const at = this.#when;
		const group = this.#group;
		const prefixed = this.#prefixed;
		for (const d of docs) {
			group[d] = typing === null ? 2 : prefixed[d] ? 0 : this.#low[d]!.includes(typing) ? 1 : 2;
		}
		docs.sort((a, b) => {
			const byRank = group[a]! - group[b]! || score[b]! - score[a]! || at[b]! - at[a]!;
			if (byRank) return byRank;
			const na = notes[a]!;
			const nb = notes[b]!;
			return compare(nb.updated_at, na.updated_at) || compare(nb.id, na.id);
		});
		return this.#current(docs, corpus);
	}

	count(text: string, corpus: Corpus<N>): number {
		const hits = this.#hits(text, corpus);
		if (!hits) return 0;
		return this.#owed.size === 0 ? hits.docs.length : this.#current(hits.docs, corpus).length;
	}

	/** While notes are owed, an indexed note may be stale or gone. */
	#current(docs: number[], corpus: Corpus<N>): N[] {
		const notes = this.#notes;
		if (this.#owed.size === 0) return docs.map((d) => notes[d]!);
		const out: N[] = [];
		for (const d of docs) {
			const n = corpus.byId(notes[d]!.id);
			if (n) out.push(n);
		}
		return out;
	}

	#scratch(size: number): void {
		if (this.#tf.length >= size) return;
		const cap = Math.max(size, this.#tf.length * 2);
		this.#tf = new Float64Array(cap);
		this.#stamp = new Int32Array(cap);
		this.#gen = 0;
		this.#matched = new Int32Array(cap);
		this.#score = new Float64Array(cap);
		this.#prefixed = new Uint8Array(cap);
		this.#group = new Uint8Array(cap);
		this.#seen = new Uint32Array(cap);
	}

	#hits(text: string, corpus: Corpus<N>): Hits | null {
		this.#settle(corpus);
		const ts = terms(text);
		if (!this.#base || !ts || ts.length === 0) return null;
		const D = this.#notes.length;
		this.#scratch(D);
		const matched = this.#matched;
		const score = this.#score;
		matched.fill(0, 0, D);
		score.fill(0, 0, D);
		const typingAt = ts.findLastIndex((t) => t.bare);
		const typed = ts[typingAt];
		if (typed) this.#markPrefixed(typed.words.at(-1)!);
		const avg = this.#live > 0 ? this.#total / this.#live : 0;
		let fewest: number[] | null = null;
		for (let i = 0; i < ts.length; i++) {
			const out = this.#matches(ts[i]!, i === typingAt);
			if (out.length === 0) return null;
			const idf = Math.log(1 + (this.#live - out.length + 0.5) / (out.length + 0.5));
			for (const d of out) {
				matched[d]!++;
				score[d]! += idf * saturate(this.#tf[d] || TITLE_WEIGHT, this.#lens[d]!, avg);
			}
			if (!fewest || out.length < fewest.length) fewest = out;
		}
		return {
			docs: fewest!.filter((d) => matched[d] === ts.length),
			typing: typed ? typed.lastLow : null
		};
	}

	#markPrefixed(p: string): void {
		const prefixed = this.#prefixed;
		prefixed.fill(0, 0, this.#notes.length);
		const base = this.#base!;
		const [lo, hi] = this.#prefixRange(p);
		const fw = base.forward;
		const notes = this.#notes;
		for (let d = 0; lo < hi && d < base.length.length; d++) {
			if (!notes[d]) continue;
			const from = this.#offset[d]!;
			const to = from + base.titleLength[d]!;
			for (let i = from; i < to; i++) {
				const r = fw[i]!;
				if (r >= lo && r < hi) {
					prefixed[d] = 1;
					break;
				}
			}
		}
		for (const [d, seq] of this.#extraDocs) {
			if (seq.words.slice(0, seq.titleLength).some((w) => w.startsWith(p))) prefixed[d] = 1;
		}
	}

	/** Sets `#tf` for each doc to its weighted count of whole matches, or 0
	    for a title-only match. */
	#matches(term: Term, typing: boolean): number[] {
		if (this.#gen >= 0x3fffffff) {
			this.#stamp.fill(0);
			this.#gen = 0;
		}
		const mark = ++this.#gen;
		const stamp = this.#stamp;
		const tf = this.#tf;
		const out: number[] = [];
		const add = (d: number, f: number) => {
			if (stamp[d] === mark) return;
			stamp[d] = mark;
			tf[d] = f;
			out.push(d);
		};
		const ws = term.words;
		if (ws.length === 1) {
			this.#postings(ws[0]!, (d, t, b) => add(d, TITLE_WEIGHT * t + b));
		} else {
			const ranks = this.#phraseRanks(ws, false);
			for (const d of this.#having(ws, false)) {
				const [t, b] = this.#runs(d, ws, ranks, false);
				if (t + b > 0) add(d, TITLE_WEIGHT * t + b);
			}
		}
		if (typing) {
			if (ws.length === 1) {
				const prefixed = this.#prefixed;
				for (let d = 0; d < this.#notes.length; d++) if (prefixed[d]) add(d, 0);
			} else {
				const ranks = this.#phraseRanks(ws, true);
				for (const d of this.#having(ws.slice(0, -1), true)) {
					if (this.#runs(d, ws, ranks, true)[0] > 0) add(d, 0);
				}
			}
		}
		const low = this.#low;
		for (let d = 0; d < low.length; d++) {
			if (this.#notes[d] && low[d]!.includes(term.low)) add(d, 0);
		}
		return out;
	}

	/** Null when no base doc can have the phrase. */
	#phraseRanks(ws: readonly string[], prefix: boolean): PhraseRanks | null {
		const first: number[] = [];
		for (const w of ws.slice(0, -1)) {
			const r = this.#rankOf(w);
			if (r < 0) return null;
			first.push(r);
		}
		const last = ws.at(-1)!;
		const r = prefix ? -1 : this.#rankOf(last);
		const [lo, hi] = prefix ? this.#prefixRange(last) : [r, r + 1];
		return lo < 0 || lo >= hi ? null : { first, lo, hi };
	}

	#runs(d: number, ws: readonly string[], ranks: PhraseRanks | null, prefix: boolean): Counts {
		const seq = this.#extraDocs.get(d);
		if (seq) {
			const tl = seq.titleLength;
			return [
				wordRuns(seq.words, 0, tl, ws, prefix),
				prefix ? 0 : wordRuns(seq.words, tl, seq.words.length, ws, false)
			];
		}
		if (!ranks) return [0, 0];
		const { forward, titleLength, length } = this.#base!;
		const { first, lo, hi } = ranks;
		const from = this.#offset[d]!;
		const mid = from + titleLength[d]!;
		return [
			rankRuns(forward, from, mid, first, lo, hi),
			prefix ? 0 : rankRuns(forward, mid, from + length[d]!, first, lo, hi)
		];
	}

	#having(ws: readonly string[], inTitle: boolean): number[] {
		const need = [...new Set(ws)];
		const D = this.#notes.length;
		const seen = this.#seen;
		seen.fill(0, 0, D);
		need.forEach((w, i) =>
			this.#postings(w, (d, t) => {
				if (seen[d] === i && (!inTitle || t > 0)) seen[d] = i + 1;
			})
		);
		const out: number[] = [];
		for (let d = 0; d < D; d++) if (seen[d] === need.length) out.push(d);
		return out;
	}

	#rankOf(w: string): number {
		const ws = this.#base!.words;
		const at = lowerBound(ws, w);
		return ws[at] === w ? at : -1;
	}

	#prefixRange(p: string): [number, number] {
		const ws = this.#base!.words;
		const lo = lowerBound(ws, p);
		let hi = lo;
		while (hi < ws.length && ws[hi]!.startsWith(p)) hi++;
		return [lo, hi];
	}

	#postings(w: string, visit: Visit): void {
		const { start, docs, title, body } = this.#base!;
		const notes = this.#notes;
		const r = this.#rankOf(w);
		for (let j = r < 0 ? 0 : start[r]!; r >= 0 && j < start[r + 1]!; j++) {
			const d = docs[j]!;
			if (notes[d]) visit(d, title[j]!, body[j]!);
		}
		this.#extra.get(w)?.forEach(([t, b], d) => visit(d, t, b));
	}

	#settle(corpus: Corpus<N>): void {
		if (!this.#base) {
			this.#firstBuild(corpus);
			return;
		}
		if (this.#compare) {
			this.#compare = false;
			this.#compareWith(corpus);
		}
		for (const id of this.#owed) {
			const d = this.#byId.get(id);
			const old = d === undefined ? undefined : this.#notes[d];
			const n = corpus.byId(id);
			if (d !== undefined && old && n && old.title === n.title && old.body === n.body) {
				this.#adopt(d, old, n);
				this.#owed.delete(id);
			}
		}
		if (this.#owed.size === 0) return;
		const extra = this.#notes.length - this.#base.length.length;
		const rebuild =
			this.#building || (!this.#failed && this.#owed.size + extra > this.#rebuildSize);
		if (rebuild) {
			this.#rebuild(corpus);
			return;
		}
		for (const id of this.#owed) this.#apply(id, corpus.byId(id));
		this.#owed.clear();
	}

	#compareWith(corpus: Corpus<N>): void {
		const notes = this.#notes;
		const present = new Uint8Array(notes.length);
		for (const n of corpus.all) {
			const d = this.#byId.get(n.id);
			const old = d === undefined ? undefined : notes[d];
			if (d === undefined || !old) {
				this.#owed.add(n.id);
				continue;
			}
			present[d] = 1;
			if (old === n) continue;
			if (old.title === n.title && old.body === n.body) this.#adopt(d, old, n);
			else this.#owed.add(n.id);
		}
		for (let d = 0; d < notes.length; d++) {
			const n = notes[d];
			if (n && !present[d]) this.#owed.add(n.id);
		}
	}

	#adopt(d: number, old: N, n: N): void {
		this.#notes[d] = n;
		if (old.updated_at !== n.updated_at) this.#when[d] = when(n);
	}

	/** A note indexed since the last build keeps its doc number, so editing one
	    note again and again doesn't grow the doc arrays. */
	#apply(id: string, n: N | undefined): void {
		let d = this.#byId.get(id);
		if (d !== undefined) {
			if (this.#notes[d]) {
				this.#live--;
				this.#total -= this.#lens[d]!;
				this.#notes[d] = undefined;
			}
			for (const w of new Set(this.#extraDocs.get(d)?.words)) {
				const docs = this.#extra.get(w);
				docs?.delete(d);
				if (docs?.size === 0) this.#extra.delete(w);
			}
			this.#extraDocs.delete(d);
			if (d < this.#base!.length.length) d = undefined;
		}
		if (!n) {
			this.#byId.delete(id);
			return;
		}
		d ??= this.#notes.length;
		const inTitle = words(n.title);
		const seq = inTitle.concat(words(n.body));
		const counts = new Map<string, Counts>();
		seq.forEach((w, i) => {
			let c = counts.get(w);
			if (!c) counts.set(w, (c = [0, 0]));
			c[i < inTitle.length ? 0 : 1]++;
		});
		for (const [w, c] of counts) {
			let docs = this.#extra.get(w);
			if (!docs) this.#extra.set(w, (docs = new Map()));
			docs.set(d, c);
		}
		this.#extraDocs.set(d, { words: seq, titleLength: inTitle.length });
		this.#notes[d] = n;
		this.#low[d] = lowTitle(n);
		this.#lens[d] = seq.length;
		this.#when[d] = when(n);
		this.#byId.set(id, d);
		this.#live++;
		this.#total += seq.length;
	}

	#firstBuild(corpus: Corpus<N>): void {
		if (!this.#base && !this.#building && !this.#failed && corpus.all.length > 0) {
			this.#rebuild(corpus);
		}
	}

	#rebuild(corpus: Corpus<N>): void {
		if (this.#building) return;
		this.#building = true;
		const posted = corpus.all.slice();
		let built: Promise<Base>;
		try {
			built = this.#build(posted);
		} catch (err) {
			built = Promise.reject(err);
		}
		built.then(
			(base) => this.#swap(base, posted),
			(err: unknown) => {
				this.#building = false;
				this.#failed = true;
				recordError('word index: the build failed', err);
				if (!this.#base) this.#onFail?.();
			}
		);
	}

	/** The notes posted for the build may have changed since, so the next
	    read compares them with the corpus. */
	#swap(base: Base, posted: N[]): void {
		this.#base = base;
		this.#building = false;
		const n = posted.length;
		this.#offset = new Uint32Array(n + 1);
		for (let d = 0; d < n; d++) this.#offset[d + 1] = this.#offset[d]! + base.length[d]!;
		const notes: (N | undefined)[] = posted;
		this.#notes = notes;
		this.#low = posted.map(lowTitle);
		this.#lens = Array.from(base.length);
		this.#when = posted.map(when);
		this.#byId = new Map();
		this.#live = 0;
		this.#total = 0;
		for (let d = 0; d < n; d++) {
			const id = posted[d]!.id;
			const earlier = this.#byId.get(id);
			if (earlier !== undefined) {
				notes[earlier] = undefined;
				this.#live--;
				this.#total -= this.#lens[earlier]!;
			}
			this.#byId.set(id, d);
			this.#live++;
			this.#total += this.#lens[d]!;
		}
		this.#extra.clear();
		this.#extraDocs.clear();
		this.#owed.clear();
		this.#compare = true;
		this.#onSwap?.();
	}
}

function saturate(f: number, len: number, avg: number): number {
	return (f * (K1 + 1)) / (f + K1 * (1 - B + (B * len) / (avg || 1)));
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
