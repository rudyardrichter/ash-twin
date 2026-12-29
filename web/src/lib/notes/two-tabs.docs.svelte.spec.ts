import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { dropRejection } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';
import { WIPE_PENDING } from '$lib/auth/session.svelte';
import { keys } from '$lib/keys/state.svelte';

import { acquireDoc, closeAll, spliceBody, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp, type FakeChain } from './encrypted-testing';
import { enlist, listed, listedIds, listedNow, unlist } from './listed';
import { PACE, type UserKey } from './log-transport';
import { forgetMinted, markMinted, mintedIds, mintedNow, newNoteId } from './minted';
import { SharedList } from './shared-list';
import { notes } from './store.svelte';
import { keysOf, listsOf, removedElsewhere } from './tabs-testing';
import { holdUnsynced } from './undelivered';
import {
	forgetSaves,
	forgetUnsynced,
	isUnsynced,
	markUnsynced,
	savedNotes,
	storedSaves,
	storeSave,
	unsyncedIds,
	type Save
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
const TEXT = 'low tide at seven';
let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};
let held: NoteDoc[] = [];
let before: { listed: string[]; minted: string[] } = { listed: [], minted: [] };

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function hold(note = id): NoteDoc {
	const doc = acquireDoc(note);
	held.push(doc);
	return doc;
}

async function delta(): Promise<void> {
	let entered = false;
	const stop = notes.onRows(() => (entered = true));
	flags.moved?.(server.cursor);
	await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
	stop();
}

/** All that a socket of the note sends to a server that reports an empty doc. */
async function sentTo(note: string, leak: string): Promise<string> {
	const socket = FakeSocket.of(note);
	if (!socket) return '';
	serve(socket, new Y.Doc(), true);
	const leaked = () => expect(socket.text()).toContain(leak);
	await vi.waitFor(leaked, { timeout: 1000 }).catch(dropRejection('a socket with no leak'));
	return socket.text();
}

function told(key: string, newValue: string | null): void {
	window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
}

/** Other spec files share the origin, so the wipe only removes the list of
    this one. */
function wipedElsewhere(): void {
	told(WIPE_PENDING, '1');
	removedElsewhere(listsOf(keysOf('ashtwin:encrypted', id)));
}

const dropList = (name: string) => {
	for (const key of Object.keys(localStorage))
		if (key.startsWith(`${name}/`)) localStorage.removeItem(key);
};

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('two-tabs-docs-warm');
	holdUnsynced();
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	flags.chain = chain;
	notice.clear();
	keys.on = false;
	before = { listed: listedIds(), minted: mintedIds() };
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
	for (const doc of held) doc.release();
	held = [];
	forgetSaves(id);
	for (const note of unsyncedIds()) forgetUnsynced(note);
	await closeAll();
	notes.all = [];
	restore();
	for (const note of listedIds()) if (!before.listed.includes(note)) unlist(note);
	forgetMinted(mintedIds().filter((note) => !before.minted.includes(note)));
	keys.on = false;
	Object.assign(PACE, WAS);
	vi.restoreAllMocks();
});

