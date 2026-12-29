// Only a snapshot renews the head of an encrypted note's row.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { notice } from '$lib/app/notice.svelte';

import { acquireDoc, closeAll, docSynced } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, setUp, type FakeChain } from './encrypted-testing';
import { listedIds, unlist } from './listed';
import { logHead, sealUpdate } from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { notes } from './store.svelte';
import { holdUnsynced } from './undelivered';
import { newNoteId } from './minted';
import { forgetUnsynced, isUnsynced, unsyncedIds } from './unsynced';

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
let restore = () => {};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const head = () => logHead(server.log, chain, id);
const snapshots = () => server.log.posts.filter((p) => 'through' in p);

async function delta(): Promise<void> {
	let entered = false;
	const stop = notes.onRows(() => (entered = true));
	flags.moved?.(server.cursor);
	await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
	stop();
}

/** Another device pushed typing and closed before its snapshot. */
async function behind(body = 'tide'): Promise<Y.Doc> {
	const theirs = await server.encrypted(id, key, body);
	await server.types(id, key, theirs, ' pools');
	return theirs;
}

async function hole(theirs: Y.Doc): Promise<void> {
	theirs.getText('content').insert(0, 'lost ');
	const before = Y.encodeStateVector(theirs);
	theirs.getText('content').insert(0, 'kept ');
	server.log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(theirs, before)));
	server.touch(id);
}

async function repaired(): Promise<void> {
	await vi.waitFor(() => expect(server.log.pulls.length).toBeGreaterThan(0));
	let seen = -1;
	await vi.waitFor(
		() => {
			const same = server.asked.length === seen;
			seen = server.asked.length;
			expect(same).toBe(true);
		},
		{ interval: 150, timeout: 4000 }
	);
	expect(docSynced(id)).toBe(false);
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('st-warm');
	holdUnsynced();
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	const made = await setUp(server);
	chain = made.chain;
	key = made.key;
	flags.chain = chain;
	notice.clear();
});

afterEach(async () => {
	vi.useRealTimers();
	for (const note of unsyncedIds()) forgetUnsynced(note);
	await closeAll();
	notes.all = [];
	restore();
	for (const note of listedIds()) unlist(note);
	Object.assign(PACE, WAS);
});

describe('a row whose head lacks typing that the log has', () => {
	it('gets a snapshot from a device that lists it, with no notice', async () => {
		await behind();
		await notes.load();
		expect(notes.byId(id)).toMatchObject({ body: 'tide', seq: 1, head_seq: 0 });
		await vi.waitFor(async () => expect((await head())?.body).toBe('tide pools'));
		expect(snapshots()).toMatchObject([{ through: 1 }]);
		expect(server.log.posts.length).toBe(1);
		await repaired();
		expect(notice.text).toBeNull();
		// The row with the new head doesn't require a repair.
		server.touch(id);
		await delta();
		expect(notes.byId(id)).toMatchObject({ body: 'tide pools', seq: 2, head_seq: 2 });
		await pause(100);
		expect(server.log.posts.length).toBe(1);
	});

	it('gets none from a device that cannot send', async () => {
		await behind();
		chain.now = null;
		await notes.load();
		await pause(200);
		expect(server.log.posts).toEqual([]);
		expect(server.log.pulls).toEqual([]);
	});

	it('waits until the row is a minute old', async () => {
		await behind();
		const row = server.row(id);
		if (!row) throw new Error('the server has no row');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		server.lies.set(id, { ...row, updated_at: new Date().toISOString() });
		await notes.load();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(server.log.pulls).toEqual([]);
		await vi.advanceTimersByTimeAsync(32_000);
		await vi.waitFor(async () => expect((await head())?.body).toBe('tide pools'));
	});

	it('is not tried again after a hole, until the row has another seq', async () => {
		const theirs = await behind();
		await hole(theirs);
		await notes.load();
		await repaired();
		expect(snapshots()).toEqual([]);
		expect(notice.text).toBeNull();
		const pulls = server.log.pulls.length;
		await notes.refresh();
		await pause(150);
		expect(server.log.pulls.length).toBe(pulls);
		await server.types(id, key, theirs, ' more');
		await delta();
		await vi.waitFor(() => expect(server.log.pulls.length).toBeGreaterThan(pulls));
		await repaired();
		expect(snapshots()).toEqual([]);
		expect(notice.text).toBeNull();
	});

	it('is not tried again after a snapshot that is over a limit', async () => {
		await behind('x'.repeat(3_000));
		server.log.blobMax = 2_000;
		await notes.load();
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		await repaired();
		expect(notice.text).toBeNull();
		await notes.refresh();
		await pause(150);
		expect(snapshots().length).toBe(1);
	});
});

describe('typing that this device pushed', () => {
	it('gets its snapshot after the pane closed', async () => {
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = acquireDoc(id);
		await doc.whenSynced;
		doc.content.insert(4, ' rises');
		doc.release();
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		await vi.waitFor(async () => expect((await head())?.body).toBe('tide rises'));
		await vi.waitFor(() => expect(docSynced(id)).toBe(false));
	});

	it('stays in the store when a row with the same head arrives', async () => {
		PACE.snapshot = 60_000;
		await server.encrypted(id, key, 'tide');
		await notes.load();
		const doc = acquireDoc(id);
		await doc.whenSynced;
		doc.content.insert(4, ' rises');
		await vi.waitFor(() => expect(notes.byId(id)?.body).toBe('tide rises'));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		doc.release();
		// The page keeps the row, and the doc closes with no snapshot.
		await closeAll();
		expect(docSynced(id)).toBe(false);
		server.touch(id);
		await delta();
		expect(notes.byId(id)).toMatchObject({ body: 'tide rises', seq: 1, head_seq: 0 });
	});
});
