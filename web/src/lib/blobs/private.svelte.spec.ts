// With ENCRYPTS_EXISTING off, no device encrypts a note that exists.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '$lib/keys/state.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { notes } from '$lib/notes/store.svelte';

import { image, lineOf, type Image } from './blob-testing';
import { duePlain, formOf, has, storeForm } from './has';
import { readItem } from './images-db';
import { pasted } from './items';
import { Outbox } from './pass';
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

let w: World;
let outbox: Outbox;
let id = '';
let img: Image;
let n = 0;

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('private-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	keys.on = w.chain.on = true;
	notes.self = 'u-ada';
	outbox = new Outbox();
	id = w.id();
	img = await image(`private-${n++}`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	outbox.kill();
	notes.self = null;
	await w.stop();
});

describe('a private note that is not encrypted, on a device that has `on`', () => {
	it('is a plain note for its images', async () => {
		w.plain(id, 'text', { private: true });
		await notes.load();
		const row = notes.byId(id)!;
		expect(has(id)).toBe('plain');
		expect(storeForm(id)).toBe('plain');
		expect(formOf(row)).toBe('plain');
		expect(duePlain(row, false)).toBe(false);
		expect(has(w.id())).toBe('plain');
	});

	it('gets the image that the person pasted into it uploaded plain, and the item leaves', async () => {
		w.plain(id, lineOf(img.name), { private: true });
		await notes.load();
		await pasted(img.name, img.bytes, id, has(id) === 'plain');

		await outbox.pass(EVERY);

		expect(w.blobs.puts.map((c) => c.name)).toEqual([img.name]);
		expect(w.blobs.hasPlain(img.name)).toBe(true);
		expect(await readItem(img.name)).toBeUndefined();
		expect(w.chain.reads).toBe(0);
	});
});
