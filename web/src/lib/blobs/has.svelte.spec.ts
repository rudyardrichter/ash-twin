import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { keys } from '$lib/keys/state.svelte';
import { closeAll } from '$lib/notes/docs.svelte';
import { FakeNotes, plainRow, setUp, type FakeChain } from '$lib/notes/encrypted-testing';
import { enlist, unlist } from '$lib/notes/listed';
import type { UserKey } from '$lib/notes/log-transport';
import { raiseMark } from '$lib/notes/mark';
import { forgetMinted, markMinted, newNoteId } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';

import { duePlain, formOf, has, storeForm } from './has';

const flags = vi.hoisted(() => ({ chain: null as unknown }));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true,
	ENCRYPTS_EXISTING: true
}));

vi.mock('$lib/keys/sync', () => {
	interface Chain {
		currentKey(): unknown;
		keyFor(id: string): unknown;
		read(): Promise<void>;
	}
	const chain = () => flags.chain as Chain | null;
	return {
		chain: async () => chain(),
		currentKey: async () => chain()?.currentKey() ?? null,
		keyFor: async (id: string) => chain()?.keyFor(id) ?? null,
		readKeys: async () => void (await chain()?.read())
	};
});

vi.hoisted(() =>
	localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' }))
);

let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};

/** What an earlier page left in IndexedDB for the note: text and a mark. */
async function left(body: string, mark: number): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	ydoc.getText('content').insert(0, body);
	await raiseMark(idb, mark);
	await idb.destroy();
	ydoc.destroy();
}

beforeAll(() => {
	notes.follow();
});

beforeEach(async () => {
	id = newNoteId();
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	flags.chain = chain;
	keys.on = true;
});

afterEach(async () => {
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetMinted([id]);
	keys.on = false;
	notes.self = null;
});

describe('a note that the device has as encrypted', () => {
	it('has an encrypted row', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		expect(has(id)).toBe('encrypted');
		expect(storeForm(id)).toBe('encrypted');
	});

	it('has a refused row', async () => {
		await left('text of this device', 5);
		enlist(id);
		server.put(plainRow(id, { body: 'server text' }));
		await notes.load();
		expect(notes.byId(id)?.refused).toBe('proof');
		expect(has(id)).toBe('encrypted');
		expect(storeForm(id)).toBe('refused');
	});

	it('has an id in the unreadable set', async () => {
		await server.encrypted(id, key, 'tide');
		chain.have.clear();
		chain.records.clear();
		chain.setUp = false;
		await notes.load();
		expect(notes.unreadable(id)).toBe(true);
		expect(has(id)).toBe('encrypted');
		expect(storeForm(id)).toBe('refused');
	});

	it('has no row, and an id in the list of encrypted notes', async () => {
		await notes.load();
		enlist(id);
		expect(has(id)).toBe('encrypted');
		expect(storeForm(id)).toBe('gone');
	});

	it('has an id in that list and a row that is plain', async () => {
		server.put(plainRow(id, { private: true }));
		await notes.load();
		enlist(id);
		expect(notes.byId(id)?.encrypted).toBeUndefined();
		expect(has(id)).toBe('encrypted');
	});

	it('is so on a device that has not recorded `on`', async () => {
		keys.on = false;
		await server.encrypted(id, key, 'tide');
		await notes.load();
		expect(has(id)).toBe('encrypted');
		enlist(`${id}-new`);
		expect(has(`${id}-new`)).toBe('encrypted');
		unlist(`${id}-new`);
	});
});

describe('a note that waits to be encrypted, on a device that has `on`', () => {
	it('has a row of the person that is private and not shared', async () => {
		server.put(plainRow(id, { private: true }));
		await notes.load();
		expect(has(id)).toBe('waiting');
		expect(storeForm(id)).toBe('waiting');
		expect(formOf(notes.byId(id)!)).toBe('waiting');
	});

	it('has no row and no minted id', async () => {
		await notes.load();
		expect(has(id)).toBe('waiting');
	});

	it('has a row of the person when the server names another user as `me`', async () => {
		notes.self = 'u-ada';
		server.neighbors = { me: 'u-mira', stubs: [], people: [] };
		server.put(plainRow(id, { private: true }));
		await notes.load();
		await vi.waitFor(() => expect(server.asks('GET', /^\/api\/neighbors/)).toHaveLength(1));
		await vi.waitFor(() => expect(notes.me).toBe('u-ada'));
		expect(has(id)).toBe('waiting');
		expect(formOf(notes.byId(id)!)).toBe('waiting');
	});
});

describe('a note that takes plain images', () => {
	it('has a row that is public, or shared, or of another person', async () => {
		server.put(plainRow(id));
		server.put(plainRow(`${id}-shared`, { private: true, shared: true }));
		server.put(plainRow(`${id}-theirs`, { owner: 'u-bob', private: true, shared: true }));
		await notes.load();
		for (const one of [id, `${id}-shared`, `${id}-theirs`]) {
			expect(has(one)).toBe('plain');
			expect(storeForm(one)).toBe('plain');
		}
	});

	it('has no row and a minted id', async () => {
		await notes.load();
		markMinted(id);
		expect(has(id)).toBe('plain');
	});

	it('is every note that is not encrypted, on a device without `on`', async () => {
		keys.on = false;
		server.put(plainRow(id, { private: true }));
		await notes.load();
		expect(has(id)).toBe('plain');
		expect(has(`${id}-unknown`)).toBe('plain');
		expect(storeForm(id)).toBe('plain');
	});
});

describe('a private row of the person on a device without `on`', () => {
	it('can wait to be encrypted by another device', async () => {
		keys.on = false;
		server.put(plainRow(id, { private: true }));
		server.put(plainRow(`${id}-shared`, { private: true, shared: true }));
		server.put(plainRow(`${id}-public`));
		await notes.load();
		expect(duePlain(notes.byId(id)!)).toBe(true);
		expect(duePlain(notes.byId(`${id}-shared`)!)).toBe(false);
		expect(duePlain(notes.byId(`${id}-public`)!)).toBe(false);
		keys.on = true;
		expect(duePlain(notes.byId(id)!)).toBe(false);
	});
});

describe('the form of a row that a pass fetched', () => {
	it('is refused for a row that the device cannot read', () => {
		expect(formOf(null)).toBe('refused');
	});
});
