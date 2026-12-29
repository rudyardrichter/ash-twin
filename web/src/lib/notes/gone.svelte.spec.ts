// The text of a note that the server deleted is kept as one private draft.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';
import { keys } from '$lib/keys/state.svelte';

import {
	acquireDoc,
	closeAll,
	discardDoc,
	MESSAGE_STORED,
	spliceBody,
	type NoteDoc
} from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp, type FakeChain } from './encrypted-testing';
import { enlist, listed, listedIds, unlist } from './listed';
import { bodyOf, logDoc } from './log-testing';
import { PACE } from './log-transport';
import { forgetMinted, isMinted, markMinted, newNoteId } from './minted';
import { Saves, saves } from './saves';
import { notes } from './store.svelte';
import { holdUndelivered, holdUnsynced } from './undelivered';
import {
	forgetSaves,
	forgetUnsynced,
	markUnsynced,
	storedSaves,
	storeSave,
	unsyncedIds
} from './unsynced';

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
const KEPT =
	'Tides was deleted before your offline edit arrived. Your edit was saved as a private draft.';
let id = '';
let server: FakeNotes;
let chain: FakeChain;
let restore = () => {};
let listedBefore: string[] = [];
/** Text that only this test types, since spec files that run beside it share
    localStorage and the list of minted ids. */
let herons = '';
let titled = '';
const held: { release(): void }[] = [];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const drafts = () => notes.all.filter((n) => n.id !== id && n.body.includes(id.slice(-6)));
const savesOf = (note = id) => Object.values(storedSaves()).filter((s) => s.note === note);
const asks = (note: string) => {
	const params = new URL(FakeSocket.of(note)!.url).searchParams;
	return { create: params.get('create'), private: params.get('private') };
};

/** The doc that a device has in IndexedDB, as an earlier page left it. */
async function stored(note: string, body: string, title?: string): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${note}`, ydoc);
	await idb.whenSynced;
	ydoc.getText('content').insert(0, body);
	if (title !== undefined) ydoc.getMap('meta').set('title', title);
	await idb.destroy();
	ydoc.destroy();
}

/** A note with text that the server lacks, which another device then deletes. */
async function gone(body = herons): Promise<void> {
	server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
	await notes.load();
	await stored(id, body, 'Tides');
	markUnsynced(id);
	server.delete(id);
}

async function keptPane(): Promise<{ pane: NoteDoc; draft: string }> {
	server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
	await notes.load();
	await stored(id, 'low tide', 'Tides');
	const pane = hold(id);
	await pane.whenReady;
	server.offline = true;
	spliceBody(id, herons);
	await vi.waitFor(() => expect(unsyncedIds()).toContain(id));
	server.offline = false;
	server.delete(id);
	await notes.refresh();
	await vi.waitFor(() => expect(drafts()).toHaveLength(1));
	const draft = drafts()[0]!.id;
	await vi.waitFor(() => expect(notes.byId(draft)?.body).toBe(titled));
	await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
	return { pane, draft };
}

async function typedElsewhere(note: string, text: string): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${note}`, ydoc);
	await idb.whenSynced;
	const content = ydoc.getText('content');
	content.insert(content.length, text);
	await idb.destroy();
	ydoc.destroy();
}

function hold(note: string): NoteDoc {
	const doc = acquireDoc(note);
	held.push(doc);
	return doc;
}

function refuseStorage(): void {
	const write = Storage.prototype.setItem;
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
		this: Storage,
		name: string,
		value: string
	) {
		if (name.startsWith('ashtwin:')) throw new DOMException('full', 'QuotaExceededError');
		write.call(this, name, value);
	});
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('gone-warm');
	holdUnsynced();
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain } = await setUp(server));
	flags.chain = chain;
	notice.clear();
	keys.on = false;
	listedBefore = listedIds();
	herons = `low tide, and herons ${id.slice(-6)}`;
	titled = `Tides\n${herons}`;
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const h of held.splice(0)) h.release();
	forgetSaves(id);
	const mine = [id, ...drafts().map((n) => n.id)];
	// A doc's settle check would mark its id again in the next test.
	for (const note of mine) discardDoc(note);
	for (const note of mine) forgetUnsynced(note);
	await closeAll();
	notes.all = [];
	restore();
	for (const note of listedIds()) if (!listedBefore.includes(note)) unlist(note);
	forgetMinted(mine);
	keys.on = false;
	Object.assign(PACE, WAS);
});

