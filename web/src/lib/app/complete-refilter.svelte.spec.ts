import { currentCompletions, completionStatus } from '@codemirror/autocomplete';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';

import { makeCorpus, rng } from '$lib/bench/corpus';

import type { Note } from '$lib/notes/types';
import { wikilinkCompletion } from './complete';
import { linkTargets, rankTargets } from './link-complete';

// The result's `update` re-ranks the corpus inside the typing transaction,
// so this times the dispatch of a real view. Vitest's `bench` can't time it;
// its per-arm hooks rebuild the editor around each iteration.

const WORDS = ['garden', 'ledger', 'harbor', 'sketch', 'lantern', 'timber', 'meadow', 'cipher'];

/** makeCorpus titles share one prefix, so nothing is eliminated. */
function diverse(notes: readonly Note[]): Note[] {
	const rand = rng(0xd1ce5eed);
	return notes.map((n, i) => ({
		...n,
		title: `${WORDS[i % WORDS.length]} ${WORDS[Math.floor(rand() * WORDS.length)]} ${i}`
	}));
}

/** Only one editor may be alive at a time; the popup closes when its view
    loses focus. */
async function refilterCost(notes: readonly Note[], prefix: string, swap: [string, string]) {
	const host = document.createElement('div');
	document.body.append(host);
	const view = new EditorView({
		doc: '',
		parent: host,
		extensions: [wikilinkCompletion({ notes: () => notes, self: '' })]
	});
	view.focus();
	for (const ch of `[[${prefix}${swap[0]}`) {
		const at = view.state.doc.length;
		view.dispatch({
			changes: { from: at, insert: ch },
			selection: { anchor: at + 1 },
			userEvent: 'input.type'
		});
	}
	await new Promise((r) => setTimeout(r, 300));
	let flip = 0;
	const swapLast = () => {
		const at = view.state.doc.length;
		const t0 = performance.now();
		view.dispatch({
			changes: { from: at - 1, to: at, insert: swap[++flip % 2] },
			selection: { anchor: at },
			userEvent: 'input.type'
		});
		return performance.now() - t0;
	};
	for (let i = 0; i < 20; i++) swapLast();
	// An odd total ends on swap[1], so a popup that never re-ranked still
	// lists swap[0]'s matches.
	const samples = Array.from({ length: 121 }, swapLast).sort((a, b) => a - b);
	const out = {
		status: completionStatus(view.state),
		survivors: currentCompletions(view.state).length,
		query: prefix + swap[1],
		median: samples[60],
		p95: samples[114]
	};
	view.destroy();
	host.remove();
	return out;
}

const matches = (notes: readonly Note[], query: string) =>
	rankTargets(query, linkTargets(notes, '', 0)).length;

// No timing thresholds; they would fail on a loaded CI box. The asserts check
// that each run times a real re-rank, not an update that does nothing.
describe('re-filtering inside a `[[`', () => {
	it('keeps the popup open across the whole run, at 1k notes', async () => {
		const r = await refilterCost(makeCorpus(1_000), 'Bench Not', ['e', 'E']);
		expect(r.status).toBe('active');
		expect(r.survivors).toBe(1_000);
		expect(r.median).toBeGreaterThan(0);
	});

	it('scores every note, so a diverse corpus still pays for all of it', async () => {
		const notes = diverse(makeCorpus(10_000));
		const r = await refilterCost(notes, 'garde', ['n', 'N']);
		expect(r.status).toBe('active');
		expect(r.survivors).toBe(matches(notes, r.query));
		expect(r.survivors).toBeLessThan(5_000);
		expect(r.median).toBeGreaterThan(0);
	});

	it('re-ranks nearly the whole corpus on one letter', async () => {
		const notes = diverse(makeCorpus(10_000));
		expect(matches(notes, 'a')).not.toBe(matches(notes, 'e'));
		const r = await refilterCost(notes, '', ['e', 'a']);
		expect(r.status).toBe('active');
		expect(r.survivors).toBe(matches(notes, r.query));
		expect(r.median).toBeGreaterThan(0);
	});
});
