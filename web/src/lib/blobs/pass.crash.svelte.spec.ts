import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeAll } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { FakeSocket } from '$lib/notes/encrypted-testing';
import { enlist } from '$lib/notes/listed';
import { notes } from '$lib/notes/store.svelte';

import { image, lineOf, putKept, type Image } from './blob-testing';
import { readItem } from './images-db';
import { deletedHere, lined, pasted } from './items';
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
let n = 0;

const hashOf = (image: Image) => image.name.slice(0, 32);
const plainPuts = (image: Image) => w.blobs.puts.filter((c) => c.name === image.name).length;
const sealedPuts = () => w.blobs.puts.filter((c) => c.name.endsWith('.enc'));

interface Case {
	id: string;
	img: Image;
}

async function effectsOf(start: () => Promise<Case>): Promise<string[]> {
	await start();
	const page = new Outbox();
	const effects: string[] = [];
	page.at = (effect) => void effects.push(effect);
	await page.pass(EVERY);
	page.kill();
	return effects;
}

async function crashAt(k: number, c: Case): Promise<void> {
	const dying = new Outbox();
	let count = 0;
	let dead = false;
	dying.at = (): Promise<void> | void => {
		if (++count < k) return;
		dead = true;
		return new Promise(() => {});
	};
	void dying.pass(EVERY);
	await vi.waitFor(() => expect(dead).toBe(true), { timeout: 5_000 });
	dying.kill();
	await closeAll();
	FakeSocket.all = [];

	const next = new Outbox();
	for (let passes = 0; passes < 30; passes++) {
		await next.pass(EVERY);
		if (!(await readItem(c.img.name))?.notes[c.id]) break;
		await new Promise((r) => setTimeout(r, 40));
	}
	next.kill();
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('pass-crash-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
});

afterEach(async () => {
	await w.stop();
});

describe('a page that dies during a pass', () => {
	it('for a pasted image of a plain note: the next page gives the server the plain bytes', async () => {
		const start = async (): Promise<Case> => {
			const c = { id: w.id(), img: await image(`crash-plain-${n++}`) };
			w.plain(c.id, lineOf(c.img.name));
			await notes.refetch(c.id);
			await pasted(c.img.name, c.img.bytes, c.id, true);
			return c;
		};
		const effects = await effectsOf(start);
		expect(effects).toContain('put');
		expect(effects).toContain('server');
		for (let k = 1; k <= effects.length; k++) {
			const c = await start();
			await crashAt(k, c);
			const where = `died after effect ${k}, "${effects[k - 1]}"`;
			expect(w.blobs.hasPlain(c.img.name), where).toBe(true);
			expect(await readItem(c.img.name), where).toBeUndefined();
			// A page that died between the 2xx and the write of the item uploads again.
			expect(plainPuts(c.img), where).toBeLessThanOrEqual(2);
			expect(sealedPuts(), where).toEqual([]);
		}
	});

	it('for a pasted image of an encrypted note: nothing plain goes out, and the note gets a field', async () => {
		const start = async (): Promise<Case> => {
			const c = { id: w.id(), img: await image(`crash-encrypted-${n++}`) };
			await w.server.encrypted(c.id, w.key, lineOf(c.img.name));
			await notes.refetch(c.id);
			enlist(c.id);
			// The device had the note as plain at the paste, with an older row.
			await pasted(c.img.name, c.img.bytes, c.id, true);
			return c;
		};
		const effects = await effectsOf(start);
		expect(effects).toContain('seal');
		expect(effects).toContain('field');
		for (let k = 1; k <= effects.length; k++) {
			const c = await start();
			await crashAt(k, c);
			const where = `died after effect ${k}, "${effects[k - 1]}"`;
			expect(plainPuts(c.img), where).toBe(0);
			expect(await readItem(c.img.name), where).toBeUndefined();
			const fields = await w.fields(c.id);
			expect(fields.length, where).toBeGreaterThanOrEqual(1);
			for (const field of fields) {
				expect(field.plain, where).toBe(hashOf(c.img));
				expect(w.blobs.objects.has(field.encrypted), where).toBe(true);
			}
		}
	});

	it('for a line in an encrypted note, with the image in `kept`: the same', async () => {
		const start = async (): Promise<Case> => {
			const c = { id: w.id(), img: await image(`crash-line-${n++}`) };
			await w.server.encrypted(c.id, w.key, lineOf(c.img.name));
			await notes.refetch(c.id);
			enlist(c.id);
			await putKept({
				hash: hashOf(c.img).replace(/./g, 'c'),
				plain: hashOf(c.img),
				bytes: c.img.bytes
			});
			await lined([c.img.name], c.id);
			return c;
		};
		const effects = await effectsOf(start);
		for (let k = 1; k <= effects.length; k++) {
			const c = await start();
			await crashAt(k, c);
			const where = `died after effect ${k}, "${effects[k - 1]}"`;
			expect(plainPuts(c.img), where).toBe(0);
			expect(await readItem(c.img.name), where).toBeUndefined();
			expect((await w.fields(c.id)).length, where).toBeGreaterThanOrEqual(1);
		}
	});

	it('for a note that is gone, with an image that goes plain for it: the upload is made', async () => {
		const start = async (): Promise<Case> => {
			const c = { id: w.id(), img: await image(`crash-gone-${n++}`) };
			await pasted(c.img.name, c.img.bytes, c.id, true);
			return c;
		};
		const effects = await effectsOf(start);
		for (let k = 1; k <= effects.length; k++) {
			const c = await start();
			await crashAt(k, c);
			const where = `died after effect ${k}, "${effects[k - 1]}"`;
			expect(w.blobs.hasPlain(c.img.name), where).toBe(true);
			expect(await readItem(c.img.name), where).toBeUndefined();
		}
	});

	it('for a note that the person deleted while it was encrypted: nothing plain goes out', async () => {
		const start = async (): Promise<Case> => {
			const c = { id: w.id(), img: await image(`crash-deleted-${n++}`) };
			await pasted(c.img.name, c.img.bytes, c.id, true);
			await deletedHere(c.id, true);
			return c;
		};
		const effects = await effectsOf(start);
		for (let k = 1; k <= effects.length; k++) {
			const c = await start();
			await crashAt(k, c);
			const where = `died after effect ${k}, "${effects[k - 1]}"`;
			expect(w.blobs.asked, where).toEqual([]);
			expect((await readItem(c.img.name))?.notes[c.id], where).toBeUndefined();
		}
	});
});

describe('a page that dies at a paste', () => {
	it('with the item written and no line: an image that goes plain is uploaded', async () => {
		const id = w.id();
		const img = await image(`crash-paste-${n++}`);
		w.plain(id, 'the line never came');
		await notes.refetch(id);
		await pasted(img.name, img.bytes, id, true);

		await new Outbox().pass(EVERY);

		expect(w.blobs.hasPlain(img.name)).toBe(true);
	});

	it('with the item written and no line, in a note that became plain: nothing is uploaded, and the bytes stay', async () => {
		const id = w.id();
		const img = await image(`crash-paste-${n++}`);
		w.plain(id, 'the line never came');
		await notes.refetch(id);
		await pasted(img.name, img.bytes, id, false, Date.now() - 61_000);

		await new Outbox().pass(EVERY);

		expect(w.blobs.asked).toEqual([]);
		expect(await readItem(img.name)).toMatchObject({ bytes: true, notes: {} });
	});
});