describe('the text of a note that another device deleted', () => {
	it('is one draft when two tabs find the note gone', async () => {
		await gone();
		const other = new Saves();
		await notes.refresh();
		other.rows(null);
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		await Promise.all([saves.drain(), other.drain()]);
		expect(drafts()).toMatchObject([{ body: titled, private: true }]);
		expect(asks(drafts()[0]!.id)).toEqual({ create: '1', private: '1' });
		expect(notice.text).toBe(KEPT);
	});

	it('is the same draft after a reload that comes before the keep, or before the save leaves', async () => {
		await gone();
		// The page that closes stores the save, and its request doesn't reach the server.
		const state = vi.spyOn(notes, 'state').mockRejectedValue(new TypeError('Failed to fetch'));
		await notes.refresh();
		await vi.waitFor(() => expect(state).toHaveBeenCalled());
		const draft = savesOf()[0]!.draft!;
		expect(isMinted(draft)).toBe(false);
		state.mockRestore();
		await pause(20);
		// The next page finds the note gone again.
		new Saves().rows(null);
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(drafts()).toMatchObject([{ id: draft, body: titled }]);
		// A page closed after the keep and before the save was sent, so the save
		// and the unsent mark are still stored.
		const body = titled;
		storeSave(id, { note: id, seq: null, base: body, updates: [], sent: null, body, draft });
		markUnsynced(id);
		await notes.refresh();
		saves.deliver();
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(savesOf()).toEqual([]);
		expect(drafts()).toMatchObject([{ id: draft, body }]);
	});

	it('takes typing into the note after the keep into the same draft, and keeps what was typed into the draft', async () => {
		const { pane, draft } = await keptPane();
		spliceBody(draft, `${titled}\ndraft words`);
		pane.content.insert(pane.content.length, '\nlate words');
		expect(unsyncedIds()).toContain(id);
		await notes.refresh();
		await vi.waitFor(() => expect(notes.byId(draft)?.body).toContain('late words'));
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(drafts().map((n) => n.id)).toEqual([draft]);
		expect(notes.byId(draft)?.body).toBe(`${titled}\ndraft words\nlate words`);
	});

	it('only takes the typing after the keep into a new draft once the person deleted the draft, and no socket creates the deleted one', async () => {
		const { pane, draft } = await keptPane();
		await notes.delete(draft);
		const sockets = FakeSocket.all.length;
		pane.content.insert(pane.content.length, `\nlate ${id.slice(-6)}`);
		await notes.refresh();
		await vi.waitFor(() => expect(drafts()).toHaveLength(1));
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		const [next] = drafts();
		expect(next!.id).not.toBe(draft);
		expect(next!.body.trim()).toBe(`late ${id.slice(-6)}`);
		expect(FakeSocket.all.slice(sockets).filter((s) => s.url.includes(`/${draft}?`))).toEqual([]);
		await notes.refresh();
		await pause(100);
		expect(drafts().map((n) => n.id)).toEqual([next!.id]);
	});

	it('has the typing of another tab, which this page only has in IndexedDB', async () => {
		await gone();
		const pane = hold(id);
		await pane.whenReady;
		await typedElsewhere(id, ' and gulls');
		await notes.refresh();
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(drafts()).toMatchObject([{ body: `${titled} and gulls` }]);
	});

	it('keeps a typed title as its first line, also with no other text', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		await stored(id, '', `Tides ${id.slice(-6)}`);
		markUnsynced(id);
		server.delete(id);
		await notes.refresh();
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(drafts()).toMatchObject([{ body: `Tides ${id.slice(-6)}\n`, private: true }]);
	});

	it('only loses its unsent mark once the doc has nothing, and with no draft', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		markUnsynced(id);
		server.delete(id);
		await notes.refresh();
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(drafts()).toEqual([]);
		expect(savesOf()).toEqual([]);
	});

	it('of a note that the server has after all, goes to the note and adds nothing to it', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		await stored(id, herons, 'Tides');
		markUnsynced(id);
		// A listing that left the note out, and a state request that finds it.
		notes.all = [];
		const state = vi.spyOn(notes, 'state').mockImplementation(async () => {
			const doc = new Y.Doc();
			doc.getText('content').insert(0, 'low tide');
			return Y.encodeStateAsUpdate(doc);
		});
		new Saves().rows(null);
		await vi.waitFor(() => expect(state).toHaveBeenCalled());
		await vi.waitFor(() => expect(savesOf()).toEqual([]));
		expect(drafts()).toEqual([]);
		expect(notice.text).toBeNull();
		// The doc's socket delivers its text, so its id keeps the mark until then.
		expect(unsyncedIds()).toContain(id);
	});
});

