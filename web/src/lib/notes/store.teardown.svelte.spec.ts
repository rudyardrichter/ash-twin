import { describe, expect, it } from 'vitest';

import { NotesStore } from './store.svelte';
import { teardownAfter } from './teardown-testing.svelte';
import type { Note, NotesSource } from './types';
import { swapped } from './word-index-testing';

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
	create: async () => note('unused'),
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

describe('a read of the store during a teardown', () => {
	it('gets the old value of plain state from Svelte, which this suite relies on', () => {
		let shown = $state.raw(['a', 'b']);
		const read = () => shown;
		let seen: string[] = [];
		teardownAfter(
			() => (shown = ['b']),
			() => (seen = read())
		);
		expect(seen).toEqual(['a', 'b']);
		expect(read()).toEqual(['b']);
	});

	it('leaves a note that is put in front after a discard findable', () => {
		const store = storeWith([note('a'), note('b')]);
		store.insertLocal(note('blank', { titled: false }));
		expect(store.byId('blank')?.id).toBe('blank');

		teardownAfter(
			() => void store.discard('blank', false),
			() => void store.byId('blank')
		);
		expect(store.byId('blank')).toBeUndefined();

		store.insertLocal(note('next', { titled: false }));
		expect(store.byId('next')?.id).toBe('next');
		expect(ids(store.all)).toEqual(['next', 'a', 'b']);
	});

	it('leaves the notes in front of a deleted note findable', () => {
		const store = storeWith([note('a'), note('b'), note('c')]);
		expect(store.byId('b')?.id).toBe('b');

		teardownAfter(
			() => void store.discard('b', false),
			() => void store.byId('b')
		);

		expect(store.byId('a')?.id).toBe('a');
		expect(store.byId('c')?.id).toBe('c');
		expect(store.byId('b')).toBeUndefined();
		expect(store.byTitle('a')?.id).toBe('a');
		expect(store.isDraft('a')).toBe(false);
	});

	it('answers for the corpus that was written', () => {
		const store = storeWith([note('a'), note('b')]);
		let seen: (Note | undefined)[] = [];
		let all: string[] = [];
		teardownAfter(
			() => void store.discard('a', false),
			() => {
				seen = [store.byId('a'), store.byId('b'), store.byTitle('a')];
				all = ids(store.all);
			}
		);
		expect(seen.map((n) => n?.id)).toEqual([undefined, 'b', undefined]);
		expect(all).toEqual(['b']);
	});

	it('does not leave a deleted note as a backlink', () => {
		const store = storeWith([
			note('src', { body: 'see [[Target]]' }),
			note('other', { body: 'see [[Target]] too' }),
			note('target', { title: 'Target' })
		]);
		const target = store.byId('target')!;
		expect(ids(store.backlinksOf(target))).toEqual(['src', 'other']);

		teardownAfter(
			() => void store.discard('src', false),
			() => void store.backlinksOf(target)
		);

		expect(ids(store.backlinksOf(target))).toEqual(['other']);
	});
});

describe('a write to the store during a teardown', () => {
	it('does not put back a note that the batch deleted', () => {
		const store = storeWith([note('a'), note('b', { body: 'old' })]);
		teardownAfter(
			() => void store.discard('a', false),
			() => store.patchLocal('b', 'new', 'copy')
		);
		expect(ids(store.all)).toEqual(['b']);
		expect(store.byId('b')?.body).toBe('new');
		expect(store.byId('a')).toBeUndefined();
	});

	it('does not undo a write that the batch made to another note', () => {
		const store = storeWith([note('a', { body: 'old' }), note('b')]);
		teardownAfter(
			() => store.patchLocal('a', 'typed', 'copy'),
			() => store.patchMeta('b', { title: 'B' }, 'copy')
		);
		expect(store.byId('a')?.body).toBe('typed');
		expect(store.byId('b')?.title).toBe('B');
	});

	it('does not drop a note that the batch put in front', () => {
		const store = storeWith([note('a'), note('b')]);
		teardownAfter(
			() => store.insertLocal(note('made')),
			() => store.patchMeta('b', { tags: ['t'] }, 'copy')
		);
		expect(ids(store.all)).toEqual(['made', 'a', 'b']);
		expect(store.byId('made')?.id).toBe('made');
		expect(store.byId('b')?.tags).toEqual(['t']);
	});
});

describe('a write to the store that Svelte refuses', () => {
	it('changes neither the corpus nor what the index answers', () => {
		const store = storeWith([note('a', { body: 'old' }), note('b')]);
		const before = store.all;
		const patched = $derived.by(() => {
			store.patchLocal('a', 'new', 'copy');
			return true;
		});
		const replaced = $derived.by(() => {
			store.all = [note('c')];
			return true;
		});
		expect(() => patched).toThrow(/state_unsafe_mutation/);
		expect(() => replaced).toThrow(/state_unsafe_mutation/);
		expect(store.all).toBe(before);
		expect(store.byId('a')?.body).toBe('old');
		expect(store.byId('c')).toBeUndefined();
	});
});

describe('a search of the store during a teardown', () => {
	it('does not leave a deleted note as a hit', async () => {
		const store = storeWith([
			note('a', { body: 'heron on the river' }),
			note('b', { body: 'heron in the reeds' })
		]);
		await swapped(store);
		expect(ids(store.match('heron')).sort()).toEqual(['a', 'b']);

		teardownAfter(
			() => void store.discard('a', false),
			() => void store.match('heron')
		);

		expect(ids(store.match('heron'))).toEqual(['b']);
		expect(store.count('heron')).toBe(1);
	});

	it('finds a note that the batch put in front', async () => {
		const store = storeWith([note('a', { body: 'heron on the river' })]);
		await swapped(store);

		teardownAfter(
			() => store.insertLocal(note('made', { body: 'heron in the reeds' })),
			() => void store.match('heron')
		);

		expect(ids(store.match('heron')).sort()).toEqual(['a', 'made']);
	});
});
