// In match(), free text reads the word index and every other class reads the
// whole loaded corpus. byId, byTitle and backlinksOf read the link index, so
// the index/ group is what scales for them.

import { bench, describe } from 'vitest';

import { COMMON_WORD, RARE_WORD, makeBody, makeCorpus, rng, title } from '$lib/bench/corpus';
import { buildIndex, emptyIndex, patchIndex, prependIndex, settleLinks } from './links';
import { NotesStore } from './store.svelte';
import type { NotesSource } from './types';
import { swapped } from './word-index-testing';

const inert: NotesSource = {
	list: async () => ({ notes: [], cached: false, cursor: 0 }),
	get: async () => {
		throw new Error('bench store never fetches');
	},
	create: async () => {
		throw new Error('bench store never creates');
	},
	update: async () => {
		throw new Error('bench store never updates');
	},
	delete: async () => {},
	neighbors: () => Promise.reject(new Error('no graph')),
	discover: () => Promise.reject(new Error('no graph')),
	discoverTitle: () => Promise.reject(new Error('no graph')),
	titles: async () => ({ titles: [], people: [] }),
	people: async () => [],
	delta: async (since) => ({ notes: [], tombstones: [], cursor: since }),
	follow: () => () => {}
};

const stores = await Promise.all(
	[100, 1_000, 10_000].map(async (n) => {
		const store = new NotesStore(inert);
		store.all = makeCorpus(n);
		await swapped(store);
		return { n, store };
	})
);

describe('store', () => {
	for (const { n, store } of stores) {
		const target = store.all[Math.floor(n / 2)]!;

		bench(`match/blank/${n}`, () => {
			store.match('');
		});
		bench(`match/text_common/${n}`, () => {
			store.match(COMMON_WORD);
		});
		bench(`match/text_rare/${n}`, () => {
			store.match(RARE_WORD);
		});
		bench(`count/text_common/${n}`, () => {
			store.count(COMMON_WORD);
		});
		bench(`match/tag/${n}`, () => {
			store.match('tag:inbox');
		});
		bench(`match/and/${n}`, () => {
			store.match('tag:botc tag:ref');
		});
		// settles the index; index/cold times the cold build
		store.backlinksOf(target);
		bench(`backlinksOf/${n}`, () => {
			store.backlinksOf(target);
		});
		bench(`byTitle/${n}`, () => {
			store.byTitle(title(n - 1));
		});
		bench(`byId/${n}`, () => {
			store.byId(target.id);
		});
		bench(`index/cold/${n}`, () => {
			settleLinks(buildIndex(store.all, emptyIndex()));
		});
		const warm = buildIndex(store.all, emptyIndex());
		settleLinks(warm);
		const mid = Math.floor(n / 2);
		const edits = [0, 1].map((k) => {
			const next = [...store.all];
			next[mid] = { ...target, body: makeBody(rng(0xed17 + k), mid, n) };
			return next;
		});
		let flip = 0;
		bench(`index/edit/${n}`, () => {
			patchIndex(warm, edits[flip++ % 2]!, target.id);
			settleLinks(warm);
		});
		// A refresh makes a new object per row with every body equal, so the build
		// walks the corpus and doesn't read a body.
		const refetched = [0, 1].map(() => store.all.map((m) => ({ ...m })));
		const settled = buildIndex(store.all, emptyIndex());
		settleLinks(settled);
		bench(`index/refresh/${n}`, () => {
			settleLinks(buildIndex(refetched[flip++ % 2]!, settled));
		});
		// The deletes undo the prepend, so every run prepends onto the same index.
		const front = [{ ...target, id: 'made', title: 'Made' }, ...store.all];
		const fronted = buildIndex(store.all, emptyIndex());
		bench(`index/prepend/${n}`, () => {
			prependIndex(fronted, front);
			fronted.pos.delete('made');
			fronted.readings.delete('made');
			fronted.byTitle.delete('made');
		});
	}
});
