import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hex } from '$lib/keys/encode';
import * as chunk from '$lib/notes/docs-chunk';
import { enlist } from '$lib/notes/listed';
import { userKey } from '$lib/notes/log-testing';
import { notes } from '$lib/notes/store.svelte';

import { image, lineOf, type Image } from './blob-testing';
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

const sealedPuts = () => w.blobs.puts.filter((c) => c.name.endsWith('.enc'));

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('new-key-during-pass-blobs-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	outbox = new Outbox();
	id = w.id();
	img = await image(`new-key-during-pass-${n++}`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	outbox.kill();
	await w.stop();
});

describe('an image of an encrypted note, and a new user key during the pass', () => {
	it('is not uploaded under the key that the device encrypted with when the pass began on the note', async () => {
		await w.server.encrypted(id, w.key, lineOf(img.name));
		await notes.load();
		enlist(id);
		await pasted(img.name, img.bytes, id, false);
		const newer = await userKey();
		// The device verifies a removal after the pass read its key and before it
		// seals.
		outbox.at = (effect) => {
			if (effect === 'tabs') w.chain.add(newer);
		};

		await outbox.pass(EVERY);

		expect(w.chain.currentKey()?.id).toBe(newer.id);
		expect(sealedPuts().map((put) => hex(put.bytes!.subarray(1, 9)))).not.toContain(w.key.id);
	});
});
