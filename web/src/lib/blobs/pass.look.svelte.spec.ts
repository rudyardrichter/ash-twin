import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { acquireDoc, type NoteDoc } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { FakeSocket } from '$lib/notes/encrypted-testing';
import { enlist } from '$lib/notes/listed';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { storeSave, storeTags, storeTitle } from '$lib/notes/unsynced';

import { image, lineOf, type Image } from './blob-testing';
import { readItem } from './images-db';
import { deletedHere, pasted, unsentImages } from './items';
import { Outbox, PACE } from './pass';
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

const MINUTE = 60_000;

let w: World;
let outbox: Outbox;
let id = '';
let img: Image;
let n = 0;
let held: NoteDoc[] = [];

const plainPuts = () => w.blobs.puts.filter((c) => !c.name.endsWith('.enc')).map((c) => c.name);
const answersOf = async () => (await readItem(img.name))?.notes[id];

/** What an earlier page, or another tab, stored in the doc's database. */
async function stored(change: (text: Y.Text) => void): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	change(ydoc.getText('content'));
	// y-indexeddb writes each update in a transaction of its own.
	await new Promise((r) => setTimeout(r, 30));
	await idb.destroy();
	ydoc.destroy();
}

/** A paste that the device made while it had the note as encrypted. */
const pastedEarlier = (ago = 2 * MINUTE) =>
	pasted(img.name, img.bytes, id, false, Date.now() - ago);

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('pass-look-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	outbox = new Outbox();
	id = w.id();
	img = await image(`look-${n++}`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const doc of held) doc.release();
	held = [];
	outbox.kill();
	await w.stop();
});

