import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { wikilinkTitles } from './md';
import { NotesStore } from './store.svelte';
import type { NewNote, Note, NotesSource } from './types';

// Counts parses, to check that a note whose body didn't change isn't read again.
vi.mock('./md', async (importOriginal) => {
	const md = await importOriginal<typeof import('./md')>();
	return { ...md, wikilinkTitles: vi.fn(md.wikilinkTitles) };
});
const parses = vi.mocked(wikilinkTitles);

function note(id: string, over: Partial<Note> = {}): Note {
	return {
		id,
		title: id,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		...over
	};
}

const inert: NotesSource = {
	list: async () => ({ notes: [], cached: false, cursor: 0 }),
	get: async () => note('unused'),
	create: async (input: NewNote) => note('created', { title: input.title }),
	update: async () => note('unused'),
	delete: async () => {},
	neighbors: () => Promise.reject(new Error('no graph')),
	discover: () => Promise.reject(new Error('no graph')),
	discoverTitle: () => Promise.reject(new Error('no graph')),
	titles: async () => ({ titles: [], people: [] }),
	people: async () => [],
	delta: async (since) => ({ notes: [], tombstones: [], cursor: since }),
	follow: () => () => {}
};

function storeWith(all: Note[]): NotesStore {
	const store = new NotesStore(inert);
	store.all = all;
	return store;
}

const ids = (ns: Note[]) => ns.map((n) => n.id);

