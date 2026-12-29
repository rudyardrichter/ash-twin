import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys, tellKeys } from '$lib/keys/state.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { enlist } from '$lib/notes/listed';
import { forgetMinted, markMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import { forgetUnsynced, markUnsynced, storeTags } from '$lib/notes/unsynced';

import { image, lineOf, wipeImages, type Image } from './blob-testing';
import { closeImages, IMAGES_DB, items, readItem, readItems } from './images-db';
import { pasted } from './items';
import { World } from './pass-testing';
import { drain, linesTyped, PACE, startUploads } from './upload';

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

const WAS = { ...PACE };
const MINUTE = 60_000;

let w: World;
let id = '';
let img: Image;
let n = 0;

const rowFetches = (note = id) => w.server.asks('GET', new RegExp(`^/api/notes/${note}$`)).length;
const plainPuts = () => w.blobs.puts.filter((c) => !c.name.endsWith('.enc')).map((c) => c.name);
const answersOf = async (note = id) => (await readItem(img.name))?.notes[note];
const gone = () => vi.waitFor(async () => expect(await readItem(img.name)).toBeUndefined());

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('upload-warm');
	// So that startUploads' own first pass finds the outbox empty.
	startUploads();
	await drain();
});

beforeEach(async () => {
	w = await World.start();
	// The start of the world wiped the database, and the tab's copy with it.
	await items();
	flags.chain = w.chain;
	Object.assign(PACE, { again: 120, typed: 60 });
	id = w.id();
	img = await image(`upload-${n++}`);
});

afterEach(async () => {
	// A pass of this test must not run into the next test's server.
	await drain();
	await w.stop();
	Object.assign(PACE, WAS);
});

afterAll(() => {
	vi.restoreAllMocks();
});

describe('one pass at a time', () => {
	it('runs one pass after a pass for whatever asked during it, however often', async () => {
		// The second note waits in each pass, so each pass fetches its row once.
		const waiting = w.id();
		w.plain(id, lineOf(img.name));
		w.plain(waiting, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		await pasted(img.name, img.bytes, waiting, true);
		markUnsynced(waiting);
		let release!: () => void;
		w.blobs.before = () => new Promise<void>((r) => (release = r));

		const first = drain();
		await vi.waitFor(() => expect(w.blobs.asked).toHaveLength(1));
		const during = [drain(), drain(), drain()];
		w.blobs.before = null;
		release();
		await Promise.all([first, ...during]);

		expect(rowFetches(waiting)).toBe(2);
		expect(plainPuts()).toEqual([img.name]);
		forgetUnsynced(waiting);
	});

	it('takes a paste that came during a pass in the pass after it', async () => {
		const other = await image('pasted during the pass');
		w.plain(id, `${lineOf(img.name)}\n${lineOf(other.name)}`);
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		let release!: () => void;
		w.blobs.before = () => new Promise<void>((r) => (release = r));

		const first = drain();
		await vi.waitFor(() => expect(w.blobs.asked).toHaveLength(1));
		await pasted(other.name, other.bytes, id, true);
		const second = drain();
		w.blobs.before = null;
		release();
		await Promise.all([first, second]);

		expect(plainPuts()).toEqual([img.name, other.name]);
		expect(await readItems()).toEqual([]);
	});
});

describe('an outbox that cannot be opened', () => {
	it('gets a pass at each retry, and not one pass after another', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		await closeImages();
		// A database of a later version, which this version can't open.
		await new Promise<void>((resolve, reject) => {
			const req = indexedDB.open(IMAGES_DB, 2);
			req.onsuccess = () => {
				req.result.close();
				resolve();
			};
			req.onerror = () => reject(req.error);
		});

		await drain();
		await new Promise((r) => setTimeout(r, 3 * PACE.again));

		const failed = error.mock.calls.filter(([said]) => said === 'images: a pass failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed.length).toBeLessThan(8);

		// The retry that is armed must not take a note of the next test.
		await wipeImages();
		await new Promise((r) => setTimeout(r, PACE.again + 50));
		await drain();
	});
});

describe('a minute after a pass in which a request failed', () => {
	it('a pass only takes the notes whose request failed', async () => {
		const waiting = w.id();
		const other = await image('waits for its doc');
		w.plain(id, lineOf(img.name));
		w.plain(waiting, lineOf(other.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		await pasted(other.name, other.bytes, waiting, true);
		markUnsynced(waiting);
		let failed = 0;
		w.blobs.before = (call) =>
			call.name === img.name && failed++ === 0 ? new Response(null, { status: 503 }) : undefined;

		await drain();
		expect(rowFetches(waiting)).toBe(1);
		expect(await answersOf()).toBeDefined();

		await gone();
		expect(rowFetches(waiting)).toBe(1);
		expect(plainPuts().filter((name) => name === img.name)).toHaveLength(2);
		forgetUnsynced(waiting);
	});
});

describe('a note that waits for something', () => {
	it('gets a pass when its id leaves the list of unsent docs', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		markUnsynced(id);
		await drain();
		expect(await answersOf()).toBeDefined();

		forgetUnsynced(id);

		await gone();
		expect(plainPuts()).toEqual([img.name]);
	});

	it('gets a pass when its id leaves the list of minted ids', async () => {
		markMinted(id);
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		await drain();
		expect(w.blobs.asked).toEqual([]);

		w.plain(id, lineOf(img.name));
		forgetMinted([id]);

		await gone();
		expect(plainPuts()).toEqual([img.name]);
	});

	it('gets a pass when the last write that was stored for it is gone', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		storeTags(id, { tags: ['a'], before: [] });
		await drain();
		expect(await answersOf()).toBeDefined();

		storeTags(id, null);

		await gone();
	});

	it('gets a pass when the store takes a row with another form', async () => {
		keys.on = w.chain.on = true;
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, false, Date.now() - 2 * MINUTE);
		await drain();
		expect(w.blobs.asked).toEqual([]);

		w.plain(id, lineOf(img.name), { private: true, shared: true });
		await notes.refetch(id);

		await gone();
		expect(plainPuts()).toEqual([img.name]);
	});

	it("doesn't get a pass for a row with the form that the pass found", async () => {
		keys.on = w.chain.on = true;
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		await drain();
		const fetched = rowFetches();

		await notes.refetch(id);
		await new Promise((r) => setTimeout(r, 60));

		expect(rowFetches()).toBe(fetched + 1);
	});

	it('gets a pass when the device can send again', async () => {
		await w.server.encrypted(id, w.key, lineOf(img.name));
		await notes.load();
		enlist(id);
		await pasted(img.name, img.bytes, id, false);
		w.chain.now = null;
		await drain();
		expect(w.blobs.asked).toEqual([]);

		w.chain.now = w.key;
		tellKeys('send');

		await gone();
		expect(w.blobs.puts.map((c) => c.name.endsWith('.enc'))).toEqual([true]);
	});

	it('gets a pass when the network comes back', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		w.server.offline = true;
		Object.assign(PACE, { again: MINUTE });
		await drain();
		expect(await answersOf()).toBeDefined();

		w.server.offline = false;
		window.dispatchEvent(new Event('online'));

		await gone();
	});
});

