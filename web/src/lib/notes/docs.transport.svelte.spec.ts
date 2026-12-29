import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';
import { tellKeys } from '$lib/keys/state.svelte';

import {
	acquireDoc,
	closeAll,
	delivered,
	docHas,
	dropDoc,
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
import { enlist, listed, unlist } from './listed';
import { bodyOf, logDoc, logHead, sealUpdate } from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { raiseMark } from './mark';
import { forgetMinted, isMinted, markMinted, newNoteId } from './minted';
import { notes, UNCONFIRMED } from './store.svelte';
import { keysOf, removedElsewhere } from './tabs-testing';
import { forgetUnsynced, isUnsynced, markUnsynced, unsentDocs } from './unsynced';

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
const big = (client: number) => client >= 2 ** 32 && client < 2 ** 53;
const logBody = async () => bodyOf(await logDoc(server.log, chain, id));
const logAsks = () => server.asked.filter((a) => a.path.includes(`${id}/encrypted`));

function hold(note = id): NoteDoc {
	const doc = acquireDoc(note);
	held.push(doc);
	return doc;
}

const ready = (doc: NoteDoc) => vi.waitFor(() => expect(doc.ready).toBe(true));

/** What an earlier page left in IndexedDB: the state of `from`, and a mark. */
async function seed(from: Y.Doc | string, mark: number | null = null): Promise<Y.Doc> {
	const base = typeof from === 'string' ? new Y.Doc() : from;
	if (typeof from === 'string') base.getText('content').insert(0, from);
	const copy = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, copy);
	await idb.whenSynced;
	Y.applyUpdate(copy, Y.encodeStateAsUpdate(base));
	if (mark !== null) await raiseMark(idb, mark);
	await idb.destroy();
	copy.destroy();
	return base;
}

async function delta(): Promise<void> {
	let entered = false;
	const stop = notes.onRows(() => (entered = true));
	flags.moved?.(server.cursor);
	await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
	stop();
}

beforeAll(async () => {
	notes.follow();
	// The store reaches the doc layer through the chunk's loader.
	await chunk.docHas('dt-warm');
});

beforeEach(async () => {
	// A doc of an earlier test can mark its id again after that test, and a
	// listing would then keep its text as a draft.
	for (const old of unsentDocs()) forgetUnsynced(old);
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key, device } = await setUp(server));
	flags.chain = chain;
	notice.clear();
});

afterEach(async () => {
	for (const doc of held) doc.release();
	held = [];
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetUnsynced(id);
	forgetMinted([id]);
	Object.assign(PACE, WAS);
});

describe('an entry for an encrypted row', () => {
	it('starts on the log transport, under a client id that the entry made', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		expect(notes.byId(id)).toMatchObject({ encrypted: true, body: 'tide', title: id });
		const doc = hold();
		// Before the doc's first change.
		const client = ydoc(doc).clientID;
		expect(big(client)).toBe(true);
		expect(listed(id)).toBe(true);
		await doc.whenSynced;
		expect(doc.content.toString()).toBe('tide');
		doc.content.insert(4, ' rises');
		await vi.waitFor(async () => expect(await logBody()).toBe('tide rises'));
		expect(ydoc(doc).clientID).toBe(client);
		expect(ydoc(doc).store.clients.has(client)).toBe(true);
		expect(FakeSocket.of(id)).toBeUndefined();
		await vi.waitFor(async () => expect((await docHas(id)).mark).toBe(server.log.row(id).last));
	});

	it('gets another client id when the device gets a new user key', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		const before = ydoc(doc).clientID;
		tellKeys('key');
		expect(ydoc(doc).clientID).not.toBe(before);
		expect(big(ydoc(doc).clientID)).toBe(true);
		expect(doc.awareness.clientID).toBe(ydoc(doc).clientID);
	});

	it('gives the store the image entries of meta, and a snapshot’s head has them', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		const name = '0123456789abcdef0123456789abcdef';
		ydoc(doc).transact(() => {
			doc.meta.set(`image:${name}`, 'c2VhbGVk');
			doc.meta.set('image:not-a-name', 'left out');
			doc.meta.set(`image:${name.replace('0', 'f')}`, 7);
			doc.meta.set('tags', ['sea']);
			doc.meta.set('title', 'Tides');
		});
		await vi.waitFor(() => expect(notes.byId(id)?.images).toEqual({ [name]: 'c2VhbGVk' }));
		await vi.waitFor(async () =>
			expect(await logHead(server.log, chain, id)).toEqual({
				title: 'Tides',
				titled: true,
				tags: ['sea'],
				body: 'tide',
				images: { [name]: 'c2VhbGVk' }
			})
		);
		ydoc(doc).transact(() => doc.meta.delete(`image:${name}`));
		await vi.waitFor(() => expect(notes.byId(id)).not.toHaveProperty('images'));
	});

	it('does not start when storage refuses the write of the list', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});
		const doc = hold();
		await pause(80);
		refuse.mockRestore();
		expect(logAsks()).toEqual([]);
		expect(FakeSocket.of(id)).toBeUndefined();
		// The page has the note as encrypted, so a row that says plaintext is
		// checked and doesn't start a socket.
		expect(listed(id)).toBe(true);
		doc.content.insert(0, 'typed with no transport');
		server.decrypted(id, 'tide');
		await delta();
		expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('creates a note that this device minted, with no socket', async () => {
		await seed('made here');
		markMinted(id);
		enlist(id);
		const doc = hold();
		await vi.waitFor(async () => expect(await logBody()).toBe('made here'));
		expect(FakeSocket.of(id)).toBeUndefined();
		expect(server.log.posts[0]).toMatchObject({ through: -1, create: true });
		expect(big(ydoc(doc).clientID)).toBe(true);
		expect(isMinted(id)).toBe(true);
	});

	it('is not delivered, and stays listed as unsent, until its push got a 200', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		server.offline = true;
		doc.content.insert(4, ' rises');
		await pause(80);
		expect(delivered()).toBe(false);
		expect(isUnsynced(id)).toBe(true);
		server.offline = false;
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(delivered()).toBe(true));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		expect(await logBody()).toBe('tide rises');
	});
});

