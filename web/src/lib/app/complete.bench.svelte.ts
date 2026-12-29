import { bench, describe } from 'vitest';

import { makeCorpus } from '$lib/bench/corpus';

import { titleOptions } from './complete';
import { linkTargets } from './link-complete';

const corpora = [1_000, 10_000].map((n) => {
	const corpus = makeCorpus(n);
	const now = Date.now();
	return { n, corpus, rank: titleOptions(linkTargets(corpus, '', now), now) };
});

describe('linkTargets', () => {
	for (const { n, corpus } of corpora) {
		bench(String(n), () => void linkTargets(corpus, '', Date.now()));
	}
});

describe('titleOptions', () => {
	for (const { n, rank } of corpora) {
		bench(`substring/${n}`, () => void rank('note'));
		bench(`one letter/${n}`, () => void rank('e'));
	}
});