describe('the record of `on`', () => {
	it('makes a yes for "goes plain" a no for a note that then waits to be encrypted, and starts a pass', async () => {
		const shared = w.id();
		w.plain(id, lineOf(img.name), { private: true });
		w.plain(shared, lineOf(img.name), { private: true, shared: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		await pasted(img.name, img.bytes, shared, true);
		const fetched = rowFetches();

		keys.on = w.chain.on = true;
		tellKeys('on');

		await vi.waitFor(async () => expect((await answersOf())?.plain).toBe(false));
		await vi.waitFor(() => expect(rowFetches()).toBe(fetched + 1));
		await drain();
		// The other note takes plain images, and got its upload.
		expect(await answersOf(shared)).toBeUndefined();
		expect(await answersOf()).toMatchObject({ plain: false });
	});
});

describe('a row that the store takes', () => {
	it('makes a yes for "goes plain" a no when the device then has the note as encrypted', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		w.server.offline = true;
		await pasted(img.name, img.bytes, id, true);
		const count = (await readItem(img.name))!.count;

		// Another device encrypted the note, and its row arrives.
		w.server.offline = false;
		w.docs.delete(id);
		await w.server.encrypts(id, w.key, new (await import('yjs')).Doc());
		await notes.refetch(id);

		await vi.waitFor(async () => expect((await answersOf())?.plain ?? false).toBe(false));
		// Outside a pass, the write raises the count.
		expect((await readItem(img.name))?.count ?? count + 1).toBeGreaterThan(count);
	});

	it('makes that yes a no when the row came before the copy of the items was loaded', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		w.docs.delete(id);
		await w.server.encrypts(id, w.key, new (await import('yjs')).Doc());
		// As at a page load, before the first read of the outbox has ended.
		await closeImages();

		await notes.refetch(id);
		// No pass can fetch the row, so `lookAll` alone makes the answer a no.
		w.server.offline = true;

		await vi.waitFor(async () => expect(await answersOf()).toMatchObject({ plain: false }));
		expect(plainPuts()).toEqual([]);
	});
});

describe('a line that the typing of the person puts into a note', () => {
	it('gives the image nothing in a note that takes plain images', async () => {
		w.plain(id, 'text');
		await notes.load();

		linesTyped(id, [img.name]);
		await new Promise((r) => setTimeout(r, 150));

		expect(await readItems()).toEqual([]);
		expect(rowFetches()).toBe(0);
	});

	it('gives the item the note, and starts one pass after the last such line', async () => {
		// With its id in the list, the device has the note as encrypted.
		enlist(id);
		await notes.load();

		linesTyped(id, [img.name]);
		linesTyped(id, [img.name]);
		await new Promise((r) => setTimeout(r, 30));
		linesTyped(id, [img.name]);
		expect(rowFetches()).toBe(0);
		await vi.waitFor(async () =>
			expect(await answersOf()).toEqual({ pasted: null, plain: false, deleted: null })
		);

		// The pass finds the note gone and takes it out. One fetch means one pass.
		await gone();
		await new Promise((r) => setTimeout(r, 150));
		expect(rowFetches()).toBe(1);
		expect(w.blobs.asked).toEqual([]);
	});
});
