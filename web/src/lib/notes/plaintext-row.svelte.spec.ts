import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { notice } from '$lib/app/notice.svelte';
import { app } from '$lib/app/state.svelte';
import { deviceUnsent } from '$lib/auth/remembered';

import { acquireDoc, closeAll, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, setUp, type FakeChain } from './encrypted-testing';
import { listed, unlist } from './listed';
import { PACE, type UserKey } from './log-transport';
import { forgetMinted, isMinted, markMinted, newNoteId } from './minted';
import { saves } from './saves';
import { notes } from './store.svelte';
import { forgetSaves, forgetUnsynced, markUnsynced, unsyncedIds } from './unsynced';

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
		return () => void (flags.moved = null);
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

beforeAll(async () => {
	await chunk.docHas('plaintext-row-warm');
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	flags.chain = chain;
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetSaves(id);
	forgetUnsynced(id);
	forgetMinted([id]);
	Object.assign(PACE, WAS);
});

async function stored(note: string, body: string, title?: string): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${note}`, ydoc);
	await idb.whenSynced;
	ydoc.getText('content').insert(0, body);
	if (title !== undefined) ydoc.getMap('meta').set('title', title);
	await idb.destroy();
	ydoc.destroy();
}

function refuseList() {
	const write = Storage.prototype.setItem;
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
		this: Storage,
		name: string,
		value: string
	) {
		if (name.startsWith('ashtwin:encrypted')) throw new DOMException('full', 'QuotaExceededError');
		write.call(this, name, value);
	});
}

describe('a body write that only the page has', () => {
	it('does not send a body write that only the page has, when the server sends a plaintext row', async () => {
		await server.encrypted(id, key, 'low tide', { title: 'Tides' });
		await notes.load();
		expect(listed(id)).toBe(false);
		refuseList();
		// What `#writeBody` in the app does for a note with no live doc.
		notes.patchLocal(id, 'low tide and qzxwvbodymark', 'edit');
		saves.set(id, 'low tide', 'low tide and qzxwvbodymark');
		expect(listed(id)).toBe(true);
		expect(saves.holds(id)).toBe(true);

		server.lies.set(id, plainRow(id, { title: 'Tides', body: 'low tide', private: true }));
		await notes.refetch(id);

		expect(listed(id)).toBe(true);
		expect(notes.form(id)).not.toBe('plain');
		await new Promise((done) => setTimeout(done, 1_000));
		const sent = [
			...server.asked.map((a) => JSON.stringify(a)),
			...FakeSocket.all.map((s) => s.text())
		];
		expect(sent.filter((a) => a.includes('qzxwvbodymark'))).toEqual([]);
	});
});

describe('link titles after a plaintext row, with an editor session that is not bound', () => {
	it('does not send the text of the note when a plaintext row passes while the person edits', async () => {
		await server.encrypted(id, key, 'see [[Linked qzxwvlinkmark]]', { title: 'Tides' });
		await notes.load();
		let release = () => {};
		const gate = new Promise<void>((done) => (release = done));
		const inner = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes(`/api/notes/${id}/encrypted`)) await gate;
			return inner(input, init);
		};
		const doc: NoteDoc = acquireDoc(id);
		await vi.waitFor(() => expect(listed(id)).toBe(true));
		app.mode = 'reader';
		app.panes = [{ type: 'note', id, cur: 0, closed: [] }];
		app.focus = 0;
		app.enterInsert('A');
		expect(app.mode).not.toBe('reader');

		server.lies.set(id, plainRow(id, { title: 'Tides', body: 'older text', private: true }));
		await notes.refetch(id);
		// The doc wrote its mark when it opened, before its first pull.
		expect(notes.byId(id)).toMatchObject({ encrypted: true, refused: 'proof' });
		app.exitEditor('see [[Linked qzxwvlinkmark]] and [[Fresh qzxwvlinkmark]]');
		await saves.drain();
		await new Promise((done) => setTimeout(done, 2_500));
		release();
		globalThis.fetch = inner;
		doc.release();

		const sent = server.asked.map((a) => JSON.stringify(a));
		expect(sent.filter((a) => a.includes('qzxwvlinkmark'))).toEqual([]);
	});
});

describe('a capture that leaves `ashtwin:unsynced`', () => {
	it('keeps the id of a capture with unsent edits through a row that does not parse and a listing without it', async () => {
		markMinted(id);
		markUnsynced(id);
		server.lies.set(id, { id, title: 7 });
		await notes.load();
		expect(notes.unreadable(id)).toBe(true);
		server.lies.delete(id);
		await notes.load();
		expect(isMinted(id) || unsyncedIds().includes(id)).toBe(true);
		expect(await deviceUnsent()).toBe(true);
	});

	it('keeps the minted mark of a capture whose row in a delta does not parse', async () => {
		await notes.load();
		const unfollow = notes.follow();
		markMinted(id);
		server.lies.set(id, { id, title: 7 });
		server.touch(id);
		const pulled = new Promise<void>((done) => {
			const stop = notes.onRows(() => {
				stop();
				done();
			});
		});
		flags.moved?.(server.cursor);
		await pulled;
		unfollow();
		expect(notes.unreadable(id)).toBe(true);
		expect(isMinted(id)).toBe(true);
	});

	it('keeps the minted mark of a capture whose fetched row does not parse', async () => {
		markMinted(id);
		server.lies.set(id, { id, title: 7 });
		expect(await notes.refetch(id)).toBeNull();
		expect(notes.unreadable(id)).toBe(true);
		expect(isMinted(id)).toBe(true);
	});
});

describe('a note with unsent edits that another device deletes', () => {
	it('keeps the text of its doc as a private draft, and then the id leaves the list of unsent docs', async () => {
		server.put(plainRow(id, { title: 'Tides', body: 'low tide' }));
		await notes.load();
		await stored(id, 'low tide, and herons', 'Tides');
		markUnsynced(id);
		const empty = newNoteId();
		markUnsynced(empty);
		server.delete(id);
		await notes.load();
		const drafts = () => notes.all.filter((n) => n.id !== id);
		await vi.waitFor(() => expect(drafts()).toHaveLength(1));
		const draft = drafts()[0]!;
		expect(draft).toMatchObject({ body: 'Tides\nlow tide, and herons', private: true });
		const asks = new URL(FakeSocket.of(draft.id)!.url).searchParams;
		expect([asks.get('create'), asks.get('private')]).toEqual(['1', '1']);
		// The draft's row comes before the keep records it and shows the notice.
		await vi.waitFor(() =>
			expect(notice.text).toBe(
				'Tides was deleted before your offline edit arrived. Your edit was saved as a private draft.'
			)
		);
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
		expect(unsyncedIds()).not.toContain(empty);
		expect(await deviceUnsent()).toBe(true);
	});
});
