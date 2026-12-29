import { describe, expect, it, vi } from 'vitest';

import { NotesStore } from './store.svelte';
import type { Listing, Neighbors, Note, NotesSource, Person } from './types';

const ME = 'u-dev';
const MIRA = 'u-mira';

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

const corpus = [
	note('e', { owner: ME, title: 'Diary', body: 'see [[Secret]]', private: true, encrypted: true }),
	note('n', { owner: ME, title: 'Secret', body: 'hidden', private: true, encrypted: true })
];

function source(me: string): NotesSource & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		list: async (): Promise<Listing> => ({
			notes: corpus.map((n) => ({ ...n })),
			cached: false,
			cursor: 0
		}),
		get: async (id: string): Promise<Note> => note(id),
		create: async () => note('made'),
		async update(): Promise<Note> {
			throw new Error('unused');
		},
		async delete() {},
		neighbors: async (): Promise<Neighbors> => ({
			me,
			stubs: [],
			people: [{ id: ME, handle: 'dev', hue: null }]
		}),
		async discover(id: string, from: string): Promise<Note> {
			calls.push(`discover ${id} ${from}`);
			return note(id, { owner: MIRA });
		},
		async discoverTitle(title: string): Promise<Note> {
			calls.push(`discoverTitle ${title}`);
			return note('found', { owner: MIRA, title });
		},
		titles: async () => ({ titles: [], people: [] as Person[] }),
		people: async () => [],
		delta: async (since) => ({ notes: [], tombstones: [], cursor: since }),
		follow: () => () => {}
	};
}

async function press(store: NotesStore): Promise<void> {
	const target = store.byTitle('Secret');
	if (!target) await store.discover('Secret', 'e');
}

describe('a link in an encrypted note, and the `me` of the server', () => {
	it('a press does not send the title of an encrypted note of the person, when the server names another user as `me`', async () => {
		const src = source(MIRA);
		const store = new NotesStore(src);
		await store.load();
		await vi.waitFor(() => expect(store.me).toBe(MIRA));
		expect(store.byId('n')?.title).toBe('Secret');
		expect(store.form('e')).not.toBe('plain');
		await press(store);
		expect(src.calls).not.toContain('discoverTitle Secret');
	});

	it('the person owns the note by the id of the sign-in, whatever the server names as `me`', async () => {
		const src = source(MIRA);
		const store = new NotesStore(src);
		store.self = ME;
		await store.load();
		await vi.waitFor(() => expect(store.person(ME)).toBeDefined());
		expect(store.me).toBe(ME);
		expect(store.owns(store.byId('n')!)).toBe(true);
		expect(store.byTitle('Secret')?.id).toBe('n');
		await press(store);
		expect(src.calls).toEqual([]);
	});

	it('a press opens the note of the person and sends nothing, when the server names the person as `me`', async () => {
		const src = source(ME);
		const store = new NotesStore(src);
		await store.load();
		await vi.waitFor(() => expect(store.me).toBe(ME));
		expect(store.byTitle('Secret')?.id).toBe('n');
		await press(store);
		expect(src.calls).toEqual([]);
	});
});