describe('corpus link index', () => {
	beforeEach(() => {
		parses.mockClear();
	});

	it('backlinks_are_exact: a longer title is not a backlink, a case variant is', () => {
		const store = storeWith([
			note('foo', { title: 'Foo' }),
			note('foobar', { title: 'Foo bar' }),
			note('near', { body: 'see [[Foo bar]]' }),
			note('exact', { body: 'see [[foo]] then [[FOO]] again' }),
			note('coded', { body: '`[[Foo]]` is code' }),
			note('self', { title: 'Self', body: 'see [[Self]]' })
		]);

		expect(ids(store.backlinksOf(store.byId('foo')!))).toEqual(['exact']);
		expect(ids(store.backlinksOf(store.byId('foobar')!))).toEqual(['near']);
		expect(store.backlinksOf(store.byId('self')!)).toEqual([]);
	});

	it('reverse_index_is_incremental: an edit only re-reads the note that changed', () => {
		const store = storeWith([
			note('a', { title: 'A', body: 'see [[B]]' }),
			note('b', { title: 'B', body: 'see [[C]]' }),
			note('c', { title: 'C', body: 'no links' })
		]);
		expect(ids(store.backlinksOf(store.byId('b')!))).toEqual(['a']);
		parses.mockClear();

		store.patchLocal('a', 'see [[C]] now', 'edit');

		expect(store.backlinksOf(store.byId('b')!)).toEqual([]);
		expect(ids(store.backlinksOf(store.byId('c')!))).toEqual(['a', 'b']);
		expect(parses.mock.calls).toEqual([['see [[C]] now']]);
	});

	it('a refreshed corpus of equal bodies reads none of them again', () => {
		const store = storeWith([
			note('a', { title: 'A', body: 'see [[B]]' }),
			note('b', { title: 'B', body: 'see [[A]]' })
		]);
		expect(ids(store.backlinksOf(store.byId('a')!))).toEqual(['b']);
		parses.mockClear();

		store.all = store.all.map((n) => ({ ...n }));

		expect(ids(store.backlinksOf(store.byId('a')!))).toEqual(['b']);
		expect(parses.mock.calls).toEqual([]);
	});

	it("a title-only change doesn't read a body and moves the note under its new title", () => {
		const store = storeWith([
			note('a', { title: 'A', body: 'see [[B]]' }),
			note('b', { title: 'B' })
		]);
		expect(ids(store.backlinksOf(store.byId('b')!))).toEqual(['a']);
		parses.mockClear();

		store.patchMeta('a', { title: 'Renamed' }, 'edit');

		expect(store.byTitle('A')).toBeUndefined();
		expect(store.byTitle('renamed')?.id).toBe('a');
		expect(ids(store.backlinksOf(store.byId('b')!))).toEqual(['a']);
		expect(parses.mock.calls).toEqual([]);
	});

	it('byTitle_matches_linear_scan: create, rename, delete, duplicates, case', async () => {
		const linear = (all: Note[], title: string) => {
			const t = title.toLowerCase();
			return all.find((n) => n.title.toLowerCase() === t);
		};
		const probes = ['Alpha', 'alpha', 'ALPHA', 'Beta', 'gamma', 'GAMMA', 'Delta', 'renamed', ''];
		const store = storeWith([
			note('a', { title: 'Alpha' }),
			note('b', { title: 'Beta' }),
			note('c', { title: 'GAMMA' })
		]);
		const agrees = () => {
			for (const p of probes) expect(store.byTitle(p)).toBe(linear(store.all, p));
		};

		agrees();
		store.insertLocal(note('d', { title: 'Delta' }));
		agrees();
		store.insertLocal(note('dup', { title: 'ALPHA' }));
		agrees();
		store.patchMeta('a', { title: 'renamed' }, 'edit');
		agrees();
		await store.delete('dup');
		agrees();
	});

	it("backlinksOf doesn't read a body per call: the index reads each one once", () => {
		let reads = 0;
		const counted = (id: string, title: string, body: string): Note => ({
			...note(id, { title }),
			get body() {
				reads++;
				return body;
			}
		});
		const store = storeWith([
			counted('t', 'Target', 'no links'),
			counted('x', 'X', 'see [[Target]]'),
			counted('y', 'Y', 'see [[Other]]')
		]);
		const target = store.byId('t')!;

		expect(ids(store.backlinksOf(target))).toEqual(['x']);
		expect(reads).toBeGreaterThan(0);

		reads = 0;
		for (let i = 0; i < 5; i++) store.backlinksOf(target);
		expect(reads).toBe(0);
	});

	it('a consumer derived over backlinksOf follows an edit and a replaced corpus', () => {
		const store = storeWith([note('t', { title: 'Target' }), note('x', { body: 'no links' })]);
		const target = store.byId('t')!;
		const seen: string[][] = [];
		const stop = $effect.root(() => {
			const backs = $derived(store.backlinksOf(target));
			$effect(() => {
				seen.push(ids(backs));
			});
		});

		flushSync();
		expect(seen).toEqual([[]]);

		store.patchLocal('x', 'see [[Target]]', 'edit');
		flushSync();
		expect(seen.at(-1)).toEqual(['x']);

		store.all = [...store.all, note('y', { body: 'also [[target]]' })];
		flushSync();
		expect(seen.at(-1)).toEqual(['x', 'y']);

		stop();
	});

	it('a body whose parse throws loses its own links, no others, and is read again', () => {
		const store = storeWith([
			note('hub', { title: 'Hub' }),
			note('deep', { title: 'Deep', body: 'no links' }),
			note('other', { title: 'Other', body: 'see [[Hub]]' })
		]);
		expect(ids(store.backlinksOf(store.byId('hub')!))).toEqual(['other']);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

		store.patchLocal('deep', 'see [[Hub]] from too deep', 'edit');
		parses.mockImplementationOnce(() => {
			throw new RangeError('Maximum call stack size exceeded');
		});

		expect(ids(store.backlinksOf(store.byId('hub')!))).toEqual(['other']);
		expect(store.byId('deep')?.body).toBe('see [[Hub]] from too deep');
		expect(logged).toHaveBeenCalledOnce();

		store.all = [...store.all];
		expect(ids(store.backlinksOf(store.byId('hub')!))).toEqual(['deep', 'other']);
		logged.mockRestore();
	});

	it('byTitle settles no body, backlinksOf settles the ones with links', () => {
		const store = storeWith([
			note('a', { title: 'A', body: 'see [[B]]' }),
			note('b', { title: 'B', body: 'no links' })
		]);

		expect(store.byTitle('b')?.id).toBe('b');
		expect(parses.mock.calls).toEqual([]);

		expect(ids(store.backlinksOf(store.byId('b')!))).toEqual(['a']);
		expect(parses.mock.calls).toEqual([['see [[B]]']]);
	});
});
