import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';
import { decrypt, imageKey } from '$lib/keys/aead';
import { hex } from '$lib/keys/encode';
import { tellKeys } from '$lib/keys/state.svelte';
import { closeAll } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { FakeSocket } from '$lib/notes/encrypted-testing';
import { enlist } from '$lib/notes/listed';
import { sealUpdate, userKey } from '$lib/notes/log-testing';
import { markMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';

import {
	cacheHas,
	image,
	itemBytes,
	keptAll,
	keptAt,
	lineOf,
	oldRow,
	putKept,
	type Image
} from './blob-testing';
import { seedCache } from './cache';
import { makeField } from './fields';
import { readItem } from './images-db';
import { lined, moveOld, pasted, unsentImages } from './items';
import { Outbox, PACE, type Again } from './pass';
import { EVERY, World } from './pass-testing';

const flags = vi.hoisted(() => ({ chain: null as unknown }));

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

const NOTHING: Again = { all: false, notes: new Set(), items: new Set() };

let w: World;
let outbox: Outbox;
let id = '';
let img: Image;
let n = 0;

const hashOf = (image: Image) => image.name.slice(0, 32);
const sealedPuts = () => w.blobs.puts.filter((c) => c.name.endsWith('.enc'));
const plainPuts = () => w.blobs.puts.filter((c) => !c.name.endsWith('.enc')).map((c) => c.name);
const rowFetches = () => w.server.asks('GET', new RegExp(`^/api/notes/${id}$`)).length;
const pulls = () => w.server.asks('GET', new RegExp(`^/api/notes/${id}/encrypted`)).length;

/** An encrypted note that another device made. */
async function encryptedWith(body = lineOf(img.name)): Promise<Y.Doc> {
	const theirs = await w.server.encrypted(id, w.key, body);
	await notes.load();
	enlist(id);
	return theirs;
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('pass-encrypted-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	outbox = new Outbox();
	id = w.id();
	img = await image(`encrypted-${n++}`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	outbox.kill();
	await w.stop();
});

describe('an image pasted into an encrypted note', () => {
	it('is only uploaded encrypted, and the doc gets its field after the 2xx', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(plainPuts()).toEqual([]);
		expect(w.blobs.gets).toEqual([]);
		const [put] = sealedPuts();
		expect(sealedPuts()).toHaveLength(1);
		expect(put!.name).toMatch(/^[0-9a-f]{32}\.enc$/);
		// Under the user key that the device encrypts with.
		expect(hex(put!.bytes!.subarray(1, 9))).toBe(w.key.id);
		const plain = await decrypt(await imageKey(w.key.key), { kind: 'image' }, put!.bytes!);
		expect(plain).toEqual(img.bytes);
		// The field is in the log, under the note key, with both hashes.
		const hash = put!.name.slice(0, 32);
		expect(await w.fields(id)).toEqual([{ encrypted: hash, plain: hashOf(img) }]);
		expect(await keptAt(hash)).toEqual({ hash, plain: hashOf(img), bytes: img.bytes });
		expect(await cacheHas(img.name)).toBe(false);
		expect(await readItem(img.name)).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
		// No fetch of a row after the push.
		expect(rowFetches()).toBe(1);
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('gets nothing while the device cannot send', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		w.chain.now = null;

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(w.blobs.asked).toEqual([]);
		expect(pulls()).toBe(0);
		expect(await unsentImages()).toBe(1);
	});

	it('is never uploaded plain when its yes for "goes plain" came from an older row', async () => {
		await encryptedWith();
		// The device had the note as plain at the paste.
		await pasted(img.name, img.bytes, id, true);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect(sealedPuts()).toHaveLength(1);
	});

	it('is uploaded nothing for, and nothing is kept, when the doc has a field for it', async () => {
		const theirs = await encryptedWith();
		const before = Y.encodeStateVector(theirs);
		const field = await makeField(id, w.key, 'e'.repeat(32), hashOf(img));
		theirs.getMap('meta').set(field.name, field.value);
		const update = Y.encodeStateAsUpdate(theirs, before);
		w.server.log.postNow(id, await sealUpdate(w.key, id, update));
		await pasted(img.name, img.bytes, id, false);

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(w.blobs.asked).toEqual([]);
		expect(await keptAll()).toEqual([]);
		// A field that a pull gave the doc is in no queue, so the note leaves.
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('uploads nothing before the transport has finished its resync', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		let release!: () => void;
		w.server.log.before = (call) =>
			call.kind === 'pull' ? new Promise<void>((r) => (release = r)) : undefined;
		const running = outbox.pass(EVERY);
		await vi.waitFor(() => expect(pulls()).toBe(1));
		await new Promise((r) => setTimeout(r, 60));
		expect(w.blobs.asked).toEqual([]);
		w.server.log.before = null;
		release();
		await running;
		expect(sealedPuts()).toHaveLength(1);
	});

	it('leaves the note when a request of its log fails, and does not wait for it', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		// A wait as long as this would end the test.
		PACE.quiet = 60_000;
		w.server.log.before = () => {
			throw new TypeError('Failed to fetch');
		};

		const again = await outbox.pass(EVERY);

		expect([...again.notes]).toEqual([id]);
		expect(w.blobs.asked).toEqual([]);
		expect(await readItem(img.name)).toBeDefined();
	});

	it('leaves the note when its transport stops, and does not wait for it', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		// A wait as long as this would end the test.
		PACE.quiet = 60_000;
		// The entry has no transport after this response.
		w.server.log.before = () => {
			throw new ApiError(423, 'the note is not encrypted');
		};

		const again = await outbox.pass(EVERY);

		expect([...again.notes]).toEqual([id]);
		expect(w.blobs.asked).toEqual([]);
		expect(await readItem(img.name)).toBeDefined();
	});
});

describe('a line that the person put into an encrypted note', () => {
	it('gets the image encrypted from `kept`, on a device that drew the image', async () => {
		await encryptedWith();
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(img), bytes: img.bytes });
		await lined([img.name], id);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		const hash = sealedPuts()[0]!.name.slice(0, 32);
		expect(await w.fields(id)).toEqual([{ encrypted: hash, plain: hashOf(img) }]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('gets the image encrypted from the cache, which has it under the whole name', async () => {
		await encryptedWith();
		await seedCache(img.name, new Blob([img.bytes]));
		await lined([img.name], id);

		await outbox.pass(EVERY);

		expect(sealedPuts()).toHaveLength(1);
		expect(w.blobs.gets).toEqual([]);
		expect((await w.fields(id))[0]?.plain).toBe(hashOf(img));
	});

	it('leaves the item with no upload on a device that has no copy of the image', async () => {
		await encryptedWith();
		await lined([img.name], id);

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(w.blobs.asked).toEqual([]);
		expect(await w.fields(id)).toEqual([]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('sends the same requests with a copy and with none, until the upload', async () => {
		// Two notes, so that each pass opens its note for the first time.
		const second = w.id();
		const other = await image('no copy of this one');
		await w.server.encrypted(second, w.key, lineOf(other.name));
		await encryptedWith();
		enlist(second);
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(img), bytes: img.bytes });
		await lined([img.name], id);
		await lined([other.name], second);
		w.server.asked.length = 0;
		const requestsOf = (note: string) =>
			w.server.asked
				.filter((r) => r.path.includes(note))
				.map((r) => `${r.method} ${r.path.replace(/\?.*/, '').replace(note, ':id')}`);

		await outbox.pass(EVERY);

		const withCopy = requestsOf(id);
		const upload = withCopy.findIndex((r) => r.startsWith('POST'));
		expect(upload).toBeGreaterThan(0);
		expect(requestsOf(second)).toEqual(withCopy.slice(0, upload));
		expect(sealedPuts()).toHaveLength(1);
	});
});

describe('the user key of an encrypted upload', () => {
	it('after a 409 with a key id reads the keys, and the next pass uploads under the new key', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		const newer = await userKey();
		w.blobs.newest = newer.id;
		w.server.log.newest = newer.id;
		w.chain.onRead = () => w.chain.add(newer);

		const first = await outbox.pass(EVERY);

		expect(first).toEqual(NOTHING);
		expect(w.chain.reads).toBe(1);
		expect(await w.fields(id)).toEqual([]);
		expect(await keptAll()).toEqual([]);

		await outbox.pass(EVERY);
		const puts = sealedPuts();
		expect(puts).toHaveLength(2);
		expect(hex(puts[1]!.bytes!.subarray(1, 9))).toBe(newer.id);
		expect(await w.fields(id)).toEqual([
			{ encrypted: puts[1]!.name.slice(0, 32), plain: hashOf(img) }
		]);
	});

	it("uploads nothing more for the note when the read doesn't give a newer key, until the device gets one", async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		const newer = await userKey();
		w.blobs.newest = newer.id;

		await outbox.pass(EVERY);
		await outbox.pass(EVERY);
		expect(sealedPuts()).toHaveLength(1);
		expect(w.chain.reads).toBe(1);

		w.server.log.newest = newer.id;
		w.chain.add(newer);
		tellKeys('key');
		await outbox.pass(EVERY);
		expect(sealedPuts()).toHaveLength(2);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it("doesn't write a field when the device encrypts with another key at the 2xx", async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		const newer = await userKey();
		w.blobs.before = () => w.chain.add(newer);

		const again = await outbox.pass(EVERY);

		expect(sealedPuts()).toHaveLength(1);
		expect([...again.notes]).toEqual([id]);
		expect(await w.fields(id)).toEqual([]);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();
	});
});

describe('an upload whose 2xx comes after the entry left its transport', () => {
	it("doesn't write a field, and the next pass writes it with the hash that the tab has", async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		let closed = false;
		outbox.at = async (effect) => {
			if (effect !== 'put' || closed) return;
			closed = true;
			await closeAll();
		};

		const again = await outbox.pass(EVERY);
		expect([...again.notes]).toEqual([id]);
		expect(await w.fields(id)).toEqual([]);

		outbox.at = null;
		await outbox.pass(EVERY);
		// It encrypts no image a second time for one note under one user key.
		expect(sealedPuts()).toHaveLength(1);
		const hash = sealedPuts()[0]!.name.slice(0, 32);
		expect(await w.fields(id)).toEqual([{ encrypted: hash, plain: hashOf(img) }]);
		expect(await readItem(img.name)).toBeUndefined();
	});
});

describe('a note whose transport posts nothing more in this page load', () => {
	it('keeps its image until the page loads again, and the next page sends the field', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		// The server rejects the post of the field as too large.
		w.server.log.blobMax = 10;

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect((await readItem(img.name))?.notes[id]).toBeDefined();
		expect(await w.fields(id)).toEqual([]);
		const fetched = rowFetches();
		await outbox.pass(EVERY);
		expect(rowFetches()).toBe(fetched);

		// The page that loads next has a transport that posts.
		await closeAll();
		w.server.log.blobMax = 1_000_000;
		await new Outbox().pass(EVERY);
		expect((await w.fields(id))[0]?.plain).toBe(hashOf(img));
		expect(await readItem(img.name)).toBeUndefined();
		expect(plainPuts()).toEqual([]);
	});
});

