// Two tabs of one device on one encrypted note. They share one IndexedDB
// database and one list of unsent docs, and no channel sends one tab's typing
// to the other. A `storage` event doesn't fire in the window that wrote, so a
// spec calls `listChanged` where a second tab would get the event.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { Unanswered } from '$lib/api/client';

import {
	bodyOf,
	FakeKeys,
	FakeLog,
	logDoc,
	sealSnapshot,
	tab,
	userKey,
	type Tab
} from './log-testing';
import { PACE, type LogApi } from './log-transport';
import { newNoteId } from './minted';
import { forgetUnsynced, isUnsynced, onUnsyncedChange } from './unsynced';

const WAS = { ...PACE };
let id = '';
let log: FakeLog;
let keys: FakeKeys;
let tabs: Tab[] = [];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const delivered = (t: Tab) => vi.waitFor(() => expect(t.transport.delivered).toBe(true));
const serverBody = async () => bodyOf(await logDoc(log, keys, id));

const mute = (): LogApi => ({
	pull: (...args) => log.pull(...args),
	post: () => Promise.reject(new Unanswered('offline'))
});

async function open(api: LogApi = log): Promise<Tab> {
	const t = tab({ id, db: `ashtwin:test:tabs:${id}`, log: api, keys });
	tabs.push(t);
	await vi.waitFor(() => expect(t.synced).toBe(1));
	return t;
}

async function stored(t: Tab): Promise<void> {
	await new Promise<void>((resolve) => {
		const txn = t.idb.db!.transaction('updates', 'readonly');
		txn.oncomplete = () => resolve();
	});
}

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 10_000, backoff: [15], leave: 30, quiet: 20 });
	log = new FakeLog();
	const key = await userKey();
	keys = new FakeKeys(key);
	log.newest = key.id;
	const doc = new Y.Doc();
	doc.getText('content').insert(0, 'tide');
	log.postNow(id, { ...(await sealSnapshot(key, id, -1, doc)), create: true });
});

afterEach(async () => {
	for (const t of tabs) await t.close();
	tabs = [];
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

describe('two tabs on one encrypted note', () => {
	it('pushes the typing of a tab that closed, before the id leaves the list', async () => {
		const a = await open(mute());
		const b = await open();
		a.content.insert(4, ' from a tab that closes');
		await stored(a);
		await a.close();
		tabs = [b];
		expect(isUnsynced(id)).toBe(true);
		let listed: boolean | null = null;
		log.before = (call) => {
			if (call.kind === 'post') listed = isUnsynced(id);
		};
		b.transport.listChanged();
		await vi.waitFor(async () => expect(await serverBody()).toBe('tide from a tab that closes'));
		expect(listed).toBe(true);
		expect(bodyOf(b.doc)).toBe('tide from a tab that closes');
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('leaves that typing to the tab that made it while that tab sends', async () => {
		// Longer than the tab that typed needs under the load of the whole suite.
		PACE.leave = 400;
		const a = await open();
		const b = await open();
		a.content.insert(4, ' sent by its own tab');
		b.transport.listChanged();
		await delivered(a);
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		await pause(450);
		expect(log.posts.length).toBe(1);
	});

	it('puts the id back when another tab removes it from under unsent typing', async () => {
		const a = await open(mute());
		a.content.insert(4, ' unsent');
		await stored(a);
		forgetUnsynced(id);
		a.transport.listChanged();
		expect(isUnsynced(id)).toBe(true);
	});

	it('puts the id back at an edit that comes after another tab removed it', async () => {
		const a = await open(mute());
		a.content.insert(4, ' one');
		await stored(a);
		// The tab doesn't get a `listChanged` for the removal.
		forgetUnsynced(id);
		a.content.insert(4, ' two');
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(true));
	});

	it('does not put the id back at a storage event when its own doc is delivered', async () => {
		const a = await open();
		a.content.insert(4, ' sent');
		await delivered(a);
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		a.transport.listChanged();
		await pause(60);
		expect(isUnsynced(id)).toBe(false);
	});

	it('puts the id back when a write of another tab comes in as the id leaves', async () => {
		const b = await open();
		// A tab that writes into the database and closes before it lists the id.
		const writer = new Y.Doc();
		const writerDb = new IndexeddbPersistence(`ashtwin:test:tabs:${id}`, writer);
		await writerDb.whenSynced;
		b.content.insert(0, 'low ');
		let wrote = false;
		const stop = onUnsyncedChange(() => {
			if (wrote || isUnsynced(id)) return;
			wrote = true;
			writer.getText('content').insert(writer.getText('content').length, ' late');
		});
		await vi.waitFor(async () => expect(await serverBody()).toBe('low tide late'));
		stop();
		expect(wrote).toBe(true);
		expect(bodyOf(b.doc)).toBe('low tide late');
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		await writerDb.destroy();
		writer.destroy();
	});
});
