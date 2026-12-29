import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { hex } from '$lib/keys/encode';
import * as chunk from '$lib/notes/docs-chunk';
import { enlist } from '$lib/notes/listed';
import { userKey } from '$lib/notes/log-testing';
import { notes } from '$lib/notes/store.svelte';

import { image, lineOf } from './blob-testing';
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

let w: World | null = null;
let outbox: Outbox | null = null;
let n = 0;

/** The key id of each encrypted image that the pass sent. */
const uploads = (): string[] =>
	w!.blobs.puts.filter((c) => c.name.endsWith('.enc')).map((c) => hex(c.bytes!.subarray(1, 9)));

async function end(): Promise<void> {
	outbox?.kill();
	await w?.stop();
	outbox = null;
	w = null;
}

async function pass(after: (step: number) => void = () => {}): Promise<string[]> {
	await end();
	w = await World.start();
	flags.chain = w.chain;
	outbox = new Outbox();
	const id = w.id();
	const img = await image(`pass-key-${n++}`);
	await w.server.encrypted(id, w.key, lineOf(img.name));
	await notes.load();
	enlist(id);
	await pasted(img.name, img.bytes, id, false);
	const steps: string[] = [];
	outbox.at = (effect) => {
		after(steps.length);
		steps.push(effect);
	};
	await outbox.pass(EVERY);
	return steps;
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('pass-key-warm');
});

afterEach(async () => {
	await end();
	vi.restoreAllMocks();
});

describe('an image of an encrypted note, and a new user key after a step of the pass', () => {
	it('is not uploaded under the older key, whichever step the change follows', async () => {
		const steps = await pass();
		expect(steps).toContain('put');
		expect(uploads()).toEqual([w!.key.id]);
		for (let at = 0; at < steps.length; at++) {
			let older = '';
			let from = 0;
			const newer = await userKey();
			const ran = await pass((step) => {
				if (step !== at) return;
				older = w!.chain.currentKey()!.id;
				from = uploads().length;
				w!.chain.add(newer);
				w!.blobs.newest = newer.id;
				w!.server.log.newest = newer.id;
			});
			expect(uploads().slice(from), `a change after "${ran[at]}"`).not.toContain(older);
		}
	});
});
