import { describe, expect, it } from 'vitest';

import { ApiError } from '$lib/api/client';

import { NotesStore } from './store.svelte';
import type { NewNote, Note, NotePatch, NotesSource } from './types';
import { storeSave } from './unsynced';

const note = (id: string, body: string): Note => ({
	id,
	title: id,
	body,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
});

/** A source whose update() promises are resolved by the test, in any order. */
class ManualSource implements NotesSource {
	updates: { patch: NotePatch; resolve: (n: Note) => void; reject: (e: Error) => void }[] = [];
	constructor(private notes: Note[]) {}
	list = () => Promise.resolve({ notes: this.notes, cached: false, cursor: 0 });
	get = () => Promise.reject(new Error('unused'));
	create = (input: NewNote) => Promise.resolve(note('new', input.body ?? ''));
	delete: NotesSource['delete'] = () => Promise.resolve();
	neighbors = () => Promise.reject(new Error('no graph'));
	discover = () => Promise.reject(new Error('no graph'));
	discoverTitle = () => Promise.reject(new Error('no graph'));
	titles = () => Promise.resolve({ titles: [], people: [] });
	people = () => Promise.resolve([]);
	delta = (since: number) => Promise.resolve({ notes: [], tombstones: [], cursor: since });
	follow = () => () => {};
	update(_id: string, patch: NotePatch): Promise<Note> {
		return new Promise((resolve, reject) => this.updates.push({ patch, resolve, reject }));
	}
}

const tick = () => new Promise((r) => setTimeout(r));

describe('NotesStore.update write chain', () => {
	it('serializes concurrent updates to one note: the 2nd PUT waits for the 1st', async () => {
		const src = new ManualSource([note('a', 'v0')]);
		const store = new NotesStore(src);
		await store.load();

		const first = store.update('a', { body: 'v1' });
		const second = store.update('a', { body: 'v2' });
		await tick();
		expect(src.updates).toHaveLength(1);

		src.updates[0]!.resolve(note('a', 'v1'));
		await first;
		await tick();
		expect(src.updates).toHaveLength(2);
		expect(src.updates[1]!.patch.body).toBe('v2');
		src.updates[1]!.resolve(note('a', 'v2'));
		await second;
	});

	it('a failed write does not block the writes queued behind it', async () => {
		const src = new ManualSource([note('a', 'v0')]);
		const store = new NotesStore(src);
		await store.load();

		const first = store.update('a', { body: 'v1' });
		const second = store.update('a', { body: 'v2' });
		await tick();
		src.updates[0]!.reject(new Error('boom'));
		await expect(first).rejects.toThrow('boom');
		await tick();
		expect(src.updates).toHaveLength(2);
		src.updates[1]!.resolve(note('a', 'v2'));
		await second;
	});

	it('merges the response but keeps the local body (patchLocal owns it mid-edit)', async () => {
		const src = new ManualSource([note('a', 'v0')]);
		const store = new NotesStore(src);
		await store.load();

		store.patchLocal('a', 'newer-local', 'edit');
		const done = store.update('a', { body: 'newer-local' });
		await tick();
		src.updates[0]!.resolve({ ...note('a', 'older-echo'), updated_at: '2026-02-02T00:00:00Z' });
		await done;
		expect(store.byId('a')?.body).toBe('newer-local');
		expect(store.byId('a')?.updated_at).toBe('2026-02-02T00:00:00Z');
	});
});

describe('a body save not yet sent', () => {
	it('is the body a load shows', async () => {
		storeSave('k', { note: 'a', seq: 0, base: 'v0', updates: [], sent: null, body: 'v1' });
		try {
			const src = new ManualSource([note('a', 'v0'), note('b', 'w0')]);
			const store = new NotesStore(src);
			await store.load();
			expect(store.byId('a')!.body).toBe('v1');
			expect(store.byId('b')!.body).toBe('w0');
		} finally {
			storeSave('k', null);
		}
	});
});

describe('NotesStore.discard', () => {
	const answering = async (answer: () => Promise<void>) => {
		const src = new ManualSource([note('a', '')]);
		const asked: [string, boolean | undefined][] = [];
		src.delete = (id: string, ifEmpty?: boolean) => {
			asked.push([id, ifEmpty]);
			return answer();
		};
		const store = new NotesStore(src);
		await store.load();
		return { store, asked };
	};

	it('asks the server to only delete if empty, and drops the row once it has', async () => {
		const { store, asked } = await answering(() => Promise.resolve());
		expect(await store.discard('a', true)).toBe(true);
		expect(asked).toEqual([['a', true]]);
		expect(store.byId('a')).toBeUndefined();
	});

	it('keeps the row when the server says the note has content', async () => {
		const { store } = await answering(() => Promise.reject(new ApiError(409, 'note has content')));
		expect(await store.discard('a', true)).toBe(false);
		expect(store.byId('a')).toBeDefined();
	});

	it('drops a row the server never had', async () => {
		const { store } = await answering(() => Promise.reject(new ApiError(404, 'not found')));
		await store.discard('a', true);
		expect(store.byId('a')).toBeUndefined();
	});
});

// Caches keyed by a note's object rely on this.
describe('a note an edit did not touch', () => {
	it('stays the same object in the corpus and in a match', async () => {
		const store = new NotesStore(new ManualSource([]));
		const raw = [note('a', 'x'), note('b', 'y'), note('c', 'z'), note('d', 'w')];
		store.all = raw;
		expect(store.all).toBe(raw);
		const [a, b, c, d] = store.all;
		store.patchLocal('b', 'y2', 'edit');
		expect(store.all[0]).toBe(a);
		expect(store.all[1]).not.toBe(b);
		expect(store.all[1]!.body).toBe('y2');
		expect(store.all[2]).toBe(c);
		store.patchMeta('c', { tags: ['t'] }, 'edit');
		expect(store.all[0]).toBe(a);
		expect(store.all[2]).not.toBe(c);
		expect(store.all[3]).toBe(d);
		await store.discard('c', false);
		expect(store.all[0]).toBe(a);
		expect(store.all[2]).toBe(d);
		const matched = store.match('');
		expect(matched.includes(a!) && matched.includes(d!)).toBe(true);
	});
});