describe('a save that the note’s doc took', () => {
	it('ends, and the doc keeps its text, when the note goes before the server has the save', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		const theirs = new Y.Doc();
		theirs.getText('content').insert(0, 'low tide');
		saves.set(id, 'low tide', herons);
		await vi.waitFor(() => expect(FakeSocket.of(id)).toBeDefined());
		const socket = FakeSocket.of(id)!;
		serve(socket, theirs);
		// The server doesn't reply to the message that would mark the save as stored.
		const inner = socket.server!;
		socket.server = (bytes) => void (bytes[0] !== MESSAGE_STORED && inner(bytes));
		await vi.waitFor(() => expect(theirs.getText('content').toString()).toContain('herons'));
		saves.set(id, herons, `${herons} and gulls`);
		server.delete(id);
		socket.close();
		await notes.refresh();
		await vi.waitFor(() => expect(savesOf()).toEqual([]), { timeout: 15_000 });
		await vi.waitFor(() => expect(drafts()).toHaveLength(1));
		expect(drafts()[0]).toMatchObject({ body: `${herons} and gulls`, private: true });
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		await pause(1200);
		expect(drafts()).toHaveLength(1);
	}, 20_000);
});

describe('the text of an encrypted note that another device deleted', () => {
	it('is kept as an encrypted draft, and no socket and no plaintext request has it', async () => {
		keys.on = chain.on = true;
		// A capture that reached the server once, and that another device deleted.
		enlist(id);
		markMinted(id, true);
		server.delete(id);
		server.offline = true;
		const capture = hold(id);
		await capture.whenReady;
		capture.content.insert(0, `qzxwv kelp at dusk ${id.slice(-6)}`);
		await vi.waitFor(() => expect(unsyncedIds()).toContain(id));
		await pause(100);
		// The log's create gets the 410 of a deleted id.
		server.offline = false;
		await vi.waitFor(() => expect(isMinted(id)).toBe(false), { timeout: 5000 });
		await pause(100);
		expect(unsyncedIds()).toContain(id);
		capture.content.insert(capture.content.length, ' at dawn');
		await notes.refresh();
		await vi.waitFor(() => expect(drafts()).toHaveLength(1));
		const draft = drafts()[0]!.id;
		expect(listed(draft)).toBe(true);
		await vi.waitFor(async () =>
			expect(bodyOf(await logDoc(server.log, chain, draft))).toBe(
				`qzxwv kelp at dusk ${id.slice(-6)} at dawn`
			)
		);
		expect(notes.byId(draft)).toMatchObject({ encrypted: true, private: true });
		expect(FakeSocket.all.filter((s) => s.text().includes('qzxwv'))).toEqual([]);
		expect(FakeSocket.of(draft)).toBeUndefined();
		const plain = server.asked.filter((a) => !a.path.includes('/encrypted'));
		expect(JSON.stringify(plain)).not.toContain('qzxwv');
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		// A doc with no transport marks its id again at its next edit.
		capture.content.insert(capture.content.length, ' and gulls');
		expect(unsyncedIds()).toContain(id);
	});
});