describe('an image that does not go plain with no look', () => {
	it('is uploaded plain when the doc has its line, after the socket has synced', async () => {
		w.plain(id, `words\n${lineOf(img.name)}\nmore`);
		await notes.load();
		await pastedEarlier();
		const synced: boolean[] = [];
		w.blobs.before = () => void synced.push(FakeSocket.of(id)?.readyState === 1);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(synced).toEqual([true]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('is not uploaded without the line, and its note leaves the item', async () => {
		w.plain(id, 'the line was deleted');
		await notes.load();
		await pastedEarlier();

		const again = await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect(again.notes.size).toBe(0);
		expect(await readItem(img.name)).toMatchObject({ bytes: true, notes: {}, server: false });
		expect(await unsentImages()).toBe(0);
	});

	it('waits a minute after the paste for a line that can be on its way', async () => {
		w.plain(id, 'no line yet');
		await notes.load();
		await pastedEarlier(MINUTE - 5_000);

		const again = await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect([...again.notes]).toEqual([id]);
		expect(await answersOf()).toBeDefined();
	});

	it('does not wait for a paste whose time is later than the clock of the device', async () => {
		w.plain(id, 'no line');
		await notes.load();
		await pastedEarlier(-10 * MINUTE);

		const again = await outbox.pass(EVERY);

		expect(again.notes.size).toBe(0);
		expect(await answersOf()).toBeUndefined();
	});

	it('counts the line of a paste that only IndexedDB has', async () => {
		w.plain(id, 'server text');
		await notes.load();
		// The socket of the page that pasted never sent the line.
		const server = w.docs.get(id)!;
		await stored((text) => {
			Y.applyUpdate(text.doc!, Y.encodeStateAsUpdate(server));
			text.insert(text.length, `\n${lineOf(img.name)}`);
		});
		await pastedEarlier();

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(server.getText('content').toString()).toContain(lineOf(img.name));
	});

	it('counts a line that the socket of the server added', async () => {
		w.plain(id, 'server text');
		await notes.load();
		await pastedEarlier();
		w.docs
			.get(id)!
			.getText('content')
			.insert(0, `${lineOf(img.name)}\n`);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
	});

	it('loads a delete of the line that another tab made before it looks', async () => {
		w.plain(id, `${lineOf(img.name)}\nkept`);
		await notes.load();
		await pastedEarlier();
		const doc = acquireDoc(id);
		held.push(doc);
		await doc.whenSynced;
		expect(doc.content.toString()).toContain(img.name);
		// Another tab deletes the line, and only the doc's database has the delete.
		const socket = FakeSocket.of(id)!;
		socket.server = null;
		await stored((text) => text.delete(0, lineOf(img.name).length + 1));
		expect(doc.content.toString()).toContain(img.name);

		await outbox.pass(EVERY);

		expect(doc.content.toString()).toBe('kept');
		expect(plainPuts()).toEqual([]);
		expect(await answersOf()).toBeUndefined();
	});

	it('finds a line that the person moved', async () => {
		w.plain(id, `${lineOf(img.name)}\none\ntwo`);
		await notes.load();
		await pastedEarlier();
		const text = w.docs.get(id)!.getText('content');
		const line = lineOf(img.name);
		text.delete(0, line.length + 1);
		text.insert(text.length, `\n${line}`);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
	});

	it('begins on the note again after a paste while the pass waits for the socket', async () => {
		w.plain(id, 'no line');
		await notes.load();
		await pastedEarlier();
		const server = w.docs.get(id)!;
		w.docs.delete(id);
		const running = outbox.pass(EVERY);
		await vi.waitFor(() => expect(FakeSocket.of(id)).toBeDefined());
		// The device now has the note as one that takes plain images.
		await pasted(img.name, img.bytes, id, true);
		w.docs.set(id, server);

		await running;

		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('takes the entry also for a note that a pane has open', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		const doc = acquireDoc(id);
		held.push(doc);
		await doc.whenSynced;
		await pastedEarlier();

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(FakeSocket.all.filter((s) => s.url.includes(`/sync/${id}?`))).toHaveLength(1);
		expect(doc.ready).toBe(true);
	});

	it('gives the entry back when it has left the note', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pastedEarlier();
		await outbox.pass(EVERY);
		await vi.waitFor(() => expect(FakeSocket.of(id)?.closed).toBe(true));
	});

	it('leaves a note whose socket fails, and does not wait for it', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pastedEarlier();
		w.docs.delete(id);
		// A wait as long as this would end the test.
		PACE.quiet = MINUTE;
		// Each try of the socket fails, as with no network.
		const failing = setInterval(() => FakeSocket.of(id)?.close(1006), 10);

		const again = await outbox.pass(EVERY).finally(() => clearInterval(failing));

		expect([...again.notes]).toEqual([id]);
		expect(plainPuts()).toEqual([]);
		expect(await answersOf()).toBeDefined();
	});
});

describe('a write that is stored for the note', () => {
	const save = () => ({
		note: id,
		seq: 0,
		base: 'old',
		updates: [],
		sent: null,
		body: `old\n${lineOf(img.name)}`
	});

	it('keeps the device from the look: a save, a tag write and a retitle', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pastedEarlier();
		const writes = [
			[() => storeSave('k1', save()), () => storeSave('k1', null)],
			[() => storeTags(id, { tags: ['a'], before: [] }), () => storeTags(id, null)],
			[() => storeTitle(id, { title: 'Tides' }), () => storeTitle(id, null)]
		] as const;
		for (const [store, clear] of writes) {
			store();
			expect(saves.writers().has(id)).toBe(true);
			const again = await outbox.pass(EVERY);
			expect(plainPuts()).toEqual([]);
			expect(again.notes.size).toBe(0);
			expect(await answersOf()).toBeDefined();
			clear();
			expect(saves.writers().has(id)).toBe(false);
		}
		// It opened no doc for a note that waits.
		expect(FakeSocket.of(id)).toBeUndefined();
		await outbox.pass(EVERY);
		expect(plainPuts()).toEqual([img.name]);
	});

	it('keeps it from the look when storage refused the save and this tab has it', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pastedEarlier();
		// With no response on its socket, the doc doesn't take the save yet.
		w.docs.delete(id);
		const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new DOMException('quota', 'QuotaExceededError');
		});
		saves.set(id, lineOf(img.name), `${lineOf(img.name)}\nmore`);
		refuse.mockRestore();
		expect(saves.writes(id)).toBe(true);
		expect(saves.writers().has(id)).toBe(true);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect(await answersOf()).toBeDefined();
	});

	it('is tested again after the socket has synced, in the task of the look', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pastedEarlier();
		outbox.at = (effect) => {
			// A save that was stored while the pass loaded what other tabs stored.
			if (effect === 'tabs') storeSave('k2', save());
		};

		await outbox.pass(EVERY);

		expect(FakeSocket.of(id)).toBeDefined();
		expect(plainPuts()).toEqual([]);
		expect(await answersOf()).toBeDefined();
		storeSave('k2', null);
	});
});

describe('just before a plain upload', () => {
	it('uploads nothing when the device then has the note as encrypted', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		outbox.at = (effect) => {
			if (effect === 'row') enlist(id);
		};

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect(await answersOf()).toBeDefined();
	});

	it('uploads nothing when the device has the note as encrypted after the read of the bytes', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		outbox.at = (effect) => {
			if (effect === 'own') enlist(id);
		};

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect(await answersOf()).toBeDefined();
	});

	it('uploads nothing when an answer of the item is not what the pass had', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pasted(img.name, img.bytes, id, true);
		let wrote = false;
		outbox.at = async (effect) => {
			if (effect !== 'row' || wrote) return;
			wrote = true;
			await deletedHere(id, false);
		};

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([]);
		expect((await answersOf())?.deleted).toEqual({ listed: false });
	});

	it('looks again in each pass until the upload has its 2xx', async () => {
		w.plain(id, lineOf(img.name));
		await notes.load();
		await pastedEarlier();
		w.blobs.before = () => new Response(null, { status: 503 });

		const again = await outbox.pass(EVERY);
		expect([...again.notes]).toEqual([id]);
		expect(w.blobs.puts).toHaveLength(1);
		expect(await answersOf()).toBeDefined();

		// The person deletes the line while the upload fails.
		const text = w.docs.get(id)!.getText('content');
		text.delete(0, text.length);
		w.blobs.before = null;
		await outbox.pass(EVERY);

		expect(w.blobs.puts).toHaveLength(1);
		expect(await answersOf()).toBeUndefined();
	});
});
