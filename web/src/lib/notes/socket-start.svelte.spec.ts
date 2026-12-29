// A socket's handshake sends all that the server reports missing, and a
// malicious server reports everything missing.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { Unanswered } from '$lib/api/client';

import {
	acquireDoc,
	applyUpdates,
	closeAll,
	delivered as docsDelivered,
	spliceBody,
	type NoteDoc
} from './docs.svelte';
import * as chunk from './docs-chunk';
import {
	endProof,
	FakeNotes,
	FakeSocket,
	plainRow,
	serve,
	setUp,
	type FakeChain,
	type Signer
} from './encrypted-testing';
import { unlist } from './listed';
import { bodyOf, sealUpdate } from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { notes } from './store.svelte';
import { newNoteId } from './minted';
import { forgetUnsynced, isUnsynced } from './unsynced';

const flags = vi.hoisted(() => ({
	chain: null as unknown,
	moved: null as ((cursor: number) => void) | null
}));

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

vi.mock('$lib/api/feed', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/api/feed')>()),
	follow: (moved: (cursor: number) => void) => {
		flags.moved = moved;
		return () => {};
	}
}));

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

const WAS = { ...PACE };
let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let device: Signer;
let restore = () => {};
let held: NoteDoc[] = [];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ydoc = (doc: NoteDoc) => doc.content.doc!;
const latin1 = new TextDecoder('latin1');
const stateText = (doc: NoteDoc) => latin1.decode(Y.encodeStateAsUpdate(ydoc(doc)));

async function delta(): Promise<void> {
	let entered = false;
	const stop = notes.onRows(() => (entered = true));
	flags.moved?.(server.cursor);
	await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
	stop();
}

/** An entry on the log transport, with the note's text synced. */
async function onLog(body = 'tide'): Promise<{ doc: NoteDoc; theirs: Y.Doc }> {
	const theirs = await server.encrypted(id, key, body);
	await notes.load();
	const doc = acquireDoc(id);
	held.push(doc);
	await doc.whenSynced;
	return { doc, theirs };
}

/** Another device decrypts the note to share it, and this device takes the
    row. The entry then starts a socket. */
async function shared(doc: NoteDoc): Promise<FakeSocket> {
	const through = server.log.row(id).last;
	server.decrypted(id, doc.content.toString(), { ended: await endProof(device, id, through) });
	await delta();
	const socket = FakeSocket.of(id);
	if (!socket) throw new Error('no socket started');
	return socket;
}

const delivered = () => vi.waitFor(() => expect(docsDelivered()).toBe(true));

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('ss-warm');
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 10_000, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key, device } = await setUp(server));
	flags.chain = chain;
});

