import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { keys } from '$lib/keys/state.svelte';
import {
	acquireDoc,
	applyUpdates,
	outboxDoc,
	spliceBody,
	type NoteDoc
} from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { EDIT } from '$lib/notes/history';
import { notes } from '$lib/notes/store.svelte';

import { image, lineOf, type Image } from './blob-testing';
import { items, onItems, readItem, type Answers } from './images-db';
import { pasted } from './items';
import { World } from './pass-testing';
import { drain, PACE } from './upload';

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
const LINE = { pasted: null, plain: false, deleted: null };

let w: World;
let id = '';
let img: Image;
let n = 0;
let doc: NoteDoc;
let server: Y.Doc;
let wrote: { name: string; note: string; answers: Answers }[] = [];
let unhear = () => {};

const ydoc = () => doc.content.doc!;
const type = (text: string, at = doc.content.length) =>
	ydoc().transact(() => doc.content.insert(at, text), EDIT);
const writesFor = (name = img.name, note = id) =>
	wrote.filter((x) => x.name === name && x.note === note);
const quiet = () => new Promise((r) => setTimeout(r, 120));

async function openEncrypted(body: string): Promise<void> {
	server = await w.server.encrypted(id, w.key, body);
	await notes.refetch(id);
	doc = acquireDoc(id);
	await doc.whenReady;
	expect(doc.content.toString()).toBe(body);
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('lines-entry-warm');
});

beforeEach(async () => {
	w = await World.start();
	await items();
	flags.chain = w.chain;
	// No pass during a test; a pass takes a note out of an item with no bytes.
	Object.assign(PACE, { typed: 600_000 });
	id = w.id();
	img = await image(`lines-entry-${n++}`);
	wrote = [];
	const before = new Map<string, string>();
	unhear = onItems((name, item) => {
		for (const [note, answers] of Object.entries(item?.notes ?? {})) {
			const key = `${name}|${note}`;
			const now = JSON.stringify(answers);
			if (before.get(key) !== now) wrote.push({ name, note, answers });
			before.set(key, now);
		}
	});
});

afterEach(async () => {
	unhear();
	doc?.release();
	await drain();
	await w.stop();
	Object.assign(PACE, WAS);
});

describe('an image line that the typing of the person puts into an encrypted note', () => {
	it('gives the item of the image the note, as a note of a line', async () => {
		await openEncrypted('tide');

		type(`\n${lineOf(img.name)}`);

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
		expect(writesFor()[0]?.answers).toEqual(LINE);
		expect(await readItem(img.name)).toMatchObject({ bytes: false, server: false, old: false });
	});

	it('gives it once the last character makes the line, typed one character at a time', async () => {
		await openEncrypted('tide\n');
		const line = lineOf(img.name);

		for (const ch of line.slice(0, -1)) type(ch);
		await quiet();
		expect(writesFor()).toEqual([]);

		type(line.slice(-1));

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
	});

	it('gives each item of a pasted text with two lines its note', async () => {
		const other = await image('second line of the pasted text');
		await openEncrypted('tide');

		type(`\n${lineOf(img.name)}\nbetween\n${lineOf(other.name)}\n`);

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
		await vi.waitFor(() => expect(writesFor(other.name)).toHaveLength(1));
	});

	it('gives it for a line that the person completes in its middle', async () => {
		const line = lineOf(img.name);
		await openEncrypted(`tide\n${line.slice(0, 10)}${line.slice(11)}\n`);
		await quiet();
		expect(writesFor()).toEqual([]);

		type(line[10]!, 'tide\n'.length + 10);

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
	});

	it('gives it for an undo that puts the line back', async () => {
		// The line came with the note, so no item has the note for it.
		await openEncrypted(`tide\n${lineOf(img.name)}`);
		const at = 'tide'.length;
		ydoc().transact(() => doc.content.delete(at, doc.content.length - at), EDIT);
		expect(doc.content.toString()).toBe('tide');
		await quiet();
		expect(wrote).toEqual([]);

		doc.history.um.undo();

		expect(doc.content.toString()).toContain(lineOf(img.name));
		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
		expect(writesFor()[0]?.answers).toEqual(LINE);
	});

	it('gives it for a write of the whole text that no editor made', async () => {
		await openEncrypted('tide');

		spliceBody(id, `tide\n${lineOf(img.name)}`);

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
	});

	it('gives it for a stored save by the names of the save, once for two applies', async () => {
		await openEncrypted('tide');
		const copy = new Y.Doc();
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc()));
		copy.getText('content').insert(4, `\n${lineOf(img.name)}`);
		const update = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(ydoc()));
		const save = { own: false, names: [img.name] };

		expect(applyUpdates(id, [update], save)).not.toBeNull();
		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
		const count = (await readItem(img.name))!.count;

		applyUpdates(id, [update], save);
		await quiet();

		expect((await readItem(img.name))!.count).toBe(count);
	});

	it('gives the note to an item that another note has, and keeps that note', async () => {
		const from = w.id();
		await pasted(img.name, img.bytes, from, false);
		await openEncrypted('tide');

		type(`\n${lineOf(img.name)}`);

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
		const item = await readItem(img.name);
		expect(Object.keys(item?.notes ?? {}).sort()).toEqual([from, id].sort());
		expect(item?.bytes).toBe(true);
	});
});

