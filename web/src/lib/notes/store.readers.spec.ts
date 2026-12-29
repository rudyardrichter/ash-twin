import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type Readers } from '$lib/api/client';

import { NotesStore } from './store.svelte';
import type { Neighbors, Note, NotesSource, Person } from './types';

const ME = 'u-dev';
const mira: Person = { id: 'u-mira', handle: 'mira', hue: 330 };
const cara: Person = { id: 'u-cara', handle: 'cara', hue: 35 };

const api = vi.hoisted(() => ({
	readers: vi.fn(),
	setReaders: vi.fn<typeof import('$lib/api/client').setReaders>(),
	update: vi.fn()
}));

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	readers: api.readers,
	setReaders: api.setReaders
}));

function note(id: string, over: Partial<Note> = {}): Note {
	return {
		id,
		owner: ME,
		title: id,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		...over
	};
}

async function store(corpus: Note[]): Promise<NotesStore> {
	const source = {
		list: async () => ({ notes: corpus, cached: false, cursor: 0 }),
		neighbors: async (): Promise<Neighbors> => ({
			me: ME,
			stubs: [],
			people: [{ id: ME, handle: 'dev', hue: 170 }]
		}),
		follow: () => () => {},
		update: api.update
	} as unknown as NotesSource;
	const s = new NotesStore(source);
	await s.load();
	await vi.waitFor(() => expect(s.me).toBe(ME));
	return s;
}

type Put = Readers & { note: Note };

const answer = (n: Note, over: Partial<Readers> = {}): Put => ({
	note: n,
	state: 'shared',
	people: [mira],
	...over
});

const shared = (id = 'journal', people = [mira]) =>
	answer(note(id, { private: true, shared: true }), { people });
const kept = (id = 'journal') =>
	answer(note(id, { private: true }), { state: 'private', people: [] });
const opened = (id = 'journal') => answer(note(id), { state: 'public', people: [] });

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const turn = () => new Promise((r) => setTimeout(r));

// vitest runs a function that a hook returns as its cleanup, and mockReset returns the mock
beforeEach(() => {
	api.readers.mockReset();
	api.setReaders.mockReset();
	api.update.mockReset();
});

describe('setReaders', () => {
	it('sends the state alone, and takes the answer’s row', async () => {
		const s = await store([note('other'), note('journal')]);
		api.setReaders.mockResolvedValue(
			answer(note('journal', { private: true, seq: 7 }), { state: 'private', people: [] })
		);
		const got = await s.setReaders('journal', 'private');
		expect(api.readers).not.toHaveBeenCalled();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith('journal', 'private', undefined);
		expect(got.state).toBe('private');
		expect(s.byId('journal')).toMatchObject({ private: true, seq: 7 });
		expect(s.all.map((n) => n.id)).toEqual(['other', 'journal']);
	});

	it('makes the list from the people the server has', async () => {
		const s = await store([note('journal')]);
		api.readers.mockResolvedValue({ state: 'shared', people: [mira] });
		api.setReaders.mockResolvedValue(shared('journal', [mira, cara]));
		const got = await s.setReaders('journal', 'shared', (have) => [
			...have.map((p) => p.handle),
			'cara'
		]);
		expect(api.readers).toHaveBeenCalledExactlyOnceWith('journal');
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith('journal', 'shared', ['mira', 'cara']);
		expect(got.people).toEqual([mira, cara]);
		expect(s.byId('journal')).toMatchObject({ private: true, shared: true });
	});

	it('sends nothing when the people cannot be read', async () => {
		const s = await store([note('journal')]);
		api.readers.mockRejectedValue(new Error('offline'));
		await expect(s.setReaders('journal', 'shared', () => ['mira'])).rejects.toThrow('offline');
		expect(api.setReaders).not.toHaveBeenCalled();
	});

	it('adds the answer’s people to the people it knows', async () => {
		const s = await store([note('journal')]);
		expect(s.person(mira.id)).toBeUndefined();
		api.setReaders.mockResolvedValue(shared());
		await s.setReaders('journal', 'shared');
		expect(s.person(mira.id)).toEqual(mira);
		expect([...s.people.keys()]).toEqual([ME, mira.id]);
	});

	it('keeps the title, body and tags this device has', async () => {
		const s = await store([note('journal', { title: 'Journal', tags: ['me'] })]);
		s.patchLocal('journal', 'typed since the server’s copy', 'edit');
		api.setReaders.mockResolvedValue(
			answer(note('journal', { title: 'journal', body: 'older', private: true }), {
				state: 'private',
				people: []
			})
		);
		await s.setReaders('journal', 'private');
		expect(s.byId('journal')).toMatchObject({
			title: 'Journal',
			body: 'typed since the server’s copy',
			tags: ['me'],
			private: true
		});
	});

	it('finds the note by its title in its new namespace', async () => {
		const mine = note('mine', { title: 'Journal' });
		const hers = note('hers', { title: 'Journal', owner: mira.id });
		const s = await store([hers, mine]);
		expect(s.byTitle('journal')?.id).toBe('hers');
		api.setReaders.mockResolvedValue(
			answer({ ...mine, private: true }, { state: 'private', people: [] })
		);
		await s.setReaders('mine', 'private');
		expect(s.byTitle('journal')?.id).toBe('mine');
	});

	it('leaves the row alone when the server refuses', async () => {
		const s = await store([note('journal')]);
		const before = s.byId('journal');
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		await expect(s.setReaders('journal', 'private')).rejects.toThrow('held');
		expect(s.byId('journal')).toBe(before);
	});
});

