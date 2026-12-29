import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';
import { keys, tellKeys } from '$lib/keys/state.svelte';

import { closeAll } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, setUp, type FakeChain } from './encrypted-testing';
import { enlist, listed, listedIds, unlist } from './listed';
import { bodyOf, logDoc, logHead } from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { raiseMark } from './mark';
import { forgetMinted, isMinted, mintedIds, newNoteId } from './minted';
import { Saves, saves } from './saves';
import { notes } from './store.svelte';
import { holdUndelivered, holdUnsynced } from './undelivered';
import {
	forgetSaves,
	forgetUnsynced,
	storedSaves,
	storedTags,
	storedTitles,
	storeSave,
	unsyncedIds
} from './unsynced';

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
const BASE = 'one\ntwo\nthree';
const EDITED = 'one\nTWOSECRETTEXT\nthree';
let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};
let before: { listed: string[]; minted: string[] } = { listed: [], minted: [] };

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logBody = async (note = id) => bodyOf(await logDoc(server.log, chain, note));
const head = (note = id) => logHead(server.log, chain, note);
const savesOf = (note = id) => Object.values(storedSaves()).filter((s) => s.note === note);
/** Requests that would have the note's text, title or tags in the clear. */
const plainAsks = () =>
	server.asked.filter(
		(a) =>
			(a.method === 'PUT' && !a.path.includes('/encrypted')) ||
			a.path.endsWith('/state') ||
			(a.method === 'POST' && a.path === '/api/notes')
	);

async function delta(): Promise<void> {
	let entered = false;
	const stop = notes.onRows(() => (entered = true));
	flags.moved?.(server.cursor);
	await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
	stop();
}

/** A page that stores a write and closes. The next page is the module's queue. */
const closing = () => new Saves();

async function reload(): Promise<void> {
	saves.deliver();
	await saves.drain();
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('sv-warm');
	holdUnsynced();
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	const made = await setUp(server);
	chain = made.chain;
	key = made.key;
	flags.chain = chain;
	notice.clear();
	keys.on = false;
	before = { listed: listedIds(), minted: mintedIds() };
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
	forgetSaves(id);
	for (const note of unsyncedIds()) forgetUnsynced(note);
	await closeAll();
	notes.all = [];
	restore();
	for (const note of listedIds()) if (!before.listed.includes(note)) unlist(note);
	forgetMinted(mintedIds().filter((note) => !before.minted.includes(note)));
	keys.on = false;
	Object.assign(PACE, WAS);
	vi.restoreAllMocks();
});