describe('a line that the typing of the person did not put into the note', () => {
	it('gives nothing when another device typed it', async () => {
		await openEncrypted('tide');

		await w.server.types(id, w.key, server, `\n${lineOf(img.name)}`);
		await notes.refetch(id);

		await vi.waitFor(() => expect(doc.content.toString()).toContain(lineOf(img.name)), {
			timeout: 5_000
		});
		await quiet();
		expect(wrote).toEqual([]);
	});

	it('gives nothing when another tab wrote it into the database of the doc', async () => {
		await openEncrypted('tide');
		const mine = outboxDoc(id);
		await mine.loaded;
		const tab = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, tab);
		await idb.whenSynced;
		tab.getText('content').insert(tab.getText('content').length, `\n${lineOf(img.name)}`);
		await new Promise((r) => setTimeout(r, 50));
		await idb.destroy();

		await mine.loadTabs();
		mine.release();

		expect(doc.content.toString()).toContain(lineOf(img.name));
		await quiet();
		expect(wrote).toEqual([]);
	});

	it('gives nothing for a line break, and for text in a line that is no image line', async () => {
		await openEncrypted(`tide\n${lineOf(img.name)}\nebb`);

		type('\n', 4);
		type('x', doc.content.length);
		type(' ', 2);

		await quiet();
		expect(wrote).toEqual([]);
	});

	it('gives nothing for the deletion of a line', async () => {
		await openEncrypted(`tide\n${lineOf(img.name)}\nebb`);

		ydoc().transact(() => doc.content.delete(4, lineOf(img.name).length + 1), EDIT);

		await quiet();
		expect(wrote).toEqual([]);
	});
});

describe('an image line that the person types into a note that takes plain images', () => {
	it('gives the image nothing', async () => {
		w.plain(id, 'tide');
		await notes.refetch(id);
		doc = acquireDoc(id);
		await doc.whenReady;

		type(`\n${lineOf(img.name)}`);

		await quiet();
		expect(wrote).toEqual([]);
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('gives the image the note on a device with `on`, when the note waits to be encrypted', async () => {
		keys.on = true;
		w.plain(id, 'tide', { private: true });
		await notes.refetch(id);
		doc = acquireDoc(id);
		await doc.whenReady;

		type(`\n${lineOf(img.name)}`);

		await vi.waitFor(() => expect(writesFor()).toHaveLength(1));
		expect(writesFor()[0]?.answers).toEqual(LINE);
	});
});