describe('readers', () => {
	it('answers who can read the note, and learns the people', async () => {
		const s = await store([note('journal')]);
		api.readers.mockResolvedValue({ state: 'shared', people: [mira] });
		expect(await s.readers('journal')).toEqual({ state: 'shared', people: [mira] });
		expect(api.readers).toHaveBeenCalledExactlyOnceWith('journal');
		expect(s.person(mira.id)).toEqual(mira);
	});
});

describe('one request at a time for each note', () => {
	it('sends a change after the answer to the one before it', async () => {
		const s = await store([note('journal')]);
		const first = deferred<Put>();
		api.setReaders.mockReturnValueOnce(first.promise).mockResolvedValueOnce(opened());
		const made = s.setReaders('journal', 'private');
		const undone = s.setReaders('journal', 'public');
		await turn();
		expect(api.setReaders).toHaveBeenCalledTimes(1);
		first.resolve(kept());
		await made;
		await undone;
		expect(api.setReaders.mock.calls.map((call) => call[1])).toEqual(['private', 'public']);
		expect(s.byId('journal')?.private).toBeFalsy();
	});

	it('reads the people for a list after the change before it', async () => {
		const s = await store([note('journal')]);
		let server: Person[] = [];
		api.readers.mockImplementation(async () => ({ state: 'shared', people: server }));
		const first = deferred<Put>();
		api.setReaders.mockReturnValueOnce(first.promise).mockResolvedValueOnce(shared());
		const add = (handle: string) => (have: Person[]) => [...have.map((p) => p.handle), handle];
		const one = s.setReaders('journal', 'shared', add('mira'));
		const two = s.setReaders('journal', 'shared', add('cara'));
		await turn();
		expect(api.readers).toHaveBeenCalledTimes(1);
		server = [mira];
		first.resolve(shared());
		await one;
		await two;
		expect(api.setReaders.mock.calls.map((call) => call[2])).toEqual([['mira'], ['mira', 'cara']]);
	});

	it('asks who can read the note after a change on its way', async () => {
		const s = await store([note('journal')]);
		const put = deferred<Put>();
		api.setReaders.mockReturnValue(put.promise);
		api.readers.mockResolvedValue({ state: 'shared', people: [mira] });
		const change = s.setReaders('journal', 'shared');
		const asked = s.readers('journal');
		await turn();
		expect(api.readers).not.toHaveBeenCalled();
		put.resolve(shared());
		await change;
		expect((await asked).people).toEqual([mira]);
	});

	it('sends a change after a save of the note, and a save after a change', async () => {
		const s = await store([note('journal')]);
		const saved = deferred<Note>();
		const put = deferred<Put>();
		api.update.mockReturnValueOnce(saved.promise).mockResolvedValueOnce(note('journal'));
		api.setReaders.mockReturnValue(put.promise);
		const save = s.update('journal', { tags: ['a'] });
		const change = s.setReaders('journal', 'private');
		const again = s.update('journal', { tags: ['b'] });
		await turn();
		expect(api.update).toHaveBeenCalledTimes(1);
		expect(api.setReaders).not.toHaveBeenCalled();
		saved.resolve(note('journal'));
		await save;
		await turn();
		expect(api.setReaders).toHaveBeenCalledTimes(1);
		expect(api.update).toHaveBeenCalledTimes(1);
		put.resolve(kept());
		await change;
		await again;
		expect(api.update).toHaveBeenCalledTimes(2);
	});

	it('sends the next request after one that failed', async () => {
		const s = await store([note('journal')]);
		api.setReaders.mockRejectedValueOnce(new ApiError(409, 'held')).mockResolvedValueOnce(kept());
		const refused = s.setReaders('journal', 'public');
		const next = s.setReaders('journal', 'private');
		await expect(refused).rejects.toThrow('held');
		expect((await next).state).toBe('private');
		expect(s.byId('journal')?.private).toBe(true);
	});

	it('does not wait for another note', async () => {
		const s = await store([note('journal'), note('ledger')]);
		api.setReaders.mockImplementation((id: string) =>
			id === 'journal' ? new Promise<Put>(() => {}) : Promise.resolve(kept('ledger'))
		);
		void s.setReaders('journal', 'private');
		expect((await s.setReaders('ledger', 'private')).state).toBe('private');
	});
});