describe('a body edit to an encrypted note whose doc is not ready', () => {
	it('lists the id first, records the row’s seq, and reaches the log', async () => {
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		closing().set(id, BASE, EDITED);
		expect(listed(id)).toBe(true);
		expect(savesOf()).toMatchObject([{ note: id, mark: 0, private: true, body: EDITED }]);
		await pause(60);
		server.offline = false;
		await reload();
		await vi.waitFor(async () => expect(await logBody()).toBe(EDITED));
		await vi.waitFor(() => expect(savesOf()).toEqual([]));
		expect(plainAsks()).toEqual([]);
		// The edit is under a client id that the server can't guess.
		const clients = [...(await logDoc(server.log, chain, id)).store.clients.keys()];
		expect(clients.filter((c) => c >= 2 ** 32).length).toBeGreaterThan(0);
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('counts a row that is encrypted as private, whatever the row says', async () => {
		notes.all = [{ ...plainRow(id, { body: BASE, seq: 4 }), encrypted: true, private: false }];
		notes.loaded = true;
		server.offline = true;
		closing().set(id, BASE, EDITED);
		expect(savesOf()).toMatchObject([{ private: true, mark: 4 }]);
	});

	it('records no seq for a refused row, and sends nothing', async () => {
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
		await idb.whenSynced;
		await raiseMark(idb, 5);
		await idb.destroy();
		enlist(id);
		server.put(plainRow(id, { body: BASE, seq: 9 }));
		await notes.load();
		expect(notes.byId(id)?.refused).toBe('proof');
		const from = server.asked.length;
		saves.set(id, BASE, EDITED);
		saves.setTags(id, ['sea']);
		saves.setTitle(id, 'Tides');
		await saves.drain();
		await pause(80);
		expect(savesOf()).toMatchObject([{ private: true }]);
		expect(savesOf()[0]).not.toHaveProperty('mark');
		expect(storedTags()[id]).not.toHaveProperty('mark');
		expect(storedTitles()[id]).not.toHaveProperty('mark');
		expect(server.asked.slice(from)).toEqual([]);
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('stays stored on a device that is not set up, and reaches the log after setup', async () => {
		server.put(plainRow(id, { body: BASE }));
		await notes.load();
		server.offline = true;
		closing().set(id, BASE, EDITED);
		await pause(40);
		server.offline = false;
		const base = new Y.Doc();
		base.getText('content').insert(0, BASE);
		await server.encrypts(id, key, base);
		chain.have.clear();
		chain.records.clear();
		chain.now = null;
		chain.setUp = false;
		await delta();
		expect(notes.unreadable(id)).toBe(true);
		const from = server.asked.length;
		await reload();
		await pause(60);
		expect(savesOf().length).toBe(1);
		expect(server.asked.slice(from).filter((a) => a.path.includes(id))).toEqual([]);
		expect(unsyncedIds()).toContain(id);
		chain.add(key);
		chain.setUp = true;
		tellKeys('key');
		await vi.waitFor(async () => expect(await logBody()).toBe(EDITED));
		await vi.waitFor(() => expect(savesOf()).toEqual([]));
		expect(plainAsks().filter((a) => a.path.includes(id) && a.method !== 'GET')).toEqual([]);
	});
});

describe('a tag write to an encrypted note whose doc is not ready', () => {
	it('lists the id first, and reaches the log after a reload', async () => {
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		closing().setTags(id, ['sea']);
		expect(listed(id)).toBe(true);
		expect(storedTags()[id]).toMatchObject({ tags: ['sea'], mark: 0 });
		await pause(60);
		server.offline = false;
		await reload();
		await vi.waitFor(async () => expect((await head())?.tags).toEqual(['sea']));
		expect(storedTags()[id]).toBeUndefined();
		expect(plainAsks()).toEqual([]);
	});

	it('is kept at a 423, and reaches the log', async () => {
		await server.encrypted(id, key, BASE);
		notes.all = [plainRow(id, { body: BASE })];
		notes.loaded = true;
		saves.setTags(id, ['sea']);
		expect(storedTags()[id]).toMatchObject({ tags: ['sea'] });
		await vi.waitFor(() => expect(notes.byId(id)?.encrypted).toBe(true));
		expect(listed(id)).toBe(true);
		expect(notes.byId(id)?.tags).toEqual(['sea']);
		await vi.waitFor(async () => expect((await head())?.tags).toEqual(['sea']));
		await vi.waitFor(() => expect(storedTags()[id]).toBeUndefined());
		expect(server.asks('PUT', /./).length).toBe(1);
		expect(notice.text).toBeNull();
	});
});

describe('a title typed for an encrypted note whose doc is not ready', () => {
	it('lists the id first, and reaches the log after a reload', async () => {
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		closing().setTitle(id, 'Tides');
		expect(listed(id)).toBe(true);
		expect(storedTitles()[id]).toEqual({ title: 'Tides', mark: 0 });
		expect(unsyncedIds()).toContain(id);
		await pause(60);
		server.offline = false;
		await reload();
		await vi.waitFor(async () => expect((await head())?.title).toBe('Tides'));
		expect(storedTitles()[id]).toBeUndefined();
		expect(plainAsks()).toEqual([]);
	});

	it('is stored before its request, and is still stored after a 423 that no page hears', async () => {
		await server.encrypted(id, key, BASE);
		notes.all = [plainRow(id, { body: BASE })];
		notes.loaded = true;
		// The page closes as it sends, so no page gets the response.
		server.offline = true;
		closing().setTitle(id, 'Tides');
		expect(storedTitles()[id]).toEqual({ title: 'Tides' });
		await pause(40);
		expect(storedTitles()[id]).toEqual({ title: 'Tides' });
		server.offline = false;
		await reload();
		await vi.waitFor(async () => expect((await head())?.title).toBe('Tides'));
		await vi.waitFor(() => expect(storedTitles()[id]).toBeUndefined());
		expect(server.asks('PUT', /./).every((a) => a.path.endsWith(id))).toBe(true);
		expect(notes.byId(id)?.encrypted).toBe(true);
	});
});

describe('a write that is stored for an encrypted note whose row the corpus lacks', () => {
	/** The server has the note, and its listing leaves the row out. */
	async function leftOut(store: (page: Saves) => void): Promise<void> {
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		store(closing());
		await pause(40);
		server.offline = false;
		notes.all = [];
	}

	it('reaches the log for a body edit, and no request has it in the clear', async () => {
		await leftOut((page) => page.set(id, BASE, EDITED));
		await reload();
		await vi.waitFor(async () => expect(await logBody()).toBe(EDITED));
		expect(plainAsks()).toEqual([]);
		expect(JSON.stringify(server.asked)).not.toContain('TWOSECRETTEXT');
	});

	it('ends as for a deleted note for a tag list, with no request', async () => {
		await leftOut((page) => page.setTags(id, ['secret-tag']));
		const asked = server.asked.length;
		await reload();
		await vi.waitFor(() => expect(storedTags()[id]).toBeUndefined());
		expect(server.asked.slice(asked)).toEqual([]);
		expect(notice.text).toContain('was deleted before your tag change arrived');
	});

	it('ends as for a deleted note for a title, with no request', async () => {
		await leftOut((page) => page.setTitle(id, 'Secret title'));
		const asked = server.asked.length;
		await reload();
		await vi.waitFor(() => expect(storedTitles()[id]).toBeUndefined());
		expect(server.asked.slice(asked)).toEqual([]);
		expect(notice.text).toBe("couldn't save title");
	});
});

describe('a body edit to a note whose id storage refuses to list', () => {
	it('stays with the page, and leaves the save of an earlier page stored', async () => {
		server.put(plainRow(id, { body: BASE }));
		await notes.load();
		server.offline = true;
		closing().set(id, BASE, EDITED);
		await pause(40);
		expect(savesOf().map((s) => s.body)).toEqual([EDITED]);
		notes.all = [{ ...plainRow(id, { body: BASE }), encrypted: true, private: true }];
		const write = Storage.prototype.setItem;
		vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
			this: Storage,
			name: string,
			value: string
		) {
			if (name.startsWith('ashtwin:encrypted'))
				throw new DOMException('full', 'QuotaExceededError');
			write.call(this, name, value);
		});
		// The page's save is sent by no later test.
		vi.spyOn(notes, 'state').mockReturnValue(new Promise(() => {}));
		const page = closing();
		page.set(id, EDITED, `${EDITED}\nmore`);
		expect(savesOf().map((s) => s.body)).toEqual([EDITED]);
		expect(page.records().map((r) => r.save.body)).toContain(`${EDITED}\nmore`);
	});
});

describe('a save that cannot reach its note', () => {
	async function deleted(over: object): Promise<void> {
		server.put(plainRow(id, { body: BASE, ...over }));
		await notes.load();
		server.offline = true;
		closing().set(id, BASE, EDITED);
		await pause(40);
		server.offline = false;
	}

	const drafts = () => notes.all.filter((row) => row.id !== id);
	const asks = (note: string) => {
		const params = new URL(FakeSocket.of(note)!.url).searchParams;
		return { create: params.get('create'), private: params.get('private') };
	};

	it('is kept as an encrypted draft when the device learned from the row that the note is private', async () => {
		keys.on = chain.on = true;
		await deleted({});
		expect(savesOf()[0]).not.toHaveProperty('private');
		// Only the row says that the note became private.
		server.put(plainRow(id, { body: BASE, private: true }));
		await delta();
		expect(savesOf()).toMatchObject([{ private: true }]);
		server.delete(id);
		await delta();
		expect(notes.byId(id)).toBeUndefined();
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, encrypted: true, private: true });
		expect(listed(draft.id)).toBe(true);
		await vi.waitFor(async () => expect(await logBody(draft.id)).toBe(EDITED));
		expect(server.log.posts[0]).toMatchObject({ through: -1, create: true });
		expect(FakeSocket.of(draft.id)).toBeUndefined();
		expect(JSON.stringify(server.asked)).not.toContain('TWOSECRETTEXT');
	});

	it('is kept as an encrypted draft when the note was encrypted, and asks no plaintext route', async () => {
		keys.on = chain.on = true;
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		closing().set(id, BASE, EDITED);
		await pause(40);
		server.offline = false;
		server.delete(id);
		await delta();
		expect(notes.byId(id)).toBeUndefined();
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, encrypted: true, private: true });
		await vi.waitFor(async () => expect(await logBody(draft.id)).toBe(EDITED));
		expect(plainAsks()).toEqual([]);
		expect(JSON.stringify(server.asked)).not.toContain('TWOSECRETTEXT');
	});

	it('stays stored, and is not kept in plaintext, while the keychain has no record of on for a note that the device has as encrypted', async () => {
		keys.on = chain.on = true;
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		closing().set(id, BASE, EDITED);
		await pause(40);
		server.offline = false;
		server.delete(id);
		await delta();
		expect(notes.form(id)).toBe('encrypted');
		keys.on = chain.on = false;
		await reload();
		await pause(60);
		expect(drafts()).toEqual([]);
		expect(savesOf()).toMatchObject([{ body: EDITED }]);
		expect(FakeSocket.all.filter((s) => s.text().includes('TWOSECRETTEXT'))).toEqual([]);
		expect(JSON.stringify(server.asked)).not.toContain('TWOSECRETTEXT');

		keys.on = chain.on = true;
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, encrypted: true, private: true });
		await vi.waitFor(async () => expect(await logBody(draft.id)).toBe(EDITED));
		expect(JSON.stringify(server.asked)).not.toContain('TWOSECRETTEXT');
	});

	it('is kept as a private draft when the owner made the note private, which took the finder’s access', async () => {
		await deleted({ owner: 'u-bob', title: 'Walnut' });
		// A delete gives Ada the same tombstone and 404 as losing access to Bob's note.
		server.delete(id);
		await delta();
		expect(savesOf()[0]).not.toHaveProperty('private');
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, private: true });
		expect(asks(draft.id)).toEqual({ create: '1', private: '1' });
		expect(notice.text).toBe(
			'Walnut was deleted before your offline edit arrived. Your edit was saved as a private draft.'
		);
	});

	it('is kept as a private draft, not encrypted, when another device made the note private and deleted it', async () => {
		keys.on = chain.on = true;
		await deleted({});
		server.put(plainRow(id, { body: BASE, private: true }));
		server.delete(id);
		await delta();
		expect(savesOf()[0]).not.toHaveProperty('private');
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, private: true });
		expect(draft.encrypted).toBeUndefined();
		expect(listed(draft.id)).toBe(false);
		expect(asks(draft.id)).toEqual({ create: '1', private: '1' });
	});

	it('is kept as a private draft through the socket on a device without encryption', async () => {
		await deleted({ private: true });
		expect(savesOf()).toMatchObject([{ private: true }]);
		server.delete(id);
		await delta();
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, private: true });
		expect(draft.encrypted).toBeUndefined();
		expect(asks(draft.id)).toEqual({ create: '1', private: '1' });
	});

	it('is kept as a private draft of a reader whom the owner took off the note', async () => {
		await deleted({ owner: 'u-bob', private: true, shared: true });
		expect(savesOf()).toMatchObject([{ private: true }]);
		vi.spyOn(notes, 'state').mockRejectedValue(new ApiError(403, 'forbidden'));
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, private: true });
		expect(asks(draft.id)).toEqual({ create: '1', private: '1' });
		expect(notice.text).toContain('You can no longer edit');
	});

	it('is kept as a private draft when an update of it does not decode, though its note is public', async () => {
		server.put(plainRow(id, { body: BASE }));
		await notes.load();
		storeSave('broken', {
			note: id,
			seq: 0,
			base: BASE,
			updates: ['%%%'],
			sent: EDITED,
			body: EDITED
		});
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: EDITED, private: true });
		expect(asks(draft.id)).toEqual({ create: '1', private: '1' });
		expect(notes.byId(id)?.private).toBeUndefined();
		expect(savesOf()).toEqual([]);
	});

	it('stays stored while storage refuses the private mark of its draft, and is kept once storage takes it', async () => {
		await deleted({});
		server.delete(id);
		await delta();
		const write = Storage.prototype.setItem;
		const refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
			this: Storage,
			name: string,
			value: string
		) {
			if (name.startsWith('ashtwin:minted:private/'))
				throw new DOMException('full', 'QuotaExceededError');
			write.call(this, name, value);
		});
		await reload();
		expect(drafts()).toEqual([]);
		expect(savesOf()).toMatchObject([{ body: EDITED }]);
		const draft = savesOf()[0]!.draft!;
		expect(isMinted(draft)).toBe(false);
		expect(FakeSocket.of(draft)).toBeUndefined();
		refused.mockRestore();
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		expect(drafts()[0]).toMatchObject({ id: draft, body: EDITED, private: true });
		expect(asks(draft)).toEqual({ create: '1', private: '1' });
		expect(savesOf()).toEqual([]);
	});

	it('is kept private after a reload that comes before the server has the draft', async () => {
		await deleted({ private: true });
		server.delete(id);
		await delta();
		await reload();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!.id;
		expect(localStorage.getItem(`ashtwin:minted:private/${draft}`)).not.toBeNull();
		const before = FakeSocket.of(draft);
		await closeAll();
		notes.all = notes.all.filter((row) => row.id !== draft);
		await holdUndelivered();
		expect(notes.byId(draft)).toMatchObject({ body: EDITED, private: true });
		await vi.waitFor(() => expect(FakeSocket.of(draft)).not.toBe(before));
		expect(FakeSocket.of(draft)!.closed).toBe(false);
		expect(asks(draft)).toEqual({ create: '1', private: '1' });
	});
});
