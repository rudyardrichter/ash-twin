// A list builds a snippet for every hit when its query changes, which on the
// phone is each keystroke.

import { bench, describe } from 'vitest';

import { COMMON_WORD, makeCorpus } from '$lib/bench/corpus';
import { preview, previewLine, snippetFor } from './snippet';

const bodies = makeCorpus(10_000).map((n) => n.body);

describe('snippets', () => {
	// The common word is at the end of every body, so each search reads nearly a whole body.
	bench('common/10000', () => {
		const snippet = snippetFor(COMMON_WORD);
		for (const body of bodies) snippet(body);
	});

	// Every body of the corpus starts with a heading, so none takes the path for plain text.
	bench('preview/10000', () => {
		for (const body of bodies) preview(body);
	});

	bench('previewLine/10000', () => {
		for (const body of bodies) previewLine(body);
	});
});
