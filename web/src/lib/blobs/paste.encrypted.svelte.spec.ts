import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { notice } from '$lib/app/notice.svelte';
import { keys } from '$lib/keys/state.svelte';
import { enlist, listed } from '$lib/notes/listed';
import { markMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';

import { itemBytes, VECTORS } from './blob-testing';
import { items, OLD_DB, readItem, readItems } from './images-db';
import { insertImages, type PasteSink } from './paste';
import { World } from './pass-testing';
import { drain } from './upload';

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

// A paste reads the size of the bitmap for the name, so these images decode.
type Vector = (typeof VECTORS)[number];
const img = VECTORS[0]!;
const other = VECTORS[1]!;

let w: World;
let id = '';

interface Sink extends PasteSink {
	lines: string[];
	/** Whether the id was in the list of encrypted notes at each insert. */
	listedAt: boolean[];
}

function sink(): Sink {
	const lines: string[] = [];
	const listedAt: boolean[] = [];
	return {
		lines,
		listedAt,
		connected: () => true,
		edges: () => ({ atStart: true, atEnd: true }),
		insert: (text) => {
			lines.push(text);
			listedAt.push(listed(id));
		}
	};
}

async function paste(to: Sink, image: Vector = img, note = id): Promise<void> {
	// The name has the display size, so the ratio of the vector is part of it.
	vi.stubGlobal('devicePixelRatio', image.dpr);
	const file = new File([image.bytes], 'x', { type: image.type });
	await insertImages(to, [file], '', { note: () => note });
}

const answers = async () => (await readItem(img.name))?.notes[id];
const plainPuts = () => w.blobs.puts.filter((c) => !c.name.endsWith('.enc'));

beforeAll(() => {
	notes.follow();
});

beforeEach(async () => {
	w = await World.start();
	await items();
	flags.chain = w.chain;
	id = w.id();
	notice.flash('');
	notice.text = null;
});

afterEach(async () => {
	await drain();
	await w.stop();
	vi.unstubAllGlobals();
});

describe('a paste of an image into a note that the device has as encrypted', () => {
	it('lists the id of the note before the line, and says no for "goes plain"', async () => {
		await w.server.encrypted(id, w.key, 'tide');
		await notes.refetch(id);
		expect(listed(id)).toBe(false);
		const to = sink();

		await paste(to);

		expect(to.lines).toEqual([`![](${img.name})`]);
		expect(to.listedAt).toEqual([true]);
		expect(await answers()).toMatchObject({ plain: false, deleted: null });
		expect((await answers())?.pasted).toBeTypeOf('number');
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});

	it('goes out encrypted in the pass after it, and not plain', async () => {
		await w.server.encrypted(id, w.key, 'tide');
		await notes.refetch(id);

		await paste(sink());
		await drain();

		expect(plainPuts()).toEqual([]);
		expect(w.blobs.puts).toHaveLength(1);
		expect(await w.fields(id)).toHaveLength(1);
		expect(await readItems()).toEqual([]);
	});

	it('inserts no line, and says so, when storage refuses the id', async () => {
		await w.server.encrypted(id, w.key, 'tide');
		await notes.refetch(id);
		const real = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key: string, value: string) {
			if (key.startsWith('ashtwin:encrypted'))
				throw new DOMException('quota', 'QuotaExceededError');
			real.call(this, key, value);
		};
		const to = sink();
		try {
			await paste(to);
		} finally {
			Storage.prototype.setItem = real;
		}

		expect(to.lines).toEqual([]);
		expect(notice.text).toBe("can't store image");
		expect(await readItems()).toEqual([]);
	});
});

describe('a paste of an image on a device with `on`', () => {
	beforeEach(() => {
		keys.on = true;
	});

	it('says no for a note that waits to be encrypted, and lists nothing', async () => {
		w.plain(id, 'tide', { private: true });
		await notes.refetch(id);
		const to = sink();

		await paste(to);

		expect(to.lines).toHaveLength(1);
		expect(await answers()).toMatchObject({ plain: false });
		expect(listed(id)).toBe(false);
	});

	it('says no for a note that the device does not know', async () => {
		await paste(sink());
		expect(await answers()).toMatchObject({ plain: false });
	});

	it('says yes for a note that this device minted, and for a shared note', async () => {
		markMinted(id);
		await paste(sink());
		expect(await answers()).toMatchObject({ plain: true });

		const shared = w.id();
		w.plain(shared, 'tide', { private: true, shared: true });
		await notes.refetch(shared);
		await paste(sink(), other, shared);
		expect((await readItem(other.name))?.notes[shared]).toMatchObject({ plain: true });
	});
});

describe('a paste of an image on a device with no `on`', () => {
	it('says yes for a private note, and for a note with no row', async () => {
		w.plain(id, 'tide', { private: true });
		await notes.refetch(id);
		await paste(sink());
		expect(await answers()).toMatchObject({ plain: true });

		const unknown = w.id();
		await paste(sink(), other, unknown);
		expect((await readItem(other.name))?.notes[unknown]).toMatchObject({ plain: true });
	});

	it('says no for a note whose id is in the list of encrypted notes', async () => {
		w.plain(id, 'tide');
		await notes.refetch(id);
		enlist(id);

		await paste(sink());

		expect(await answers()).toMatchObject({ plain: false });
	});

	it('writes nothing into the database of the build before', async () => {
		w.plain(id, 'tide');
		await notes.refetch(id);
		await paste(sink());
		const names = (await indexedDB.databases()).map((d) => d.name);
		expect(names).not.toContain(OLD_DB);
	});
});