describe('a draft that a stored save names', () => {
	it('stays minted while a listing that arrives during its load finds it empty', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		server.offline = true;
		new Saves().set(id, 'low tide', herons);
		server.offline = false;
		server.delete(id);
		vi.spyOn(notes, 'state').mockRejectedValue(new ApiError(404, 'not found'));
		// The listing arrives in the moment that `#keep` mints the draft, before
		// the draft's doc has loaded.
		let open!: () => void;
		const gate = new Promise<void>((r) => (open = r));
		const write = Storage.prototype.setItem;
		vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
			this: Storage,
			name: string,
			value: string
		) {
			write.call(this, name, value);
			const draft = savesOf()[0]?.draft;
			if (draft !== undefined && name === `ashtwin:minted/${draft}`) open();
		});
		const inner = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (url.pathname === '/api/notes') await gate;
			return inner(input, init);
		};
		// The app returns to the foreground, which starts both together.
		saves.deliver();
		await notes.refresh().then(holdUndelivered);
		globalThis.fetch = inner;
		await vi.waitFor(() => expect(savesOf()).toEqual([]));
		const draft = drafts()[0]!.id;
		expect(isMinted(draft)).toBe(true);
		expect(notes.byId(draft)).toMatchObject({ private: true, body: herons });
		// The page closes before the draft's socket delivers it, and the next load creates it.
		await closeAll();
		const sockets = FakeSocket.all.length;
		hold(draft);
		await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(sockets));
		expect(asks(draft)).toEqual({ create: '1', private: '1' });
	});
});

describe('a minted id that the server deleted', () => {
	it('ends its mint at the 410 of its fetch, keeps its text as a draft, and is not minted again', async () => {
		// A capture reached the server, and another device deleted the note before
		// any listing on this device included it.
		markMinted(id);
		await stored(id, herons);
		markUnsynced(id);
		const inner = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (url.pathname === `/api/notes/${id}`) return new Response('{}', { status: 410 });
			return inner(input, init);
		};
		try {
			await notes.load();
			// A pane that still shows the capture.
			hold(id);
			void holdUndelivered();
			await vi.waitFor(() => expect(isMinted(id)).toBe(false));
			await vi.waitFor(() => expect(drafts()).toMatchObject([{ body: herons, private: true }]));
			expect(markMinted(id)).toBe(false);
			expect(isMinted(id)).toBe(false);
			const sockets = FakeSocket.all.length;
			FakeSocket.of(id)!.close();
			await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(sockets), {
				timeout: 4000
			});
			expect(asks(id)).toEqual({ create: null, private: null });
			await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		} finally {
			globalThis.fetch = inner;
		}
	});
});

describe('the socket of a capture', () => {
	it('asks to create again when the capture mints its id again after a refresh forgot it', async () => {
		markMinted(id, true);
		hold(id);
		await vi.waitFor(() => expect(FakeSocket.of(id)).toBeDefined());
		const reopened = async () => {
			const sockets = FakeSocket.all.length;
			FakeSocket.of(id)!.close();
			await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(sockets), {
				timeout: 4000
			});
		};
		forgetMinted([id]);
		await reopened();
		expect(asks(id)).toEqual({ create: null, private: null });
		expect(markMinted(id, true)).toBe(true);
		await reopened();
		expect(asks(id)).toEqual({ create: '1', private: '1' });
	});
});

describe('a draft while storage refuses every write', () => {
	it('is created private from the page, and no socket asks to create without private', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		server.offline = true;
		new Saves().set(id, 'low tide', herons);
		server.offline = false;
		server.delete(id);
		await notes.refresh();
		refuseStorage();
		saves.deliver();
		await vi.waitFor(() => expect(drafts()).toHaveLength(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ private: true, body: herons });
		expect(localStorage.getItem(`ashtwin:minted/${draft.id}`)).toBeNull();
		expect(asks(draft.id)).toEqual({ create: '1', private: '1' });
		const creates = FakeSocket.all.map((s) => new URL(s.url).searchParams);
		expect(creates.filter((p) => p.get('create') === '1' && p.get('private') !== '1')).toEqual([]);
		await pause(20);
	});
});
