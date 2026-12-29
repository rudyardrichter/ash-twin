import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { dropDoc } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { plainRow } from '$lib/notes/encrypted-testing';
import { enlist, listed } from '$lib/notes/listed';
import { forgetMinted, markMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';

import { cacheHas, image, lineOf, type Image } from './blob-testing';
import { readItem } from './images-db';
import { deletedHere, lined, pasted, unsentImages } from './items';
import { Outbox, type Again } from './pass';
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
const MINTED = 'ashtwin:minted';

let w: World;
let outbox: Outbox;
let id = '';
let img: Image;
let n = 0;

const plainPuts = () => w.blobs.puts.filter((c) => !c.name.endsWith('.enc')).map((c) => c.name);
const rowFetches = () => w.server.asks('GET', new RegExp(`^/api/notes/${id}$`)).length;
const answersOf = async () => (await readItem(img.name))?.notes[id];

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('pass-gone-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	outbox = new Outbox();
	id = w.id();
	img = await image(`gone-${n++}`);
	await notes.load();
});

afterEach(async () => {
	vi.restoreAllMocks();
	outbox.kill();
	await w.stop();
});

describe('a note that the server answers 404 for', () => {
	it('leaves its item with no upload when it only has a line of the image', async () => {
		await pasted(img.name, img.bytes, w.id(), false);
		await lined([img.name], id);

		const again = await outbox.pass({ all: false, notes: new Set([id]), items: new Set() });

		expect(again).toEqual(NOTHING);
		expect(w.blobs.asked).toEqual([]);
		expect(await answersOf()).toBeUndefined();
	});

	it('leaves with no upload when the image does not go plain for it', async () => {
		// Pasted while the refused row of the note said public.
		await pasted(img.name, img.bytes, id, false);

		await outbox.pass(EVERY);

		expect(w.blobs.asked).toEqual([]);
		expect(await readItem(img.name)).toMatchObject({ bytes: true, notes: {}, server: false });
		expect(await unsentImages()).toBe(0);
	});

	it('gets the plain bytes first when the image was pasted into it and goes plain for it', async () => {
		await pasted(img.name, img.bytes, id, true);
		expect(await unsentImages()).toBe(1);

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(plainPuts()).toEqual([img.name]);
		expect(w.blobs.hasPlain(img.name)).toBe(true);
		expect(await cacheHas(img.name)).toBe(true);
		expect(await readItem(img.name)).toBeUndefined();
		expect(await unsentImages()).toBe(0);
	});

	it('stays in the item, and counts as unsent, while that upload fails', async () => {
		await pasted(img.name, img.bytes, id, true);
		w.blobs.before = () => new Response(null, { status: 503 });

		const again = await outbox.pass(EVERY);

		expect([...again.notes]).toEqual([id]);
		expect(await answersOf()).toBeDefined();
		expect(await unsentImages()).toBe(1);
		w.blobs.before = null;
		await outbox.pass(EVERY);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it("doesn't get an upload when its id was in the list of encrypted notes before the fetch", async () => {
		await pasted(img.name, img.bytes, id, true);
		enlist(id);

		await outbox.pass(EVERY);

		expect(w.blobs.asked).toEqual([]);
		expect(await readItem(img.name)).toMatchObject({ bytes: true, notes: {} });
	});

	it("doesn't get an upload when an answer of the item changed after the fetch of its row", async () => {
		await pasted(img.name, img.bytes, id, true);
		let wrote = false;
		outbox.at = async (effect) => {
			if (effect !== 'row' || wrote) return;
			wrote = true;
			await deletedHere(id, true);
		};

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(w.blobs.asked).toEqual([]);
		expect((await answersOf())?.deleted).toEqual({ listed: true });
	});
});

describe('a note that the person deleted on this device', () => {
	it('is gone with no fetch of its row, and its pasted image is uploaded plain first', async () => {
		w.server.put(plainRow(id, { body: lineOf(img.name) }));
		await pasted(img.name, img.bytes, id, true);
		await deletedHere(id, false);

		await outbox.pass(EVERY);

		expect(rowFetches()).toBe(0);
		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('gets nothing plain when its id was in the list of encrypted notes, whatever row the server gives', async () => {
		// An image pasted into an encrypted note on a device that can't send.
		w.chain.now = null;
		await pasted(img.name, img.bytes, id, false);
		await deletedHere(id, true);
		// A malicious server then returns a public row for the note.
		w.server.put(plainRow(id, { body: lineOf(img.name) }));

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(rowFetches()).toBe(0);
		expect(w.blobs.asked).toEqual([]);
		expect(await answersOf()).toBeUndefined();
	});

	it('gets the delete into its items before its id leaves the list, and a pass starts', async () => {
		enlist(id);
		await pasted(img.name, img.bytes, id, false);

		dropDoc(id);

		await vi.waitFor(() => expect(listed(id)).toBe(false));
		await vi.waitFor(async () => expect(await answersOf()).toBeUndefined());
		expect(rowFetches()).toBe(0);
		expect(w.blobs.asked).toEqual([]);
	});

	it('keeps its database and its id in the list when storage refuses that write', async () => {
		enlist(id);
		await pasted(img.name, img.bytes, id, false);
		const real = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = () => {
			throw new DOMException('quota', 'QuotaExceededError');
		};
		try {
			dropDoc(id);
			await new Promise((r) => setTimeout(r, 80));
		} finally {
			IDBObjectStore.prototype.put = real;
		}
		expect(listed(id)).toBe(true);
		expect((await answersOf())?.deleted).toBeNull();
	});
});

describe('a note that this device minted, and that the server does not have yet', () => {
	it('waits for its create: nothing is uploaded, and no pass comes a minute later', async () => {
		markMinted(id);
		await pasted(img.name, img.bytes, id, true);

		const again = await outbox.pass(EVERY);

		expect(again).toEqual(NOTHING);
		expect(w.blobs.asked).toEqual([]);
		expect(await answersOf()).toMatchObject({ plain: true });
	});

	it('is only uploaded plain after its create, when its row is plain then', async () => {
		markMinted(id);
		await pasted(img.name, img.bytes, id, true);
		await outbox.pass(EVERY);
		// The socket of the note's doc created the note.
		w.plain(id, lineOf(img.name));
		forgetMinted([id]);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('gets the image plain once when a tombstone or an empty doc took its id out', async () => {
		markMinted(id);
		await pasted(img.name, img.bytes, id, true);
		await outbox.pass(EVERY);
		forgetMinted([id]);

		await outbox.pass(EVERY);

		expect(plainPuts()).toEqual([img.name]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('is not taken for gone when another tab minted its id', async () => {
		await pasted(img.name, img.bytes, id, true);
		// The write of another tab, of which no `storage` event has come yet.
		localStorage.setItem(`${MINTED}/${id}`, '');

		await outbox.pass(EVERY);

		expect(w.blobs.asked).toEqual([]);
		expect(await answersOf()).toBeDefined();
		forgetMinted([id]);
	});

	it('counts as minted when its id leaves the list during the fetch', async () => {
		markMinted(id);
		await pasted(img.name, img.bytes, id, true);
		const real = globalThis.fetch;
		globalThis.fetch = (input, init) => {
			if (String(input).endsWith(`/api/notes/${id}`)) forgetMinted([id]);
			return real(input, init);
		};
		try {
			await outbox.pass(EVERY);
		} finally {
			globalThis.fetch = real;
		}
		expect(w.blobs.asked).toEqual([]);
		expect(await answersOf()).toBeDefined();
	});
});