describe('two tabs of one device: a list in localStorage, written by each', () => {
	const key = () => `ashtwin:two-tabs:${crypto.randomUUID()}`;

	it.each([false, true])(
		'a page takes an id that another page added, and its next write keeps it (strict %s)',
		(strict) => {
			const name = key();
			const first = new SharedList(name, strict);
			const second = new SharedList(name, strict);
			first.add('x');
			told(`${name}/x`, '');
			expect(second.has('x')).toBe(true);
			second.add('y');
			expect(new SharedList(name).ids().sort()).toEqual(['x', 'y']);
			dropList(name);
		}
	);

	it('a page does not keep an id that another page removed, and its next write does not put it back', () => {
		const name = key();
		const first = new SharedList(name);
		const second = new SharedList(name);
		first.add('x');
		told(`${name}/x`, '');
		first.delete(['x']);
		told(`${name}/x`, null);
		expect(second.has('x')).toBe(false);
		second.add('y');
		expect(new SharedList(name).ids()).toEqual(['y']);
		dropList(name);
	});

	it("a page's write keeps another page's id also before the browser tells it", () => {
		const name = key();
		const first = new SharedList(name);
		const second = new SharedList(name);
		first.add('x');
		second.add('y');
		second.delete(['z']);
		expect(new SharedList(name).ids().sort()).toEqual(['x', 'y']);
		dropList(name);
	});

	it('the list of encrypted notes: an id that another page removed is listed again once, and not after a wipe', () => {
		expect(enlist(id)).toBe(true);
		const keys = keysOf('ashtwin:encrypted', id);
		expect(keys).toHaveLength(1);
		removedElsewhere(keys);
		expect(listedNow(id)).toBe(true);
		removedElsewhere(keys);
		expect(listedNow(id)).toBe(false);
		expect(enlist(id)).toBe(true);
		wipedElsewhere();
		expect(listedNow(id)).toBe(false);
		expect(listed(id)).toBe(false);
	});

	it('the minted list: an id that this page minted comes back when another page drops it', () => {
		markMinted(id);
		removedElsewhere([`ashtwin:minted/${id}`]);
		expect(mintedNow(id)).toBe(true);
	});

	it('the list of unsent docs keeps the id of another page through a write of this page', () => {
		const theirs = newNoteId();
		markUnsynced(id);
		const [mine] = keysOf('ashtwin:unsynced', id);
		const key = `${mine!.slice(0, -id.length)}${theirs}`;
		localStorage.setItem(key, '');
		told(key, '');
		forgetUnsynced(id);
		expect(isUnsynced(theirs)).toBe(true);
		expect(isUnsynced(id)).toBe(false);
		forgetUnsynced(theirs);
	});

	it('the stored saves keep the save of another page through a write of this page, and this page sees it', () => {
		const theirs = newNoteId();
		const save = (note: string): Save => ({
			note,
			seq: null,
			base: '',
			updates: [],
			sent: null,
			body: note
		});
		expect(storeSave(`${id}:1`, save(id))).toBe(true);
		const [name] = Object.keys(localStorage).filter(
			(n) => n.startsWith('ashtwin:saves') && localStorage.getItem(n)!.includes(id)
		);
		const all = { ...storedSaves(), [`${theirs}:1`]: save(theirs) };
		localStorage.setItem(name!, JSON.stringify(all));
		told(name!, localStorage.getItem(name!));
		expect(savedNotes().has(theirs)).toBe(true);
		expect(storeSave(`${id}:1`, null)).toBe(true);
		expect(Object.keys(storedSaves())).toContain(`${theirs}:1`);
		forgetSaves(theirs);
	});
});

describe('two tabs of one device: after a wipe in one, the other', () => {
	async function opened(): Promise<NoteDoc> {
		await server.encrypted(id, key, TEXT);
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		expect(doc.content.toString()).toBe(TEXT);
		expect(listed(id)).toBe(true);
		return doc;
	}

	async function lied(): Promise<void> {
		server.lies.set(id, plainRow(id, { body: '' }));
		server.touch(id);
		await delta();
	}

	it("doesn't start a socket for a note that it has open", async () => {
		await opened();
		wipedElsewhere();
		await lied();
		expect(FakeSocket.of(id)).toBeUndefined();
		expect(await sentTo(id, TEXT)).not.toContain(TEXT);
	});

	it("doesn't start a socket for a note that it released less than ten minutes before", async () => {
		const doc = await opened();
		// A doc with an undo step stays open after its pane releases it.
		expect(spliceBody(id, `${TEXT}!`, TEXT, true)).toBe(true);
		doc.release();
		held = held.filter((h) => h !== doc);
		wipedElsewhere();
		await lied();
		expect(FakeSocket.of(id)).toBeUndefined();
	});

	it('sends nothing more for the note through its log', async () => {
		const doc = await opened();
		wipedElsewhere();
		const asked = server.asked.length;
		doc.content.insert(0, 'more ');
		await pause(100);
		const log = server.asked.slice(asked).filter((a) => a.path.includes(`/api/notes/${id}`));
		expect(log).toEqual([]);
	});

	it("doesn't start a transport for a doc that it opens after the wipe", async () => {
		await server.encrypted(id, key, TEXT);
		await notes.load();
		wipedElsewhere();
		await lied();
		const asked = server.asked.length;
		hold();
		await pause(100);
		expect(FakeSocket.of(id)).toBeUndefined();
		const log = server.asked.slice(asked).filter((a) => a.path.includes(`/api/notes/${id}`));
		expect(log).toEqual([]);
	});

	it('does not put back an id of the list of encrypted notes', async () => {
		await opened();
		wipedElsewhere();
		await lied();
		await pause(50);
		expect(listedNow(id)).toBe(false);
	});
});
