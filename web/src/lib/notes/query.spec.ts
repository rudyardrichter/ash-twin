// The Rust side reads docs/query-language.vectors.json too, so read vectors
// from it; don't copy them here.

import { describe, expect, it } from 'vitest';

import vectors from '../../../../docs/query-language.vectors.json';

import { carriesAll, classify, freeText, normalize, tagRun, type Query } from './query';
import { NotesStore } from './store.svelte';
import type { Note, NotesSource } from './types';

interface ClassVector {
	q: string;
	class: string;
	form?: string;
	tag?: string;
	tags?: string[];
	tail?: string;
}

const classification = vectors.classification as ClassVector[];
const evaluation = vectors.evaluation as { q: string; expect: string[] }[];
const counts = vectors.counts as { q: string; expect: number }[];

const inert: NotesSource = {
	list: async () => ({ notes: [], cached: false, cursor: 0 }),
	get: async () => {
		throw new Error('vector store never fetches');
	},
	create: async () => {
		throw new Error('vector store never creates');
	},
	update: async () => {
		throw new Error('vector store never updates');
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

const store = new NotesStore(inert);
store.all = vectors.corpus.notes as Note[];

const LENS_FORMS = new Set(['title', 'text', 'created', 'updated']);
const pending = (q: string) =>
	/^(?:title|text|created|updated):/.test(q) && classify(q).kind === 'free';

const FORM: Record<Query['kind'], string | undefined> = {
	all: 'all',
	untagged: 'untagged',
	tag: 'tag',
	and: 'and',
	reserved: 'reserved',
	free: undefined
};

const posture = (c: Query) => (freeText(c) === null ? 'structured' : 'free');

describe('classify: the classification vectors', () => {
	for (const v of classification) {
		if (pending(v.q)) continue;
		it(`${JSON.stringify(v.q)} is ${v.class}/${v.form ?? 'free text'}`, () => {
			const c = classify(v.q);
			expect(FORM[c.kind]).toBe(v.form);
			expect(posture(c)).toBe(v.class);
			if (c.kind === 'tag') expect(c.name).toBe(v.tag);
			if (c.kind === 'and') {
				expect(c.tags).toEqual(v.tags);
				expect(c.tail).toBe(v.tail ?? '');
			}
		});
	}
});

describe('the lens classes wait for their own PR', () => {
	it('a valid title:, text:, created: or updated: value classifies free', () => {
		const held = classification.filter((v) => LENS_FORMS.has(v.form ?? ''));
		expect(held.length).toBeGreaterThan(0);
		for (const v of held) expect(classify(v.q)).toEqual({ kind: 'free', text: v.q });
	});

	it('and nothing else is held back: the skipped set is exactly those forms', () => {
		for (const v of classification) expect(pending(v.q)).toBe(LENS_FORMS.has(v.form ?? ''));
	});
});

describe('store.match: the evaluation vectors', () => {
	for (const v of evaluation) {
		if (pending(v.q)) continue;
		it(`${JSON.stringify(v.q)} evaluates to [${v.expect.join(',')}]`, () => {
			expect(store.match(v.q).map((n) => n.id)).toEqual(v.expect);
		});
	}

	for (const v of counts) {
		if (pending(v.q)) continue;
		it(`${JSON.stringify(v.q)} counts ${v.expect}`, () => {
			expect(store.match(v.q).length).toBe(v.expect);
			expect(store.count(v.q)).toBe(v.expect);
		});
	}
});

describe('normalize', () => {
	it('strips the four whitespace characters the language has, at both ends', () => {
		expect(normalize('\t\r\n tag:a \n\r\t')).toBe('tag:a');
	});

	it('keeps U+00A0 and U+FEFF, ordinary characters that native trim() eats', () => {
		expect(normalize('\u00a0tag:a\ufeff')).toBe('\u00a0tag:a\ufeff');
	});

	it('leaves interior whitespace alone', () => {
		expect(normalize(' tag:a  tag:b  x ')).toBe('tag:a  tag:b  x');
	});
});

describe('tagRun', () => {
	it('ends where the tail begins, so a term splices at that offset', () => {
		const run = tagRun('tag:a tag:b  piranesi tag:c');
		expect(run.tags).toEqual(['a', 'b']);
		expect(run.end).toBe(13);
		expect('tag:a tag:b  piranesi tag:c'.slice(run.end)).toBe('piranesi tag:c');
	});

	it('ends at the string when the run is the whole query', () => {
		expect(tagRun('tag:a tag:-')).toEqual({ tags: ['a', '-'], end: 11 });
	});

	it('is empty, at the first token, when no term leads', () => {
		expect(tagRun('  piranesi tag:a')).toEqual({ tags: [], end: 2 });
	});
});

describe('carriesAll', () => {
	const note = (tags: string[]) => ({ tags });

	it('is byte-exact per term', () => {
		expect(carriesAll(note(['botc']), ['botc'], null)).toBe(true);
		expect(carriesAll(note(['botc']), ['BOTC'], null)).toBe(false);
	});

	it('takes every term, not any', () => {
		expect(carriesAll(note(['botc', 'reading']), ['botc', 'reading'], null)).toBe(true);
		expect(carriesAll(note(['botc']), ['botc', 'reading'], null)).toBe(false);
	});

	it('only passes `-` on a note with no tags at all', () => {
		expect(carriesAll(note([]), ['-'], null)).toBe(true);
		expect(carriesAll(note(['botc']), ['-'], null)).toBe(false);
	});

	it('holds an empty run against everything: the run is a filter, not a query', () => {
		expect(carriesAll(note(['botc']), [], null)).toBe(true);
	});
});

describe('store.match: a tag run with a tail', () => {
	it('intersects the hits of the tail with the run', () => {
		expect(store.match('tag:botc madness').map((n) => n.id)).toEqual(['n4', 'n1']);
		expect(store.match('tag:reading madness').map((n) => n.id)).toEqual(['n4']);
	});

	it('folds case in the tail and not in the terms', () => {
		expect(store.match('tag:botc MADNESS').map((n) => n.id)).toEqual(['n4', 'n1']);
		expect(store.match('tag:BOTC madness')).toEqual([]);
	});

	it('takes the words of the tail in any order, whatever the space between them', () => {
		expect(store.match('tag:reading prose is spare').map((n) => n.id)).toEqual(['n2']);
		expect(store.match('tag:reading prose  is spare').map((n) => n.id)).toEqual(['n2']);
		expect(store.match('tag:reading spare prose').map((n) => n.id)).toEqual(['n2']);
		expect(store.match('tag:reading "is prose"')).toEqual([]);
	});

	it('answers a tail after the untagged term too', () => {
		expect(store.match('tag:- radiator').map((n) => n.id)).toEqual(['n3']);
	});
});
