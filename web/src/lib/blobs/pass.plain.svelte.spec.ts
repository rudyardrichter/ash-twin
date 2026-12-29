import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { keys } from '$lib/keys/state.svelte';
import type { NoteDoc } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { FakeSocket, plainRow } from '$lib/notes/encrypted-testing';
import { enlist } from '$lib/notes/listed';
import { userKey } from '$lib/notes/log-testing';
import { raiseMark } from '$lib/notes/mark';
import { forgetMinted, markMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import { forgetUnsynced, markUnsynced, storeTags, storeTitle } from '$lib/notes/unsynced';

import { cacheHas, image, itemBytes, lineOf, oldRow, type Image } from './blob-testing';
import { readItem } from './images-db';
import { lined, moveOld, pasted, unsentImages } from './items';
import { Outbox, type Again } from './pass';
import { EVERY, World } from './pass-testing';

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

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	const { FakeSocket } = await import('$lib/notes/encrypted-testing');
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

const MINUTE = 60_000;
const NOTHING: Again = { all: false, notes: new Set(), items: new Set() };

let w: World;
let outbox: Outbox;
let id = '';
let img: Image;
let n = 0;
let held: NoteDoc[] = [];

const rowFetches = (note = id) => w.server.asks('GET', new RegExp(`^/api/notes/${note}$`)).length;
const plainPuts = () => w.blobs.puts.filter((c) => !c.name.endsWith('.enc')).map((c) => c.name);

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('pass-plain-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	outbox = new Outbox();
	id = w.id();
	img = await image(`plain-${n++}`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const doc of held) doc.release();
	held = [];
	outbox.kill();
	await w.stop();
});

