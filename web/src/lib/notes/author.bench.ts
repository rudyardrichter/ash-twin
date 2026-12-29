import { bench, describe } from 'vitest';

import { makeCorpus } from '$lib/bench/corpus';
import { withOwners } from './author';
import { notes } from './store.svelte';
import type { Hit, Note } from './types';

const ME = 'u-me';

const rowsOf = (corpus: Note[]): Hit[] =>
	corpus.map(({ id, owner, title, tags, updated_at }) => ({
		id,
		owner,
		title,
		tags,
		updated_at,
		snippet: '',
		draft: false
	}));

// The first read after a corpus is set builds the index. Read once here so
// the bench times withOwners alone.
function install(corpus: Note[]) {
	return () => {
		notes.me = ME;
		notes.all = corpus;
		notes.twins();
	};
}

describe('author', () => {
	for (const n of [100, 1_000, 10_000]) {
		const lone = makeCorpus(n).map((note, i) => ({ ...note, owner: i % 3 === 0 ? 'u-them' : ME }));
		const twinned = lone.map((note, i) =>
			i % 100 === 99 ? { ...note, owner: 'u-them', title: lone[i - 1]!.title } : note
		);
		const loneRows = rowsOf(lone);
		const twinnedRows = rowsOf(twinned);

		bench(
			`withOwners/no_twins/${n}`,
			() => {
				withOwners(loneRows);
			},
			{ setup: install(lone) }
		);
		bench(
			`withOwners/twins/${n}`,
			() => {
				withOwners(twinnedRows);
			},
			{ setup: install(twinned) }
		);
	}
});
