import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { dropRejection } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';
import { WIPE_PENDING } from '$lib/auth/session.svelte';
import { keys } from '$lib/keys/state.svelte';

import { acquireDoc, closeAll, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp, type FakeChain } from './encrypted-testing';
import { listed, listedIds, unlist } from './listed';
import { PACE, type UserKey } from './log-transport';
import { forgetMinted, mintedIds, newNoteId } from './minted';
import { Saves, saves } from './saves';
import { notes } from './store.svelte';
import { keysOf, listsOf, removedElsewhere } from './tabs-testing';
import { holdUnsynced } from './undelivered';
import { forgetSaves, forgetUnsynced, storedSaves, unsyncedIds } from './unsynced';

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
const BASE = 'one\ntwo\nthree';
const EDITED = 'one\nTWOSECRETTEXT\nthree';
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

/** All that a socket of the note sends to a malicious server with an empty doc. */
async function sentTo(note: string, leak: string): Promise<string> {
	const socket = FakeSocket.of(note);
	if (!socket) return '';
	serve(socket, new Y.Doc(), true);
	const leaked = () => expect(socket.text()).toContain(leak);
	await vi.waitFor(leaked, { timeout: 1000 }).catch(dropRejection('a socket with no leak'));
	return socket.text();
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('docs-encrypted-docs-warm');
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

describe('a tab that is open while another tab signs out', () => {
	function wipedElsewhere(): void {
		window.dispatchEvent(new StorageEvent('storage', { key: WIPE_PENDING, newValue: '1' }));
		removedElsewhere(listsOf(keysOf('ashtwin:encrypted', id)));
	}

	it("doesn't send any text of an encrypted note that it has open, when the server then says that the note is plaintext", async () => {
		await server.encrypted(id, key, 'low tide at seven');
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		expect(doc.content.toString()).toBe('low tide at seven');
		expect(listed(id)).toBe(true);
		wipedElsewhere();
		server.lies.set(id, plainRow(id, { body: '' }));
		server.touch(id);
		await delta();
		expect(await sentTo(id, 'low tide at seven')).not.toContain('low tide at seven');
	});
});

describe('a page that has not published that encryption is on', () => {
	const drafts = () => notes.all.filter((row) => row.id !== id);

	it('keeps the save of an encrypted note as an encrypted draft, on a device whose key records have `on`', async () => {
		Object.assign(chain, { on: true });
		expect(keys.on).toBe(false);
		await server.encrypted(id, key, BASE);
		await notes.load();
		server.offline = true;
		new Saves().set(id, BASE, EDITED);
		await pause(40);
		server.offline = false;
		server.delete(id);
		await delta();
		expect(notes.byId(id)).toBeUndefined();
		saves.deliver();
		await saves.drain();
		await vi.waitFor(() => expect(drafts().length).toBe(1));
		const draft = drafts()[0]!;
		expect(await sentTo(draft.id, 'TWOSECRETTEXT')).not.toContain('TWOSECRETTEXT');
		expect(listed(draft.id)).toBe(true);
	});
});

describe('a stored save that was built on an entry that the doc lacks', () => {
	it('stays stored until the doc has its edit', async () => {
		const theirs = await server.encrypted(id, key, BASE);
		await notes.load();
		const doc = hold();
		await doc.whenSynced;
		// Another device's entry is in the pull for the save, and the doc's
		// pull came before it.
		server.log.before = async (call) => {
			server.log.before = null;
			if (call.kind === 'pull') await server.types(id, key, theirs, '\nfour');
		};
		saves.set(id, BASE, `${BASE}\nTWOSECRETTEXT`);
		await saves.drain();
		const stored = Object.values(storedSaves()).some((save) => save.note === id);
		expect(stored || doc.content.toString().includes('TWOSECRETTEXT')).toBe(true);
	});
});
