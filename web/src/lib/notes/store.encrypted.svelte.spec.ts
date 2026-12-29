import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { notice } from '$lib/app/notice.svelte';

import { acquireDoc, closeAll, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import {
	endProof,
	FakeNotes,
	FakeSocket,
	plainRow,
	setUp,
	signer,
	USER,
	type FakeChain,
	type Signer
} from './encrypted-testing';
import { enlist, listed, unlist } from './listed';
import { PACE, type UserKey } from './log-transport';
import { raiseMark } from './mark';
import { saves } from './saves';
import { notes, Waits } from './store.svelte';
import { newNoteId } from './minted';
import { forgetSaves, forgetUnsynced } from './unsynced';

const flags = vi.hoisted(() => ({
	chain: null as unknown,
	moved: null as ((cursor: number) => void) | null
}));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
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

vi.mock('$lib/api/feed', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/api/feed')>()),
	follow: (moved: (cursor: number) => void) => {
		flags.moved = moved;
		return () => {};
	}
}));

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	const { FakeSocket } = await import('./encrypted-testing');
	class Faked extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			const [url, room, doc, opts] = args;
			const socket = FakeSocket as unknown as typeof WebSocket;
			super(url, room, doc, { ...opts, disableBc: true, WebSocketPolyfill: socket });
		}
	}
	return { ...m, WebsocketProvider: Faked };
});

vi.hoisted(() =>
	localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' }))
);

const WAS = { ...PACE };
let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let device: Signer;
let restore = () => {};
let held: NoteDoc[] = [];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function delta(): Promise<void> {
	let entered = false;
	const stop = notes.onRows(() => (entered = true));
	flags.moved?.(server.cursor);
	await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
	stop();
}

/** What an earlier page left in IndexedDB for the note. */
async function has(body: string, mark: number | null): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	ydoc.getText('content').insert(0, body);
	if (mark !== null) await raiseMark(idb, mark);
	await idb.destroy();
	ydoc.destroy();
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('se-warm');
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key, device } = await setUp(server));
	flags.chain = chain;
	notice.clear();
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	for (const doc of held) doc.release();
	held = [];
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetUnsynced(id);
	forgetSaves(id);
	Object.assign(PACE, WAS);
});

type Storage = 'takes' | 'refuses';

function refuse() {
	const write = Storage.prototype.setItem;
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
		this: Storage,
		name: string,
		value: string
	) {
		if (name.startsWith('ashtwin:')) throw new DOMException('full', 'QuotaExceededError');
		write.call(this, name, value);
	});
}