describe('an image pasted into a note that the server reads', () => {
	it('is uploaded plain after a fetch of the row, and goes into the cache at the 2xx', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		const before: number[] = [];
		w.blobs.before = () => void before.push(rowFetches());
		expect(await cacheHas(img.name)).toBe(false);

		const again = await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(before).toEqual([1]);
		expect(w.blobs.puts[0]!.bytes).toEqual(img.bytes);
		expect(w.blobs.hasPlain(img.name)).toBe(true);
		expect(await cacheHas(img.name)).toBe(true);
		expect(again).toEqual({ all: false, notes: new Set(), items: new Set() });
		// The second fetch is the one after the upload that "done" requires.
		expect(rowFetches()).toBe(2);
		expect(await readItem(img.name)).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
		expect(await unsentImages()).toBe(0);
	});

	it("doesn't open a doc for it: an image that goes plain doesn't require a look at the text", async () => {
		w.plain(id, 'no line here');
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		await outbox.pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('stays in the item while the id is in the list of unsent docs, and a later pass uploads nothing', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		markUnsynced(id);

		await outbox.pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toMatchObject({
			server: true,
			notes: { [id]: { plain: true } }
		});
		expect(rowFetches()).toBe(1);

		forgetUnsynced(id);
		await outbox.pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
		// The server had the bytes and the device had sent the note before
		// this fetch, so it's the fetch that "done" requires.
		expect(rowFetches()).toBe(2);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('stays while the id is minted, and while a save, a tag write or a retitle is stored', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		markMinted(id);
		await outbox.pass(EVERY);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();

		forgetMinted([id]);
		storeTags(id, { tags: ['a'], before: [] });
		await outbox.pass(EVERY);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();

		storeTags(id, null);
		storeTitle(id, { title: 'New title' });
		await outbox.pass(EVERY);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();

		storeTitle(id, null);
		await outbox.pass(EVERY);
		expect(await readItem(img.name)).toBeUndefined();
		expect(plainPuts()).toEqual([img.name]);
	});
});

describe('a note that waits to be encrypted, on a device that has `on`', () => {
	beforeEach(() => {
		keys.on = w.chain.on = true;
	});

	it('doesn\'t get a plain upload, and its yes for "goes plain" becomes a no', async () => {
		// The store has an older row, which says public.
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		w.plain(id, lineOf(img.name), { private: true });

		const again = await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect(again).toEqual(NOTHING);
		// A write of the pass raises no count.
		expect(await readItem(img.name)).toMatchObject({
			count: 1,
			notes: { [id]: { plain: false } }
		});
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('is uploaded plain when a later row says shared, if the doc has the line', async () => {
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, false, Date.now() - 2 * MINUTE);
		await outbox.pass(EVERY);
		expect(plainPuts()).toEqual([]);

		w.plain(id, lineOf(img.name), { private: true, shared: true });
		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
	});

	it("doesn't get a plain upload for a line alone when the row says shared, and leaves the item", async () => {
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, w.id(), false);
		await lined([img.name], id);
		w.plain(id, lineOf(img.name), { private: true, shared: true });

		await outbox.pass({ all: false, notes: new Set([id]), items: new Set() });

		expect(plainPuts()).toEqual([]);
		expect((await readItem(img.name))?.notes[id]).toBeUndefined();
	});
});

describe('a private note of the person, on a device without `on`', () => {
	it('gets the image plain, and stays until a read of the keys answers with no list', async () => {
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		w.chain.reached = false;

		const failed = await outbox.pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
		expect(w.chain.reads).toBe(1);
		expect([...failed.notes]).toEqual([id]);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();

		// The page loads again, and the read comes after the upload of the page before.
		w.chain.reached = true;
		await new Outbox().pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
		expect(w.chain.reads).toBe(2);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('stays when the read gives a list: the device then has `on`', async () => {
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		w.chain.onRead = () => void (keys.on = w.chain.on = true);

		const again = await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(again).toEqual(NOTHING);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();
		// The note now waits to be encrypted.
		await outbox.pass(EVERY);
		expect((await readItem(img.name))?.notes[id]).toMatchObject({ plain: false });
	});

	it("doesn't make a read for a row that is shared, public, or of another person", async () => {
		const shared = w.id();
		const theirs = w.id();
		w.plain(id, lineOf(img.name));
		w.plain(shared, lineOf(img.name), { private: true, shared: true });
		w.plain(theirs, lineOf(img.name), { owner: 'u-bob', private: true, shared: true });
		await notes.load();
		for (const note of [id, shared, theirs]) await pasted(img.name, img.bytes, note, true);

		await outbox.pass(EVERY);

		expect(w.chain.reads).toBe(0);
		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});
});

describe('a row that is refused, or that the device cannot read', () => {
	it("doesn't get an upload or a doc, and the other notes and items go on", async () => {
		const refused = w.id();
		const unreadable = w.id();
		const other = await image('for the plain note');
		// A plaintext row for a note that the device has as encrypted, with no proof.
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${refused}`, ydoc);
		await idb.whenSynced;
		ydoc.getText('content').insert(0, 'text of this device');
		await raiseMark(idb, 5);
		await idb.destroy();
		enlist(refused);
		w.server.put(plainRow(refused, { body: lineOf(img.name) }));
		// An encrypted row under a user key that the device doesn't have.
		const theirs = await userKey();
		w.server.log.newest = theirs.id;
		await w.server.encrypted(unreadable, theirs, 'tide');
		w.server.log.newest = w.key.id;
		w.plain(id, lineOf(other.name));
		await notes.load();
		expect(notes.byId(refused)?.refused).toBe('proof');
		await pasted(img.name, img.bytes, refused, true);
		await pasted(img.name, img.bytes, unreadable, true);
		await pasted(img.name, img.bytes, id, false, Date.now() - 2 * MINUTE);
		await pasted(other.name, other.bytes, id, true);

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(plainPuts()).toEqual([other.name]);
		expect(w.blobs.puts).toHaveLength(1);
		expect(FakeSocket.of(refused)).toBeUndefined();
		expect(FakeSocket.of(unreadable)).toBeUndefined();
		expect(w.server.asks('GET', /\/encrypted/)).toEqual([]);
		const item = await readItem(img.name);
		expect(item?.notes[refused]).toMatchObject({ plain: false });
		expect(item?.notes[unreadable]).toMatchObject({ plain: false });
		expect(item?.notes[id]).toBeUndefined();
		expect(await readItem(other.name)).toBeUndefined();
	});
});

describe('a request that fails', () => {
	beforeEach(async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
	});

	it('with a 422 for an upload is logged, and is not tried again until the page loads again', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		w.blobs.before = () => new Response('{}', { status: 422 });

		expect(await outbox.pass(EVERY)).toEqual(NOTHING);
		expect(error).toHaveBeenCalled();
		w.blobs.before = null;
		await outbox.pass(EVERY);
		expect(w.blobs.puts).toHaveLength(1);
		expect(await unsentImages()).toBe(1);

		await new Outbox().pass(EVERY);
		expect(w.blobs.puts).toHaveLength(2);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('with a 400 for the fetch of a row is logged, and is not tried again until then', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const real = globalThis.fetch;
		const bad = () => new Response('{"error":"bad"}', { status: 400 });
		globalThis.fetch = async (input, init) =>
			String(input).endsWith(`/api/notes/${id}`) ? bad() : real(input, init);
		try {
			expect(await outbox.pass(EVERY)).toEqual(NOTHING);
			expect(error).toHaveBeenCalled();
		} finally {
			globalThis.fetch = real;
		}
		await outbox.pass(EVERY);
		expect(w.blobs.puts).toHaveLength(0);
		await new Outbox().pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
	});

	it('with a 503, or with no answer, is taken again a minute later', async () => {
		w.blobs.before = () => new Response(null, { status: 503 });
		expect([...(await outbox.pass(EVERY)).notes]).toEqual([id]);
		w.blobs.before = () => {
			throw new TypeError('Failed to fetch');
		};
		expect([...(await outbox.pass(EVERY)).notes]).toEqual([id]);
		w.blobs.before = null;
		w.server.offline = true;
		expect([...(await outbox.pass(EVERY)).notes]).toEqual([id]);
		expect(w.blobs.puts).toHaveLength(2);
		expect(await unsentImages()).toBe(1);
	});

	it('with a 401 waits for the sign-in, with no pass a minute later', async () => {
		w.blobs.before = () => new Response(null, { status: 401 });
		expect(await outbox.pass(EVERY)).toEqual(NOTHING);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();
	});

	it('of the write that the server has the bytes does not make a second upload', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const real = IDBObjectStore.prototype.put;
		outbox.at = (effect) => {
			if (effect !== 'put') return;
			IDBObjectStore.prototype.put = () => {
				throw new DOMException('quota', 'QuotaExceededError');
			};
		};
		const again = await outbox.pass(EVERY).finally(() => {
			IDBObjectStore.prototype.put = real;
			outbox.at = null;
		});
		expect([...again.notes]).toEqual([id]);
		expect(await readItem(img.name)).toMatchObject({ server: false });

		await outbox.pass(EVERY);

		expect(w.blobs.puts).toHaveLength(1);
		expect(await cacheHas(img.name)).toBe(true);
		expect(await readItem(img.name)).toBeUndefined();
	});
});

describe('a read of the bytes that rejects', () => {
	// The worker's read rejects when it can't read the store. Here the hook
	// rejects instead, after the read.
	it('keeps the note in its item, and a later pass uploads', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		outbox.at = (effect) => {
			if (effect === 'own') throw new DOMException('the read failed', 'UnknownError');
		};

		const again = await outbox.pass(EVERY);

		expect([...again.notes]).toEqual([id]);
		expect(plainPuts()).toEqual([]);
		expect(await readItem(img.name)).toMatchObject({ bytes: true });
		expect((await readItem(img.name))?.notes[id]).toBeDefined();

		outbox.at = null;
		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
	});
});

describe('the rows of the build before', () => {
	it('are uploaded plain once, with no fetch of a row, also when no note has the name', async () => {
		await oldRow(img);
		await moveOld();
		expect(await unsentImages()).toBe(1);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(w.server.asked).toEqual([]);
		expect(await cacheHas(img.name)).toBe(true);
		expect(await readItem(img.name)).toBeUndefined();
		expect(await unsentImages()).toBe(0);
		await outbox.pass(EVERY);
		expect(w.blobs.puts).toHaveLength(1);
	});

	it('stay, and are counted as unsent, while that upload fails', async () => {
		await oldRow(img);
		await moveOld();
		w.blobs.before = () => new Response(null, { status: 503 });

		const again = await outbox.pass(EVERY);

		expect([...again.items]).toEqual([img.name]);
		expect(await readItem(img.name)).toMatchObject({ old: true, server: false });
		expect(await unsentImages()).toBe(1);
		w.blobs.before = null;
		await outbox.pass({ all: false, notes: new Set(), items: again.items });
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('are uploaded for an item that was there, which keeps its note until the pass is done with it', async () => {
		w.plain(id, 'the line is gone');
		await notes.load();
		await pasted(img.name, img.bytes, id, false, Date.now() - 2 * MINUTE);
		await oldRow(img);
		await moveOld();

		await outbox.pass(EVERY);

		// The plain upload is the old row's. The look found no line, and took the note out.
		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});
});

describe('the order of a pass', () => {
	it('is by the oldest item of each note, and not by the names of the items', async () => {
		const a = w.id();
		const b = w.id();
		const c = w.id();
		for (const note of [a, b, c]) w.plain(note, 'text');
		await notes.load();
		const [i1, i2, i3, i4] = await Promise.all(
			['one', 'two', 'three', 'four'].map((s) => image(s))
		);
		const tick = () => new Promise((r) => setTimeout(r, 2));
		// The oldest item has note c, the next has b and c, then a, then b again.
		await pasted(i1!.name, i1!.bytes, c, true);
		await tick();
		await pasted(i2!.name, i2!.bytes, b, true);
		await pasted(i2!.name, i2!.bytes, c, true);
		await tick();
		await pasted(i3!.name, i3!.bytes, a, true);
		await tick();
		await pasted(i4!.name, i4!.bytes, b, true);

		await outbox.pass(EVERY);

		// A doc load that the spec before started can request its own note here.
		const fetched = w.server.asked
			.filter((r) => r.method === 'GET' && r.path.startsWith('/api/notes/'))
			.map((r) => r.path.replace('/api/notes/', ''))
			.filter((path) => [a, b, c].some((note) => path.startsWith(note)));
		expect([...new Set(fetched)]).toEqual([c, b, a]);
		// One fetch of the row for a note with two items, and the fetch that "done" requires.
		expect(fetched.filter((note) => note === c)).toHaveLength(2);
		// By note: c with its two items, then b, whose first item is uploaded, then a.
		expect(plainPuts()).toEqual([i1!.name, i2!.name, i4!.name, i3!.name]);
		expect(await unsentImages()).toBe(0);
	});
});

describe('two tabs', () => {
	beforeEach(async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
	});

	it('the tab that does not get the lock of an item leaves the item out for a minute', async () => {
		const other = new Outbox();
		let release!: () => void;
		w.blobs.before = () => new Promise<void>((r) => (release = r));
		const first = outbox.pass(EVERY);
		await vi.waitFor(() => expect(w.blobs.asked).toHaveLength(1));

		const again = await other.pass(EVERY);

		expect([...again.items]).toEqual([img.name]);
		expect(again.notes.size).toBe(0);
		expect(w.blobs.asked).toHaveLength(1);
		w.blobs.before = null;
		release();
		await first;
		// A minute later it takes that item, which the first tab has finished.
		await other.pass({ all: false, notes: new Set(), items: again.items });
		expect(w.blobs.puts).toHaveLength(1);
		other.kill();
	});

	it('a browser with no locks runs the pass', async () => {
		const locks = Object.getOwnPropertyDescriptor(Navigator.prototype, 'locks')!;
		Object.defineProperty(Navigator.prototype, 'locks', {
			configurable: true,
			get: () => undefined
		});
		try {
			await outbox.pass(EVERY);
		} finally {
			Object.defineProperty(Navigator.prototype, 'locks', locks);
		}
		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});
});