describe('a note that this device minted and has as encrypted', () => {
	it('is created with the resync, and the image is uploaded encrypted after the create', async () => {
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
		await idb.whenSynced;
		ydoc.getText('content').insert(0, lineOf(img.name));
		await new Promise((r) => setTimeout(r, 30));
		await idb.destroy();
		await notes.load();
		enlist(id);
		markMinted(id);
		await pasted(img.name, img.bytes, id, false);
		const order: string[] = [];
		w.blobs.before = () => void order.push(w.server.log.rows.has(id) ? 'created' : 'no note');

		await outbox.pass(EVERY);

		expect(order).toEqual(['created']);
		expect(plainPuts()).toEqual([]);
		expect(sealedPuts()).toHaveLength(1);
		expect((await w.fields(id))[0]?.plain).toBe(hashOf(img));
	});
});

describe('an image for a plain note and for an encrypted note', () => {
	it('is uploaded plain once and encrypted once', async () => {
		const plain = w.id();
		await w.server.encrypted(id, w.key, lineOf(img.name));
		w.plain(plain, lineOf(img.name));
		await notes.load();
		enlist(id);
		await pasted(img.name, img.bytes, plain, true);
		await pasted(img.name, img.bytes, id, false);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(sealedPuts()).toHaveLength(1);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('goes encrypted when the note is encrypted before the last fetch of its plain upload', async () => {
		const doc = w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		// Another device encrypts the note while the plain upload runs.
		w.blobs.before = async (call) => {
			if (call.name.endsWith('.enc') || !w.docs.has(id)) return;
			w.docs.delete(id);
			await w.server.encrypts(id, w.key, doc);
		};

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(sealedPuts()).toHaveLength(1);
		expect((await w.fields(id))[0]?.plain).toBe(hashOf(img));
		expect(await readItem(img.name)).toBeUndefined();
	});
});

describe('an item of the build before with an encrypted note', () => {
	it('gets its plain upload, and the image encrypted for the note', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		await oldRow(img);
		await moveOld();

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(sealedPuts()).toHaveLength(1);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('is not deleted before the plain upload when it was done with an encrypted note', async () => {
		await encryptedWith();
		await pasted(img.name, img.bytes, id, false);
		await oldRow(img);
		await moveOld();
		w.blobs.before = (call) =>
			call.name.endsWith('.enc') ? undefined : new Response(null, { status: 503 });

		const again = await outbox.pass(EVERY);

		expect([...again.items]).toEqual([img.name]);
		expect(await readItem(img.name)).toMatchObject({
			done: true,
			old: true,
			server: false,
			notes: {}
		});
		expect(await unsentImages()).toBe(1);
	});
});
