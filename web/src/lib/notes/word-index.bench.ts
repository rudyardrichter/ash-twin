// Each query goes through `search`, so it includes the title scan, the sort
// and the read that applies owed notes.

import { bench, describe } from 'vitest';

import { COMMON_WORD, RARE_WORD, makeBody, makeCorpus, rng } from '$lib/bench/corpus';
import { WordIndex, buildWordIndex, type Corpus, type Indexed } from './word-index';

function corpusOf(all: Indexed[]): Corpus {
	const ids = new Map(all.map((n) => [n.id, n]));
	return { all, byId: (id) => ids.get(id) };
}

async function indexOf(corpus: Corpus): Promise<WordIndex> {
	const idx = new WordIndex({ build: async (ns) => buildWordIndex(ns) });
	idx.replaced(corpus);
	await new Promise((r) => setTimeout(r, 0));
	return idx;
}

/** About 2,000 words. */
const longBody = (seed: number, i: number, n: number) =>
	Array.from({ length: 16 }, (_, k) => makeBody(rng(seed + k), i, n)).join('\n');

function gauss(rand: () => number): number {
	let u = 0;
	while (u === 0) u = rand();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

function makeVocab(size: number, rand: () => number): string[] {
	const first = 'tsacpbmdfrhilwegonuvkjyqzx';
	const rest = 'etaoinshrdlcumwfgypbvkjxqz';
	const seen = new Set<string>();
	while (seen.size < size) {
		let w = first[Math.floor(rand() * rand() * first.length)]!;
		for (let i = 3 + Math.floor(rand() * 7); i > 1; i--) {
			w += rest[Math.floor(rand() * rand() * rest.length)]!;
		}
		seen.add(w);
	}
	return [...seen];
}

function zipf(rand: () => number, size: number): () => number {
	const cdf = new Float64Array(size);
	let acc = 0;
	for (let r = 0; r < size; r++) cdf[r] = acc += 1 / (r + 1);
	return () => {
		const x = rand() * acc;
		let lo = 0;
		let hi = size - 1;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (cdf[mid]! < x) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	};
}

function naturalCorpus(n: number): { notes: Indexed[]; vocab: string[] } {
	const rand = rng(7);
	const vocab = makeVocab(20_000, rand);
	const pick = zipf(rand, vocab.length);
	const notes: Indexed[] = [];
	for (let i = 0; i < n; i++) {
		const title: string[] = [];
		for (let k = 1 + Math.floor(rand() * 4); title.length < k;) {
			const r = pick();
			if (r >= 30) title.push(vocab[r]!);
		}
		const count = Math.min(5000, Math.max(3, Math.round(Math.exp(Math.log(120) + gauss(rand)))));
		const parts: string[] = [];
		for (let w = 0; w < count; w++) parts.push(vocab[pick()]!, w % 12 === 11 ? '\n' : ' ');
		notes.push({
			id: `nat${String(i).padStart(8, '0')}`,
			title: title.join(' '),
			body: parts.join(''),
			updated_at: new Date(Date.UTC(2026, 0, 1) + Math.floor(rand() * n) * 61_000).toISOString()
		});
	}
	return { notes, vocab };
}

function commonInside(notes: readonly Indexed[]): string {
	const seen = new Map<string, number>();
	for (const n of notes) {
		for (const w of n.title.split(' ')) {
			for (let i = 1; i + 2 <= w.length; i++) {
				const pair = w.slice(i, i + 2);
				seen.set(pair, (seen.get(pair) ?? 0) + 1);
			}
		}
	}
	return [...seen].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

const scaled = await Promise.all(
	[1_000, 10_000].map(async (n) => {
		const notes = makeCorpus(n);
		const mid = Math.floor(n / 2);
		// Every corpus is built up front, so no copy of the array is timed.
		const edits = [0, 1].map((k) => {
			const all = [...notes];
			all[mid] = { ...notes[mid]!, body: longBody(0xed17 + 100 * k, mid, n) };
			return corpusOf(all);
		});
		// A refetch parses JSON, so its strings are new too and compare by content.
		const refetched = [0, 1].map(() =>
			corpusOf(JSON.parse(JSON.stringify(edits[0]!.all)) as Indexed[])
		);
		return { n, notes, idx: await indexOf(edits[0]!), edits, refetched, id: notes[mid]!.id };
	})
);

const natural = naturalCorpus(10_000);
const naturalCorpusOf = corpusOf(natural.notes);
const naturalIdx = await indexOf(naturalCorpusOf);
const [first, second] = natural.vocab;

describe('words', () => {
	for (const { n, notes, idx, edits, refetched, id } of scaled) {
		bench(`build/${n}`, () => {
			buildWordIndex(notes);
		});
		bench(`query_common/${n}`, () => {
			idx.search(COMMON_WORD, edits[0]!);
		});
		// `no` is a prefix of a word in every title.
		bench(`query_prefix/${n}`, () => {
			idx.search('no', edits[0]!);
		});
		// Both words are in almost every body.
		bench(`query_phrase/${n}`, () => {
			idx.search('"garden lantern"', edits[0]!);
		});
		let turn = 0;
		bench(`refresh/${n}`, () => {
			const corpus = refetched[turn++ % 2]!;
			idx.replaced(corpus);
			idx.count(RARE_WORD, corpus);
		});
		let flip = 0;
		bench(`edit/${n}`, () => {
			idx.owe(id);
			idx.search(RARE_WORD, edits[++flip % 2]!);
		});
	}

	const inside = commonInside(natural.notes);
	bench('natural/query_common/10000', () => {
		naturalIdx.search(first!, naturalCorpusOf);
	});
	bench('natural/query_letter/10000', () => {
		naturalIdx.search('t', naturalCorpusOf);
	});
	bench('natural/query_phrase/10000', () => {
		naturalIdx.search(`"${first} ${second}"`, naturalCorpusOf);
	});
	bench('natural/query_title_inside/10000', () => {
		naturalIdx.search(inside, naturalCorpusOf);
	});
	bench('natural/count_common/10000', () => {
		naturalIdx.count(first!, naturalCorpusOf);
	});
});