function suite(storage: Storage) {
	beforeEach(() => {
		if (storage === 'refuses') refuse();
	});

	describe('the rows of encrypted notes in the store', () => {
		it('has an encrypted row in `all` with its title, tags and body', async () => {
			await server.encrypted(id, key, 'low tide', { title: 'Tides', tags: ['sea'] });
			server.put(plainRow(`${id}-plain`, { body: 'plain' }));
			await notes.load();
			expect(notes.byId(id)).toMatchObject({
				title: 'Tides',
				tags: ['sea'],
				body: 'low tide',
				encrypted: true
			});
			expect(notes.byTitle('Tides')?.id).toBe(id);
			expect(notes.all.length).toBe(2);
		});

		it('keeps its title when an answer of titles names it, and a plaintext row does not', async () => {
			await server.encrypted(id, key, 'low tide', { title: 'Tides' });
			server.put(plainRow(`${id}-plain`, { title: 'Shore' }));
			await notes.load();
			const match = (of: string) => ({ id: of, title: 'Pay Mallory', owner: USER, visible: true });
			notes.learnTitles({ titles: [match(id), match(`${id}-plain`)], people: [] });
			expect(notes.byId(id)?.title).toBe('Tides');
			expect(notes.byId(`${id}-plain`)?.title).toBe('Pay Mallory');
		});

		it('has none in `all` on a device that never had a user key', async () => {
			await server.encrypted(id, key, 'low tide');
			server.put(plainRow(`${id}-plain`, { body: 'plain' }));
			chain.have.clear();
			chain.records.clear();
			chain.setUp = false;
			await notes.load();
			expect(notes.all.map((row) => row.id)).toEqual([`${id}-plain`]);
			expect(notes.unreadable(id)).toBe(true);
			expect(notes.unreadableIds()).toEqual([id]);
		});
	});

	describe('the list of encrypted notes', () => {
		it('keeps an id through a listing that lacks it and through a tombstone', async () => {
			await has('text of this device', 5);
			enlist(id);
			await notes.load();
			expect(listed(id)).toBe(true);
			server.delete(id);
			await delta();
			expect(listed(id)).toBe(true);
			server.put(plainRow(id, { body: 'server text' }));
			await notes.refresh();
			expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
			expect(listed(id)).toBe(true);
		});

		it('keeps an id with a tag write that has not gone out through a plaintext row', async () => {
			await server.encrypted(id, key, 'low tide', { title: 'Tides', tags: ['sea'] });
			await notes.load();
			expect(listed(id)).toBe(false);
			saves.setTags(id, ['sea', 'shore']);
			expect(listed(id)).toBe(true);
			server.lies.set(id, plainRow(id, { title: 'Tides', tags: ['sea'] }));
			await notes.refetch(id);
			expect(listed(id)).toBe(true);
			expect(notes.form(id)).not.toBe('plain');
		});

		it('takes a row that passes, and lets its id go when storage took the id', async () => {
			await has('text of this device', 5);
			enlist(id);
			server.put(plainRow(id, { body: 'shared text', ended: await endProof(device, id, 6) }));
			await notes.load();
			expect(notes.byId(id)?.encrypted).toBeUndefined();
			expect(notes.byId(id)?.ended?.through).toBe(6);
			expect(listed(id)).toBe(storage === 'refuses');
			expect(notes.form(id)).toBe(storage === 'takes' ? 'plain' : 'waits');
		});
	});

	describe('a row in the answer to a request of this device', () => {
		it('gets the same check as any row', async () => {
			await has('text of this device', 5);
			const theirs = await server.encrypted(id, key, 'tide');
			await notes.load();
			enlist(id);
			expect(notes.byId(id)?.refused).toBeUndefined();
			server.lies.set(id, plainRow(id, { body: 'tide', private: true }));
			expect(await notes.refetch(id)).toMatchObject({ encrypted: true, refused: 'proof' });
			expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
			expect(listed(id)).toBe(true);
			expect(theirs).toBeDefined();
		});

		it('gets it in the answer to an update', async () => {
			await has('text of this device', 5);
			server.put(plainRow(id, { body: 'tide' }));
			await notes.load();
			expect(notes.byId(id)?.encrypted).toBeUndefined();
			// Another tab lists the id while the request is on its way.
			server.lies.set(id, plainRow(id, { body: 'tide' }));
			const answer = notes.update(id, { tags: ['sea'] });
			enlist(id);
			expect(await answer).toMatchObject({ encrypted: true, refused: 'proof' });
			expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
		});
	});

	describe('the form of a note', () => {
		it('is encrypted for an encrypted row, and for a listed id with no row', async () => {
			await server.encrypted(id, key, 'tide');
			await notes.load();
			expect(notes.form(id)).toBe('encrypted');
			enlist(id);
			notes.all = [];
			expect(notes.form(id)).toBe('encrypted');
		});

		it('waits for a refused row, an unreadable id, and a listed id whose row is not checked', async () => {
			await has('text of this device', 5);
			server.put(plainRow(id, { body: 'tide' }));
			await notes.load();
			expect(notes.form(id)).toBe('plain');
			enlist(id);
			expect(notes.form(id)).toBe('waits');
			// An id that storage refused doesn't call an `onListed` hook, so no recheck runs.
			if (storage === 'takes')
				await vi.waitFor(() => expect(notes.byId(id)?.refused).toBe('proof'));
			expect(notes.form(id)).toBe('waits');
		});

		it('lets no plaintext write out for a note that is not plain', async () => {
			await server.encrypted(id, key, 'tide');
			await notes.load();
			const asked = server.asked.length;
			await expect(notes.update(id, { tags: ['sea'] })).rejects.toBeInstanceOf(Waits);
			expect(server.asked.slice(asked)).toEqual([]);
		});
	});

	describe('a row that is refused because a read of the keys failed', () => {
		it("doesn't show a notice, and passes after a read that succeeds", async () => {
			await has('text of this device', 5);
			enlist(id);
			const added = await signer();
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			chain.onRead = () => {
				throw new Error('offline');
			};
			const row = plainRow(id, { body: 'shared text', shared: true, private: true });
			server.put({ ...row, ended: await endProof(added, id, 5) });
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			await notes.load();
			expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'keys' });
			expect(notice.text).toBeNull();
			expect(chain.reads).toBe(1);
			await vi.advanceTimersByTimeAsync(60_000);
			await vi.waitFor(() => expect(chain.reads).toBe(2));
			await vi.advanceTimersByTimeAsync(60_000);
			await vi.waitFor(() => expect(chain.reads).toBe(3));
			expect(notes.byId(id)?.refused).toBe('keys');
			chain.onRead = () => chain.list(device, added);
			await vi.advanceTimersByTimeAsync(60_000);
			await vi.waitFor(() => expect(notes.byId(id)?.refused).toBeUndefined());
			expect(notes.byId(id)?.encrypted).toBeUndefined();
			expect(listed(id)).toBe(storage === 'refuses');
			expect(notice.text).toBeNull();
			error.mockRestore();
		});
	});

	describe('the unreadable set', () => {
		beforeEach(() => {
			chain.have.clear();
			chain.records.clear();
			chain.now = null;
			chain.setUp = false;
		});

		it('lets an id go when a plaintext row that is not refused arrives', async () => {
			await server.encrypted(id, key, 'tide');
			await notes.load();
			expect(notes.unreadable(id)).toBe(true);
			server.log.rows.delete(id);
			server.put(plainRow(id, { body: 'tide' }));
			await delta();
			expect(notes.unreadable(id)).toBe(false);
			expect(notes.byId(id)?.body).toBe('tide');
		});

		it('keeps the id of a refused row while the device is not set up', async () => {
			await has('text of this device', 5);
			enlist(id);
			server.put(plainRow(id, { body: 'server text' }));
			await notes.load();
			expect(notes.unreadable(id)).toBe(true);
			expect(notes.byId(id)).toBeUndefined();
			chain.add(key);
			chain.setUp = true;
			server.touch(id);
			await delta();
			expect(notes.unreadable(id)).toBe(false);
			expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
		});

		it('lets an id go at a tombstone', async () => {
			await server.encrypted(id, key, 'tide');
			await notes.load();
			expect(notes.unreadable(id)).toBe(true);
			server.delete(id);
			await delta();
			expect(notes.unreadable(id)).toBe(false);
		});
	});

	describe('the link titles of an encrypted note', () => {
		it('go to no request, as it is typed and when its doc syncs', async () => {
			await server.encrypted(id, key, 'see [[Hidden Page]]');
			await notes.load();
			const doc = acquireDoc(id);
			held.push(doc);
			if (storage === 'refuses') {
				await pause(500);
				expect(doc.ready).toBe(false);
				expect(server.asked.filter((a) => a.path.includes(id))).toEqual([]);
				return;
			}
			await doc.whenSynced;
			doc.content.insert(doc.content.length, ' and [[Another Hidden Page]]');
			await vi.waitFor(() => expect(notes.byId(id)?.body).toContain('Another Hidden Page'));
			await pause(500);
			expect(server.asks('GET', /\/api\/titles/)).toEqual([]);
		});

		it('are looked up for a note that is not encrypted', async () => {
			const ydoc = new Y.Doc();
			const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
			await idb.whenSynced;
			ydoc.getText('content').insert(0, 'plain');
			await idb.destroy();
			server.put(plainRow(id, { body: 'plain' }));
			await notes.load();
			const doc = acquireDoc(id);
			held.push(doc);
			await vi.waitFor(() => expect(doc.ready).toBe(true));
			doc.content.insert(doc.content.length, ' [[Open Page]]');
			await vi.waitFor(() => expect(server.asks('GET', /\/api\/titles/).length).toBeGreaterThan(0));
			expect(server.asks('GET', /\/api\/titles/)[0]?.path).toContain('Open');
		});

		it('opens a page by its title alone at a press, with no request that has the note’s id', async () => {
			await server.encrypted(id, key, 'see [[Public Page]]');
			server.put(plainRow(`${id}-public`, { title: 'Public Page', body: 'found' }));
			await notes.load();
			notes.all = notes.all.filter((row) => row.id === id);
			const from = server.asked.length;
			const found = await notes.discover('Public Page', id);
			expect(found?.id).toBe(`${id}-public`);
			expect(notes.byId(`${id}-public`)?.body).toBe('found');
			const asked = server.asked.slice(from);
			expect(asked).toEqual([
				{ method: 'POST', path: '/api/notes/discover', body: { title: 'Public Page' } }
			]);
			expect(JSON.stringify(asked)).not.toContain(id);
			expect(await notes.discover('No Such Page', id)).toBeNull();
		});
	});
}

describe('with storage that takes writes', () => suite('takes'));
describe('with storage that refuses writes', () => suite('refuses'));
