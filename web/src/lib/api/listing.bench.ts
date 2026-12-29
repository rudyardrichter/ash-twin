import { bench, describe } from 'vitest';

import { makeCorpus } from '$lib/bench/corpus';

import { createApiSource } from './client';

const NOTES = 10_000;
const USER = 'u-bench';

const rows = makeCorpus(NOTES).map((n, i) => ({
	...n,
	owner: USER,
	updated_by: USER,
	titled: true,
	seq: i,
	private: false,
	shared: false
}));
const body = new TextEncoder().encode(JSON.stringify({ notes: rows, cursor: NOTES, total: NOTES }));
globalThis.fetch = async () =>
	new Response(body, { headers: { 'content-type': 'application/json' } });

const source = createApiSource();

describe('listing', () => {
	bench(
		`plain/${NOTES}`,
		async () => {
			const { notes } = await source.list();
			if (notes.length !== NOTES) throw new Error(`listed ${notes.length} of ${NOTES} rows`);
		},
		{ time: 2_000 }
	);
});