afterEach(async () => {
	for (const doc of held) doc.release();
	held = [];
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

const NOT_OWN = { own: false, names: [] };

describe('a swap from the log transport to the socket', () => {
	it('keeps the Y.Doc, sends the typing that was not posted, and stays unsent until the echo', async () => {
		const { doc, theirs } = await onLog();
		server.log.before = (call) => {
			if (call.kind === 'post') throw new Unanswered('offline');
		};
		doc.content.insert(4, ' unposted');
		await pause(40);
		const was = ydoc(doc);
		const socket = await shared(doc);
		expect(ydoc(doc)).toBe(was);
		expect(notes.byId(id)?.encrypted).toBeUndefined();
		expect(isUnsynced(id)).toBe(true);
		serve(socket, theirs);
		await vi.waitFor(() => expect(bodyOf(theirs)).toBe('tide unposted'));
		expect(isUnsynced(id)).toBe(true);
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false), { timeout: 5000 });
	});

	it('sends a lying server no text that the person deleted before the swap', async () => {
		const { doc } = await onLog();
		// The note's undo history keeps deleted text.
		spliceBody(id, 'tide SECRETA', 'tide', true);
		spliceBody(id, 'tide', 'tide SECRETA', true);
		// So does a stack that `forget` cut,
		doc.history.step(true);
		spliceBody(id, 'tide SECRETB', 'tide', true);
		spliceBody(id, 'tide', 'tide SECRETB', true);
		doc.history.forget();
		// and one that `discard` cut.
		doc.history.step(true);
		spliceBody(id, 'tide SECRETC', 'tide', true);
		doc.history.discard();
		doc.history.step();
		// The undo manager of an editor session, which ended with no clear.
		const session = new Y.UndoManager(doc.content);
		doc.content.insert(4, ' SECRETD');
		doc.content.delete(4, 8);
		session.destroy();
		// An earlier value of an entry of meta.
		const titles = new Y.UndoManager(doc.meta);
		doc.meta.set('title', 'SECRETE');
		doc.meta.set('title', 'Tides');
		expect(doc.content.toString()).toBe('tide');
		for (const kept of ['SECRETA', 'SECRETB', 'SECRETC', 'SECRETD', 'SECRETE'])
			expect(stateText(doc)).toContain(kept);
		await delivered();

		const socket = await shared(doc);
		const lying = new Y.Doc();
		serve(socket, lying, true);
		await vi.waitFor(() => expect(bodyOf(lying)).toBe('tide'));
		expect(lying.getMap('meta').get('title')).toBe('Tides');
		expect(socket.text()).not.toContain('SECRET');
		expect(stateText(doc)).not.toContain('SECRET');
		expect(doc.history.canUndo).toBe(false);
		expect(doc.history.canRedo).toBe(false);
		titles.undo();
		expect(stateText(doc)).not.toContain('SECRET');
		titles.destroy();
	});

	it('brings back no deleted text by an undo, and undoes what is typed after the swap', async () => {
		const { doc } = await onLog();
		const session = new Y.UndoManager(doc.content);
		doc.content.insert(4, ' SECRETF');
		doc.content.delete(4, 8);
		expect(session.canUndo()).toBe(true);
		await delivered();
		const socket = await shared(doc);
		serve(socket, new Y.Doc(), true);
		session.undo();
		session.undo();
		expect(doc.content.toString()).not.toContain('SECRETF');
		expect(socket.text()).not.toContain('SECRETF');
		session.destroy();
		spliceBody(id, 'tide rises', 'tide', true);
		expect(doc.history.canUndo).toBe(true);
		expect(doc.history.walk('undo')?.text).toBe('tide');
		expect(doc.history.walk('redo')?.text).toBe('tide rises');
	});

	it('sends none of the updates that a doc with a hole could not apply', async () => {
		const { doc, theirs } = await onLog();
		theirs.getText('content').insert(4, ' lost');
		const before = Y.encodeStateVector(theirs);
		theirs.getText('content').insert(9, ' PENDINGTEXT');
		server.log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(theirs, before)));
		server.touch(id);
		await delta();
		await vi.waitFor(() => expect(ydoc(doc).store.pendingStructs).not.toBeNull());
		expect(stateText(doc)).toContain('PENDINGTEXT');
		const socket = await shared(doc);
		expect(ydoc(doc).store.pendingStructs).toBeNull();
		const lying = new Y.Doc();
		serve(socket, lying, true);
		await vi.waitFor(() => expect(bodyOf(lying)).toBe('tide'));
		expect(socket.text()).not.toContain('PENDINGTEXT');
	});

	it('writes a stored save as one update, with no text typed and deleted inside it', async () => {
		const { doc } = await onLog();
		const socket = await shared(doc);
		const lying = new Y.Doc();
		serve(socket, lying, true);
		await vi.waitFor(() => expect(bodyOf(lying)).toBe('tide'));
		const offline = new Y.Doc();
		Y.applyUpdate(offline, Y.encodeStateAsUpdate(ydoc(doc)));
		const save: Uint8Array[] = [];
		offline.on('update', (update: Uint8Array) => save.push(update));
		offline.getText('content').insert(4, ' TYPOTEXT');
		offline.getText('content').delete(4, 9);
		offline.getText('content').insert(4, ' rises');
		expect(save.length).toBe(3);
		const sent = socket.updates().length;
		expect(applyUpdates(id, save, NOT_OWN)).not.toBeNull();
		expect(doc.content.toString()).toBe('tide rises');
		expect(socket.updates().length).toBe(sent + 1);
		expect(socket.text()).not.toContain('TYPOTEXT');
		expect(bodyOf(lying)).toBe('tide rises');
	});
});

describe('the start of a socket for an entry that had no transport', () => {
	it('sends a lying server no text that the person deleted while the note was unreadable', async () => {
		const base = new Y.Doc();
		base.getText('content').insert(0, 'tide');
		const copy = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, copy);
		await idb.whenSynced;
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(base));
		await idb.destroy();
		await server.encrypts(id, key, base);
		// This device has no user key.
		chain.have.clear();
		chain.records.clear();
		chain.now = null;
		chain.setUp = false;
		await notes.load();
		expect(notes.unreadable(id)).toBe(true);
		const doc = acquireDoc(id);
		held.push(doc);
		await vi.waitFor(() => expect(doc.ready).toBe(true));
		expect(FakeSocket.of(id)).toBeUndefined();
		const session = new Y.UndoManager(doc.content);
		doc.content.insert(4, ' SECRETG');
		doc.content.delete(4, 8);
		expect(stateText(doc)).toContain('SECRETG');
		// The note is plaintext again, and the device can read its row.
		server.log.rows.delete(id);
		server.put(plainRow(id, { body: 'tide' }));
		await delta();
		expect(notes.unreadable(id)).toBe(false);
		const socket = FakeSocket.of(id)!;
		const lying = new Y.Doc();
		serve(socket, lying, true);
		await vi.waitFor(() => expect(bodyOf(lying)).toBe('tide'));
		expect(socket.text()).not.toContain('SECRETG');
		session.destroy();
	});
});
