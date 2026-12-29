// The image block of an encrypted note must not request its line's name from
// the server, since the name has the hash of the plain bytes.

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { image, lineOf, putKept, sealedImage, type Image } from '$lib/blobs/blob-testing';
import { makeField } from '$lib/blobs/fields';
import { items } from '$lib/blobs/images-db';
import { pasted } from '$lib/blobs/items';
import { hashPrefix } from '$lib/blobs/name';
import { World } from '$lib/blobs/pass-testing';
import { tellKeys } from '$lib/keys/state.svelte';

import { enlist } from './listed';
import { userKey } from './log-testing';
import type { UserKey } from './log-transport';
import ImageBlock from './ImageBlock.svelte';
import { raiseMark } from './mark';
import { parseBlocks, type Block } from './md';
import { notes } from './store.svelte';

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

let w: World;
let id = '';
let img: Image;
let n = 0;
let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

const hashOf = (image: Image) => image.name.slice(0, 32);

function render(): { img: () => HTMLImageElement | null; missing: () => boolean } {
	const block = parseBlocks(lineOf(img.name))[0] as Extract<Block, { kind: 'image' }>;
	target = document.createElement('div');
	document.body.append(target);
	app = mount(ImageBlock, { target, props: { block, note: id, attrs: {} } });
	flushSync();
	const at = target;
	return {
		img: () => at.querySelector('img'),
		missing: () => at.querySelector('[role="img"]') !== null
	};
}

async function stored(plain: Uint8Array<ArrayBuffer>, under: UserKey = w.key): Promise<string> {
	const value = await sealedImage(under, plain);
	const hash = await hashPrefix(value);
	w.blobs.objects.set(hash, value);
	return hash;
}

async function fieldFor(hash: string): Promise<Record<string, string>> {
	const field = await makeField(id, w.key, hash, hashOf(img));
	return { [field.name.slice('image:'.length)]: field.value };
}

const requestsOfTheName = () => w.blobs.asked.filter((c) => c.name === img.name);
const drawnOwn = (block: ReturnType<typeof render>) =>
	vi.waitFor(() => expect(block.img()?.getAttribute('src')).toMatch(/^blob:/));
const settled = () => new Promise((r) => setTimeout(r, 80));

beforeAll(() => {
	notes.follow();
});

beforeEach(async () => {
	w = await World.start();
	await items();
	flags.chain = w.chain;
	id = w.id();
	img = await image(`block-${n++}`);
});

afterEach(async () => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	await w.stop();
});

describe('the image block of a note that the server does not read', () => {
	it('with no row of its note asks the server for nothing', async () => {
		const block = render();
		expect(block.img()).toBeNull();
		await vi.waitFor(() => expect(block.missing()).toBe(true));
		expect(block.img()).toBeNull();
		expect(w.blobs.asked).toEqual([]);
	});

	it('with no row of its note draws what the outbox has for the note', async () => {
		enlist(id);
		await pasted(img.name, img.bytes, id, false);
		const block = render();
		expect(block.img()).toBeNull();
		await drawnOwn(block);
		expect(w.blobs.asked).toEqual([]);
	});

	it('with an encrypted row and no field asks the server for nothing', async () => {
		await w.server.encrypted(id, w.key, lineOf(img.name));
		await notes.refetch(id);
		const block = render();
		await vi.waitFor(() => expect(block.missing()).toBe(true));
		expect(block.img()).toBeNull();
		expect(w.blobs.asked).toEqual([]);
	});

	it('with a refused row asks the server for nothing', async () => {
		// The device has the note as encrypted, with a mark, and the server
		// returns a plaintext row with no proof.
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
		await idb.whenSynced;
		ydoc.getText('content').insert(0, 'text of this device');
		await raiseMark(idb, 5);
		await idb.destroy();
		enlist(id);
		w.plain(id, lineOf(img.name));
		await notes.load();
		expect(notes.byId(id)?.refused).toBe('proof');
		const block = render();
		await vi.waitFor(() => expect(block.missing()).toBe(true));
		expect(block.img()).toBeNull();
		expect(w.blobs.asked).toEqual([]);
	});

	it('draws through a field of the row, and only asks for the encrypted image', async () => {
		const hash = await stored(img.bytes);
		await w.server.encrypted(id, w.key, lineOf(img.name), { images: await fieldFor(hash) });
		await notes.refetch(id);
		const block = render();
		expect(block.img()).toBeNull();
		await drawnOwn(block);
		expect(w.blobs.asked.map((c) => c.name)).toEqual([`${hash}.enc`]);
	});

	it('draws from `kept` through a field with no request', async () => {
		const hash = 'd'.repeat(32);
		await putKept({ hash, plain: hashOf(img), bytes: img.bytes });
		await w.server.encrypted(id, w.key, lineOf(img.name), { images: await fieldFor(hash) });
		await notes.refetch(id);
		const block = render();
		await drawnOwn(block);
		expect(w.blobs.asked).toEqual([]);
	});

	it('draws when an item of the outbox gets the note', async () => {
		await w.server.encrypted(id, w.key, lineOf(img.name));
		await notes.refetch(id);
		const block = render();
		await settled();
		expect(block.img()).toBeNull();

		await pasted(img.name, img.bytes, id, false);

		await drawnOwn(block);
		expect(w.blobs.asked).toEqual([]);
	});

	it('draws when the row of the note arrives with a field', async () => {
		const hash = await stored(img.bytes);
		const block = render();
		await settled();
		expect(block.img()).toBeNull();

		await w.server.encrypted(id, w.key, lineOf(img.name), { images: await fieldFor(hash) });
		await notes.refetch(id);

		await drawnOwn(block);
		expect(requestsOfTheName()).toEqual([]);
	});

	it('draws when the device gets the key of the image, with no reload', async () => {
		const other = await userKey();
		const hash = await stored(img.bytes, other);
		await w.server.encrypted(id, w.key, lineOf(img.name), { images: await fieldFor(hash) });
		await notes.refetch(id);
		const block = render();
		await vi.waitFor(() => expect(block.missing()).toBe(true));

		w.chain.add(other);
		tellKeys('key');

		await drawnOwn(block);
		expect(requestsOfTheName()).toEqual([]);
	});
});

describe('the image block of a note that becomes one that the server reads', () => {
	it('asks for the name of the line once the row is plain', async () => {
		await w.server.encrypted(id, w.key, lineOf(img.name));
		await notes.refetch(id);
		const block = render();
		await settled();
		expect(block.img()).toBeNull();

		w.server.decrypted(id, lineOf(img.name));
		await notes.refetch(id);

		await vi.waitFor(() => expect(block.img()?.getAttribute('src')).toBe(`/api/blobs/${img.name}`));
	});
});