describe('the id of a deleted note', () => {
	it('leaves the list when the doc’s database is deleted, and not at the call', async () => {
		await seed('text of this device');
		enlist(id);
		dropDoc(id);
		expect(listed(id)).toBe(true);
		await vi.waitFor(() => expect(listed(id)).toBe(false));
		expect((await docHas(id)).empty).toBe(true);
	});
});

describe('an id that another tab takes out of the list', () => {
	function unlistedElsewhere(): void {
		removedElsewhere(keysOf('ashtwin:encrypted', id));
	}

	it('goes back while this tab has the note on the log transport', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		expect(listed(id)).toBe(true);
		unlistedElsewhere();
		expect(listed(id)).toBe(true);
	});

	it('goes back once, and again when the transport next stores its mark', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		unlistedElsewhere();
		expect(listed(id)).toBe(true);
		// The other tab checked again, with all that this tab stored, and passed.
		unlistedElsewhere();
		expect(listed(id)).toBe(false);
		doc.content.insert(doc.content.length, ' pool');
		await vi.waitFor(() => expect(listed(id)).toBe(true));
	});
});

describe('a swap to the log transport', () => {
	it('keeps the text and the undo history, and the next snapshot has what the socket had not sent', async () => {
		const base = await seed('tide');
		server.put(plainRow(id, { body: 'tide' }));
		await notes.load();
		const doc = hold();
		await ready(doc);
		const socket = FakeSocket.of(id)!;
		const was = ydoc(doc);
		const before = was.clientID;
		expect(big(before)).toBe(false);
		expect(spliceBody(id, 'tide rises', 'tide', true)).toBe(true);
		expect(doc.history.canUndo).toBe(true);
		await server.encrypts(id, key, base);
		await delta();
		expect(socket.closed).toBe(true);
		expect(ydoc(doc)).toBe(was);
		expect(ydoc(doc).clientID).not.toBe(before);
		expect(big(ydoc(doc).clientID)).toBe(true);
		expect(doc.content.toString()).toBe('tide rises');
		expect(doc.history.canUndo).toBe(true);
		expect(notes.byId(id)).toMatchObject({ encrypted: true, body: 'tide rises' });
		await vi.waitFor(() => expect(server.log.posts.some((p) => 'through' in p)).toBe(true));
		expect(await logBody()).toBe('tide rises');
		expect((await logHead(server.log, chain, id))?.body).toBe('tide rises');
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('happens for a doc held from before the first listing', async () => {
		const base = await seed('tide');
		await server.encrypts(id, key, base);
		const doc = hold();
		await ready(doc);
		const socket = FakeSocket.of(id)!;
		expect(socket).toBeDefined();
		await notes.load();
		expect(socket.closed).toBe(true);
		await doc.whenSynced;
		expect(logAsks().length).toBeGreaterThan(0);
		expect(FakeSocket.all.filter((s) => s.url.includes(id))).toEqual([socket]);
	});
});

describe('an id that the device cannot read', () => {
	beforeEach(() => {
		chain.have.clear();
		chain.records.clear();
		chain.now = null;
		chain.setUp = false;
	});

	it('loses its socket when it enters the unreadable set', async () => {
		const base = await seed('tide');
		server.put(plainRow(id, { body: 'tide' }));
		await notes.load();
		const doc = hold();
		await ready(doc);
		const socket = FakeSocket.of(id)!;
		markMinted(id);
		await server.encrypts(id, key, base);
		await delta();
		expect(socket.closed).toBe(true);
		expect(notes.unreadable(id)).toBe(true);
		expect(notes.byId(id)).toBeUndefined();
		// The server has the note, so the id isn't minted.
		expect(isMinted(id)).toBe(false);
		expect(FakeSocket.all.filter((s) => s.url.includes(id))).toEqual([socket]);
		expect(logAsks()).toEqual([]);
	});

	it('keeps unsent typing through a refresh and a delta, and sends it once the device is set up', async () => {
		const base = await seed('tide');
		markUnsynced(id);
		await server.encrypts(id, key, base);
		const doc = hold();
		await ready(doc);
		doc.content.insert(4, ' typed before setup');
		await notes.load();
		await notes.refresh();
		server.touch(id);
		await delta();
		expect(notes.all).toEqual([]);
		expect(notes.unreadable(id)).toBe(true);
		expect(isUnsynced(id)).toBe(true);
		expect((await docHas(id)).empty).toBe(false);
		expect(FakeSocket.of(id)?.closed).toBe(true);
		expect(server.log.posts).toEqual([]);
		chain.add(key);
		chain.setUp = true;
		tellKeys('key');
		await vi.waitFor(() => expect(notes.byId(id)).toMatchObject({ encrypted: true }));
		await vi.waitFor(async () => expect(await logBody()).toBe('tide typed before setup'));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});
});

describe('a refused row', () => {
	it('has no transport, sends nothing of the note, and shows its notice once', async () => {
		await seed('text of this device', 5);
		enlist(id);
		server.put(plainRow(id, { title: 'Tides', body: 'server text', private: true, shared: true }));
		await notes.load();
		expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
		expect(notice.text).toBe(UNCONFIRMED.replace('{title}', 'Tides'));
		notice.clear();
		const doc = hold();
		await ready(doc);
		// An open doc shows its own text.
		expect(notes.byId(id)?.body).toBe('text of this device');
		doc.content.insert(0, 'more ');
		await notes.refresh();
		await pause(80);
		expect(notice.text).toBeNull();
		expect(FakeSocket.of(id)).toBeUndefined();
		expect(logAsks()).toEqual([]);
		expect(server.asks('PUT', /./)).toEqual([]);
		expect(server.asks('GET', /titles/)).toEqual([]);
		expect(isUnsynced(id)).toBe(true);
		expect((await docHas(id)).mark).toBe(5);
		expect(listed(id)).toBe(true);
	});

	it('gets a socket when a row with a proof passes the check', async () => {
		await seed('text of this device', 5);
		enlist(id);
		const row = plainRow(id, { body: 'server text', private: true, shared: true });
		server.put(row);
		await notes.load();
		const doc = hold();
		await ready(doc);
		expect(FakeSocket.of(id)).toBeUndefined();
		server.put({ ...row, ended: await endProof(device, id, 5) });
		await delta();
		expect(notes.byId(id)?.refused).toBeUndefined();
		expect(listed(id)).toBe(false);
		expect(FakeSocket.of(id)).toBeDefined();
		expect(big(ydoc(doc).clientID)).toBe(true);
	});
});

describe('a tab that learns of a listed id', () => {
	it('stops the socket in the same task, and refuses the row that it has', async () => {
		await seed('text of this device');
		const row = plainRow(id, { body: 'text of this device' });
		server.put({ ...row, ended: await endProof(device, id, 3) });
		await notes.load();
		const doc = hold();
		await ready(doc);
		const socket = FakeSocket.of(id)!;
		expect(socket.closed).toBe(false);
		// Another tab of the device has the note as encrypted.
		enlist(id);
		expect(socket.closed).toBe(true);
		await vi.waitFor(() => expect(notes.byId(id)?.refused).toBe('proof'));
		// What the other tab then stores in IndexedDB goes nowhere from here.
		doc.content.insert(0, 'typed here ');
		await pause(80);
		expect(FakeSocket.all.filter((s) => s.url.includes(id))).toEqual([socket]);
		expect(logAsks()).toEqual([]);
	});

	it('takes the row when the device has nothing of the note to send', async () => {
		server.put(plainRow(id, { body: 'server text' }));
		await notes.load();
		hold();
		const socket = FakeSocket.of(id)!;
		enlist(id);
		expect(socket.closed).toBe(true);
		await vi.waitFor(() => expect(listed(id)).toBe(false));
		await vi.waitFor(() => expect(FakeSocket.of(id)).not.toBe(socket));
		expect(notes.byId(id)?.refused).toBeUndefined();
	});

	it('starts the log transport for an entry with no row in the store', async () => {
		await server.encrypted(id, key, 'tide');
		const doc = hold();
		const socket = FakeSocket.of(id)!;
		expect(socket).toBeDefined();
		enlist(id);
		expect(socket.closed).toBe(true);
		await doc.whenSynced;
		expect(doc.content.toString()).toBe('tide');
		expect(big(ydoc(doc).clientID)).toBe(true);
	});

	it('starts the socket of an id that is not listed without waiting for IndexedDB', () => {
		const doc = hold();
		expect(FakeSocket.of(id)).toBeDefined();
		expect(doc.ready).toBe(false);
	});
});

describe('a push that gets a 423', () => {
	it('keeps the typing in the doc, and the socket’s handshake sends it after the swap', async () => {
		const theirs = await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		const was = ydoc(doc);
		// Another device decrypted the note to share it.
		const through = server.log.row(id).last;
		const row = server.decrypted(id, 'tide', { ended: await endProof(device, id, through) });
		expect(row.shared).toBe(true);
		doc.content.insert(4, ' kept');
		await vi.waitFor(() => expect(FakeSocket.of(id)).toBeDefined());
		expect(isUnsynced(id)).toBe(true);
		expect(notes.byId(id)?.encrypted).toBeUndefined();
		expect(listed(id)).toBe(false);
		expect(ydoc(doc)).toBe(was);
		serve(FakeSocket.of(id)!, theirs);
		await vi.waitFor(() => expect(bodyOf(theirs)).toBe('tide kept'));
		expect(doc.content.toString()).toBe('tide kept');
	});
});

describe('a server that answers 423 for a note whose row it sends as encrypted', () => {
	it('gets the next fetch of the row after a wait, and not without end', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		server.log.before = () => {
			throw new ApiError(423, 'the note is not encrypted');
		};
		hold();
		await pause(400);
		expect(logAsks().length).toBe(2);
		expect(server.asks('GET', new RegExp(`/api/notes/${id}$`)).length).toBe(1);
	});
});

describe('an empty encrypted note', () => {
	it('is deleted at the seq that the device pulled', async () => {
		await server.encrypted(id, key, '', { title: '', titled: false });
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		expect(await notes.discard(id, true)).toBe(true);
		const last = server.asks('DELETE', /if_seq/).at(-1);
		expect(last?.path).toContain(`if_seq=0`);
		expect(notes.byId(id)).toBeUndefined();
		expect(server.log.rows.has(id)).toBe(false);
	});

	it('stays when another device typed since the pull', async () => {
		const theirs = await server.encrypted(id, key, '', { title: '', titled: false });
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		// The typing arrives between the pull and the delete.
		const pull = server.log.pull.bind(server.log);
		let raced = false;
		server.log.pull = async (...args) => {
			const answer = await pull(...args);
			if (!raced && args[1] >= 0) {
				raced = true;
				await server.types(id, key, theirs, 'not empty');
			}
			return answer;
		};
		expect(await notes.discard(id, true)).toBe(false);
		expect(server.asks('DELETE', /if_seq/).length).toBe(1);
		expect(doc.content.toString()).toBe('not empty');
		expect(notes.byId(id)).toBeDefined();
	});

	it("doesn't get a delete from a device with a hole in it", async () => {
		const theirs = await server.encrypted(id, key, '', { title: '', titled: false });
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		theirs.getText('content').insert(0, 'lost');
		const before = Y.encodeStateVector(theirs);
		theirs.getText('content').insert(4, ' kept');
		server.log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(theirs, before)));
		expect(await notes.discard(id, true)).toBe(false);
		expect(doc.content.toString()).toBe('');
		expect(server.asks('DELETE', /./)).toEqual([]);
		await vi.waitFor(() =>
			expect(notice.text).toBe("This note hasn't fully synced to this device.")
		);
	});
});
