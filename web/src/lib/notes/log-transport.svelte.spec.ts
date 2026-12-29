// Browser mode: real IndexedDB and WebCrypto under the log transport, and a
// fake server with the rules of core/src/encrypted.rs.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchUpdates } from 'y-indexeddb';
import * as Y from 'yjs';

import { base64 } from '$lib/api/base64';
import { ApiError, Unanswered, type LogPost } from '$lib/api/client';
import { encrypt, noteKey } from '$lib/keys/aead';
import type { Bytes } from '$lib/keys/encode';

import {
	bodyOf,
	FakeKeys,
	FakeLog,
	logDoc,
	logHead,
	sealSnapshot,
	sealUpdate,
	tab,
	userKey,
	type Call,
	type Tab,
	type TabStart
} from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { readMark, readRepair } from './mark';
import { newNoteId } from './minted';
import { forgetUnsynced, isUnsynced, markUnsynced } from './unsynced';

const aead = vi.hoisted(() => ({ wrongState: false }));

vi.mock('$lib/keys/aead', async (importOriginal) => {
	const m = await importOriginal<typeof import('$lib/keys/aead')>();
	return {
		...m,
		// A state that decrypts to other bytes than the device encrypted.
		decrypt: async (...args: Parameters<typeof m.decrypt>) => {
			const plain = await m.decrypt(...args);
			if (plain && aead.wrongState && args[1].kind === 'state') plain[0]! ^= 1;
			return plain;
		}
	};
});

const WAS = { ...PACE };
let id = '';
let log: FakeLog;
let key: UserKey;
let keys: FakeKeys;
let tabs: Tab[] = [];

const db = (name = 'a') => `ashtwin:test:log:${id}:${name}`;
const isPost = (c: Call): c is Extract<Call, { kind: 'post' }> => c.kind === 'post';
const snapshots = () => log.posts.filter((p) => 'through' in p);
const updates = () => log.posts.filter((p) => !('through' in p));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function open(start: Partial<TabStart> = {}): Tab {
	const t = tab({ id, db: db(), log, keys, ...start });
	tabs.push(t);
	return t;
}

const synced = (t: Tab) => vi.waitFor(() => expect(t.synced).toBe(1));
const delivered = (t: Tab) => vi.waitFor(() => expect(t.transport.delivered).toBe(true));

/** Resolves once y-indexeddb has stored what the doc made before the call. */
async function stored(t: Tab): Promise<void> {
	await t.idb.whenSynced;
	await new Promise<void>((resolve) => {
		const txn = t.idb.db!.transaction('updates', 'readonly');
		txn.oncomplete = () => resolve();
	});
}

/** The note on the server, with `body`, as another device made it. */
async function seed(body = 'tide'): Promise<Y.Doc> {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, body);
	log.postNow(id, { ...(await sealSnapshot(key, id, -1, doc)), create: true });
	return doc;
}

/** Another device types into `doc` and posts the update. */
async function other(doc: Y.Doc, typed: string, by = key): Promise<void> {
	const before = Y.encodeStateVector(doc);
	doc.getText('content').insert(doc.getText('content').length, typed);
	log.postNow(id, await sealUpdate(by, id, Y.encodeStateAsUpdate(doc, before)));
}

const serverBody = async () => bodyOf(await logDoc(log, keys, id));

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	log = new FakeLog();
	key = await userKey();
	keys = new FakeKeys(key);
	log.newest = key.id;
	aead.wrongState = false;
});

afterEach(async () => {
	for (const t of tabs) await t.close();
	tabs = [];
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

describe('two devices', () => {
	it('converge through push and pull, with typing on both', async () => {
		await seed('tide');
		const a = open({ db: db('a') });
		const b = open({ db: db('b') });
		await synced(a);
		await synced(b);
		expect(bodyOf(a.doc)).toBe('tide');
		a.content.insert(4, ' rises');
		b.content.insert(0, 'the ');
		await delivered(a);
		await delivered(b);
		// The store's row of the note has the log's last seq.
		a.transport.row(log.row(id).last);
		b.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('the tide rises'));
		await vi.waitFor(() => expect(bodyOf(b.doc)).toBe('the tide rises'));
		expect(log.row(id).edits).toBeGreaterThan(0);
	});

	it('a doc that only reads shows another device’s typing and posts nothing', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		await other(theirs, ' pools');
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('tide pools'));
		await pause(80);
		expect(log.posts).toEqual([]);
	});

	it('pulls for a row with another seq, above or below the last that the server told', async () => {
		await seed();
		const a = open();
		await synced(a);
		const told = log.row(id).last;
		const before = log.pulls.length;
		a.transport.row(told);
		await pause(30);
		expect(log.pulls.length).toBe(before);
		a.transport.row(told + 1);
		await vi.waitFor(() => expect(log.pulls.length).toBe(before + 1));
		a.transport.row(told - 1);
		await vi.waitFor(() => expect(log.pulls.length).toBe(before + 2));
	});
});

describe('typing that a page left unsent', () => {
	async function dies(): Promise<void> {
		await seed('tide');
		const a = open();
		await synced(a);
		log.before = (call) => {
			if (isPost(call)) throw new Unanswered('offline');
		};
		a.content.insert(4, ' unsent');
		await stored(a);
		await a.close();
		tabs = [];
		log.before = null;
	}

	it('is pushed by the next open, which starts before the IndexedDB load ends', async () => {
		await dies();
		expect(isUnsynced(id)).toBe(true);
		const again = open();
		expect(again.doc.store.clients.size).toBe(0);
		await vi.waitFor(async () => expect(await serverBody()).toBe('tide unsent'));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('is pushed with the id out of the list of unsent docs', async () => {
		await dies();
		forgetUnsynced(id);
		const again = open();
		await vi.waitFor(async () => expect(await serverBody()).toBe('tide unsent'));
		await delivered(again);
		// A resync's update isn't the person's typing.
		expect(updates().at(-1)).toMatchObject({ edit: false });
	});

	it('puts the id in the list of unsent docs when a resync finds it', async () => {
		await dies();
		forgetUnsynced(id);
		log.before = (call) => {
			if (isPost(call)) throw new Unanswered('offline');
		};
		const again = open();
		await synced(again);
		expect(isUnsynced(id)).toBe(true);
		expect(again.transport.delivered).toBe(false);
	});

	it('stays listed while a doc opened offline has not finished a resync', async () => {
		await dies();
		log.before = () => {
			throw new Unanswered('offline');
		};
		const again = open();
		await vi.waitFor(() => expect(again.transport.connected).toBe(false));
		await pause(60);
		expect(isUnsynced(id)).toBe(true);
		expect(again.transport.delivered).toBe(false);
		expect(again.transport.synced).toBe(false);
		log.before = null;
		again.transport.retry();
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		expect(again.transport.connected).toBe(true);
	});

	it('posts nothing for a doc whose log has all that IndexedDB loads', async () => {
		await seed('tide');
		const a = open();
		await synced(a);
		await stored(a);
		await a.close();
		tabs = [];
		markUnsynced(id);
		const again = open();
		await delivered(again);
		expect(log.posts).toEqual([]);
		// A doc whose resync posted nothing leaves the list.
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('is pushed when another tab stored it while a resync of an empty doc applied the log', async () => {
		await seed('');
		const a = open();
		await delivered(a);
		const closes = open({
			log: { pull: log.pull.bind(log), post: () => Promise.reject(new Unanswered('offline')) }
		});
		await synced(closes);
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const get = keys.get;
		keys.get = async (keyId) => {
			await held;
			return get(keyId);
		};
		const pulls = log.pulls.length;
		a.transport.sends();
		await vi.waitFor(() => expect(log.pulls.length).toBe(pulls + 1));
		closes.content.insert(0, 'typed');
		await stored(closes);
		await fetchUpdates(a.idb);
		expect(bodyOf(a.doc)).toBe('typed');
		await closes.close();
		tabs = [a];
		keys.get = get;
		release();
		await vi.waitFor(async () => expect(await serverBody()).toBe('typed'));
	});
});

describe('the cursor', () => {
	it('pulls before a snapshot when the answer is two past the last seq', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		await other(theirs, ' pools');
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		const calls = log.calls.slice(log.calls.findIndex(isPost));
		// The pull that the response starts, and then the pull of the snapshot's try.
		expect(calls.map((c) => c.kind)).toEqual(['post', 'pull', 'pull', 'post']);
		expect(await serverBody()).toBe('low tide pools');
		expect(log.row(id).entries.length).toBe(1);
	});

	it('gets the entry that a restore gave the number of this device’s last entry', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		const cursor = a.transport.cursor;
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		// The pull of the snapshot's first try waits for the restore.
		log.before = (call) => (call.kind === 'pull' && call.after >= 0 ? gate : undefined);
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(updates().length).toBe(1));
		expect(a.transport.cursor).toBe(cursor);
		log.restore(id, cursor);
		await other(theirs, ' pools');
		expect(log.row(id).last).toBe(cursor + 1);
		release();
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		expect(bodyOf(a.doc)).toBe('low tide pools');
		expect(await serverBody()).toBe('low tide pools');
		// The device's snapshot is then the whole log.
		const at = log.row(id).last;
		expect(a.transport.cursor).toBe(at);
		expect(await a.transport.pulled()).toBe(true);
		expect(log.pulls.at(-1)).toMatchObject({ after: at, tag: log.row(id).entries[0]!.tag });
	});

	it('resyncs after a reset, and only uploads a snapshot after that', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		await other(theirs, ' pools');
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('tide pools'));
		// The server lost the other device's entry, and reuses its seq.
		log.restore(id, a.transport.cursor - 1);
		const from = log.calls.length;
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		const after = log.calls.slice(from);
		const whole = after.findIndex((c) => c.kind === 'pull' && c.after === -1);
		const snapshot = after.findIndex((c) => isPost(c) && 'through' in c.post);
		expect(whole).toBeGreaterThan(0);
		expect(snapshot).toBeGreaterThan(whole);
		expect(await serverBody()).toBe('low tide pools');
	});

	it('pushes what the doc has and another device’s snapshot lacks', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		PACE.snapshot = 10_000;
		a.content.insert(0, 'low ');
		await delivered(a);
		// A device that didn't pull that update replaces the log.
		log.postNow(id, await sealSnapshot(key, id, log.row(id).last, theirs));
		expect(await serverBody()).toBe('tide');
		a.transport.row(log.row(id).last);
		await vi.waitFor(async () => expect(await serverBody()).toBe('low tide'));
	});
});

describe('the list of unsent docs', () => {
	it('keeps the id after a push that gets a 423', async () => {
		await seed();
		const a = open();
		await synced(a);
		log.row(id).encrypted = false;
		a.content.insert(0, 'kept ');
		await vi.waitFor(() => expect(a.stops).toEqual(['plain']));
		expect(isUnsynced(id)).toBe(true);
		expect(a.transport.delivered).toBe(false);
		expect(bodyOf(a.doc)).toBe('kept tide');
		const calls = log.calls.length;
		a.content.insert(0, 'more ');
		await pause(60);
		expect(log.calls.length).toBe(calls);
	});

	it('keeps the id when a transport is destroyed with a queue', async () => {
		await seed();
		const a = open();
		await synced(a);
		a.content.insert(0, 'queued ');
		a.transport.destroy();
		await pause(60);
		expect(isUnsynced(id)).toBe(true);
		expect(updates()).toEqual([]);
	});

	it('lets the id go when every push got a 200, with a snapshot still owed', async () => {
		await seed();
		const a = open();
		await synced(a);
		PACE.snapshot = 10_000;
		a.content.insert(0, 'sent ');
		expect(isUnsynced(id)).toBe(true);
		await delivered(a);
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		expect(snapshots()).toEqual([]);
	});
});

describe('a device that cannot send', () => {
	it('posts again under the newest user key after a 409 with a key', async () => {
		await seed();
		const a = open();
		await synced(a);
		const newer = await userKey();
		log.newest = newer.id;
		keys.onRead = () => {
			keys.add(newer);
			keys.now = newer;
		};
		a.content.insert(0, 'rekeyed ');
		await vi.waitFor(() => expect(updates().length).toBe(2));
		expect(keys.reads).toBe(1);
		await delivered(a);
		expect(await serverBody()).toBe('rekeyed tide');
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('keeps the id listed until the post under the newest key got a 200', async () => {
		await seed();
		const a = open();
		await synced(a);
		log.newest = (await userKey()).id;
		a.content.insert(0, 'waits ');
		await vi.waitFor(() => expect(keys.reads).toBeGreaterThan(0));
		await pause(60);
		expect(isUnsynced(id)).toBe(true);
		expect(a.transport.delivered).toBe(false);
	});

	it('posts nothing and uploads no snapshot, still pulls, and resyncs when it can send', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		keys.now = null;
		a.content.insert(0, 'low ');
		await pause(80);
		expect(log.posts).toEqual([]);
		expect(isUnsynced(id)).toBe(true);
		await other(theirs, ' pools');
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('low tide pools'));
		expect(log.posts).toEqual([]);
		keys.now = key;
		const from = log.calls.length;
		a.transport.sends();
		await vi.waitFor(async () => expect(await serverBody()).toBe('low tide pools'));
		expect(log.calls[from]).toMatchObject({ kind: 'pull', after: -1 });
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
	});
});

describe('a hole', () => {
	async function typesAndWaits(a: Tab): Promise<void> {
		a.content.insert(0, 'mine ');
		await delivered(a);
		await pause(120);
	}

	it('from a missing update gets one resync, a notice, and no snapshot', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		theirs.getText('content').insert(4, ' lost');
		const before = Y.encodeStateVector(theirs);
		theirs.getText('content').insert(9, ' kept');
		log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(theirs, before)));
		const from = log.pulls.length;
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(a.transport.hole).toBe(true));
		expect(log.pulls.slice(from).filter((p) => p.after === -1).length).toBe(1);
		expect(a.notices).toContain('hole');
		await typesAndWaits(a);
		expect(snapshots()).toEqual([]);
		expect(updates().length).toBe(1);
	});

	it('from an entry under a user key that the device does not have', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		const newer = await userKey();
		log.newest = newer.id;
		await other(theirs, ' pools', newer);
		log.newest = key.id;
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(a.transport.hole).toBe(true));
		expect(keys.reads).toBe(1);
		expect(bodyOf(a.doc)).toBe('tide');
		await typesAndWaits(a);
		expect(snapshots()).toEqual([]);
		// With the key, a resync reads the entry.
		keys.add(newer);
		a.transport.sends();
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('mine tide pools'));
		await vi.waitFor(() => expect(a.transport.hole).toBe(false));
	});

	it('is not an entry whose key the device asked for and got no answer', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		const newer = await userKey();
		log.newest = newer.id;
		await other(theirs, ' pools', newer);
		log.newest = key.id;
		let answers = false;
		keys.onRead = () => {
			if (answers) keys.add(newer);
			return answers;
		};
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(keys.reads).toBeGreaterThan(1));
		expect(a.transport.hole).toBe(false);
		expect(a.notices).toEqual([]);
		answers = true;
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('tide pools'));
		expect(a.transport.hole).toBe(false);
	});

	it('from an entry that decrypts and does not apply', async () => {
		await seed('tide');
		const a = open();
		await synced(a);
		// Five groups of structs, and then the bytes end.
		const junk = Uint8Array.of(5) as Bytes;
		const what = { kind: 'update', note: id } as const;
		const blob = await encrypt(await noteKey(key.key, id), key.id, what, junk);
		log.postNow(id, { blob: base64(blob), edit: true });
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(a.transport.hole).toBe(true));
		await typesAndWaits(a);
		expect(snapshots()).toEqual([]);
	});

	async function forged(): Promise<LogPost> {
		const doc = new Y.Doc();
		doc.getText('content').insert(0, 'forged');
		const post = await sealUpdate(key, id, Y.encodeStateAsUpdate(doc));
		const bytes = Uint8Array.from(atob(post.blob), (c) => c.charCodeAt(0));
		bytes[bytes.length - 1]! ^= 1;
		return { blob: base64(bytes), edit: true };
	}

	it('is not an update whose tag fails under a key that the device has', async () => {
		await seed('tide');
		const a = open();
		await synced(a);
		log.postNow(id, await forged());
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(a.transport.cursor).toBe(log.row(id).last));
		expect(a.transport.hole).toBe(false);
		a.content.insert(0, 'mine ');
		// The next snapshot replaces the entry that no device can read.
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		expect(log.row(id).entries.length).toBe(1);
	});

	it('is such an update on a device whose known-answer test failed', async () => {
		await seed('tide');
		keys.isBroken = true;
		const a = open();
		await synced(a);
		log.postNow(id, await forged());
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(a.transport.hole).toBe(true));
	});
});

describe('a request that fails', () => {
	it('posts a resync’s update again from the queue', async () => {
		await seed('tide');
		const first = open();
		await synced(first);
		log.before = (call) => {
			if (isPost(call)) throw new Unanswered('offline');
		};
		first.content.insert(4, ' unsent');
		await stored(first);
		await first.close();
		tabs = [];
		const from = log.posts.length;
		let down = true;
		log.before = (call) => {
			if (isPost(call) && down) throw new ApiError(500, 'internal');
		};
		const a = open();
		await vi.waitFor(() => expect(log.posts.length - from).toBeGreaterThanOrEqual(2));
		expect(isUnsynced(id)).toBe(true);
		expect(a.transport.delivered).toBe(false);
		down = false;
		await vi.waitFor(async () => expect(await serverBody()).toBe('tide unsent'));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('posts a create again', async () => {
		let down = true;
		log.before = (call) => {
			if (isPost(call) && down) throw new Unanswered('offline');
		};
		const a = open({ minted: () => !log.rows.has(id) });
		await synced(a);
		a.content.insert(0, 'made here');
		await vi.waitFor(() => expect(log.posts.length).toBeGreaterThanOrEqual(2));
		expect(log.rows.has(id)).toBe(false);
		expect(a.transport.connected).toBe(false);
		down = false;
		await vi.waitFor(() => expect(log.rows.has(id)).toBe(true));
		expect(log.posts.at(-1)).toMatchObject({ through: -1, create: true });
		expect(await serverBody()).toBe('made here');
		await vi.waitFor(async () => expect(await readMark(a.idb)).toBe(0));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
	});

	it('does not post again in this page load after a 422', async () => {
		await seed();
		const a = open();
		await synced(a);
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		log.before = (call) => {
			if (isPost(call)) throw new ApiError(422, 'not an encrypted value');
		};
		a.content.insert(0, 'refused ');
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		log.before = null;
		a.content.insert(0, 'more ');
		await pause(80);
		expect(log.posts.length).toBe(1);
		expect(isUnsynced(id)).toBe(true);
		expect(a.transport.delivered).toBe(false);
		error.mockRestore();
	});

	it('posts again after a sign-in when a push got a 401', async () => {
		await seed();
		const a = open();
		await synced(a);
		let lost = true;
		log.before = (call) => {
			if (isPost(call) && lost) throw new ApiError(401, 'unauthorized');
		};
		a.content.insert(0, 'signed ');
		await vi.waitFor(() => expect(log.posts.length).toBe(1));
		await pause(80);
		expect(log.posts.length).toBe(1);
		lost = false;
		a.transport.resume();
		await vi.waitFor(async () => expect(await serverBody()).toBe('signed tide'));
	});

	it('pulls again after a pull that got no answer, and after a sign-in when one got a 401', async () => {
		const theirs = await seed();
		const a = open();
		await synced(a);
		await other(theirs, ' pools');
		let fails: Error | null = new Unanswered('offline');
		log.before = (call) => {
			if (isPost(call) || !fails) return;
			const err = fails;
			fails = null;
			throw err;
		};
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('tide pools'));
		await other(theirs, ' fill');
		fails = new ApiError(401, 'unauthorized');
		a.transport.row(log.row(id).last);
		await vi.waitFor(() => expect(fails).toBeNull());
		await pause(80);
		expect(bodyOf(a.doc)).toBe('tide pools');
		a.transport.resume();
		await vi.waitFor(() => expect(bodyOf(a.doc)).toBe('tide pools fill'));
	});

	it('stops at a 404 for an id that this device did not mint', async () => {
		const a = open();
		await vi.waitFor(() => expect(a.stops).toEqual(['gone']));
		a.content.insert(0, 'nowhere');
		await pause(60);
		expect(log.posts).toEqual([]);
		expect(log.pulls.length).toBe(1);
	});

	it('stops at a 410 for a create', async () => {
		log.tombstones.add(id);
		const a = open({ minted: () => true });
		await synced(a);
		a.content.insert(0, 'deleted elsewhere');
		await vi.waitFor(() => expect(a.stops).toEqual(['deleted']));
		await pause(60);
		expect(log.posts.length).toBe(1);
	});

	it('creates after a 409 with a key on a device that was removed and set up again', async () => {
		const newer = await userKey();
		log.newest = newer.id;
		keys.onRead = () => void (keys.now = null);
		const a = open({ minted: () => !log.rows.has(id) });
		await synced(a);
		a.content.insert(0, 'made here');
		await vi.waitFor(() => expect(keys.reads).toBe(1));
		await pause(60);
		expect(log.posts.length).toBe(1);
		expect(log.rows.has(id)).toBe(false);
		keys.add(newer);
		keys.now = newer;
		a.transport.sends();
		await vi.waitFor(() => expect(log.rows.has(id)).toBe(true));
		expect(await serverBody()).toBe('made here');
	});
});

describe('a snapshot', () => {
	it('pulls and posts again after a 409 with a seq', async () => {
		const theirs = await seed('tide');
		const a = open();
		await synced(a);
		let raced = false;
		log.before = async (call) => {
			if (!isPost(call) || !('through' in call.post) || raced) return;
			raced = true;
			await other(theirs, ' pools');
		};
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(snapshots().length).toBe(2));
		expect(await serverBody()).toBe('low tide pools');
		expect(log.row(id).entries.length).toBe(1);
	});

	it('is not posted when its state does not decrypt to what was encrypted', async () => {
		await seed('tide');
		const a = open({ seq: 0 });
		await synced(a);
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		aead.wrongState = true;
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
		a.content.insert(0, 'very ');
		await delivered(a);
		await pause(120);
		expect(snapshots()).toEqual([]);
		expect(error).toHaveBeenCalledTimes(1);
		// A repair can't end in a snapshot, and records the row's seq.
		expect(await a.transport.repair(7)).toBe(true);
		expect(await readRepair(a.idb)).toBe(7);
		error.mockRestore();
		// After a reload it isn't tried again, until the row has another seq.
		aead.wrongState = false;
		await a.close();
		tabs = [];
		const again = open({ seq: 0 });
		await synced(again);
		expect(await again.transport.repair(7)).toBe(true);
		expect(snapshots()).toEqual([]);
		expect(await again.transport.repair(8)).toBe(true);
		expect(snapshots().length).toBe(1);
	});

	it('has the head that the entry gives, with its image entries', async () => {
		await seed('tide');
		const images = { '0123456789abcdef0123456789abcdef': 'c2VhbGVk' };
		const a = open({
			head: (doc) => ({ title: 'Tides', titled: true, tags: ['sea'], body: bodyOf(doc), images })
		});
		await synced(a);
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		expect(await logHead(log, keys, id)).toEqual({
			title: 'Tides',
			titled: true,
			tags: ['sea'],
			body: 'low tide',
			images
		});
	});
});

describe('a post over a limit', () => {
	it('stops every post for the page load, and the next load posts what is left', async () => {
		await seed('tide');
		const a = open();
		await synced(a);
		log.blobMax = 2_000;
		a.content.insert(0, 'x'.repeat(4_000));
		await vi.waitFor(() => expect(a.notices).toEqual(['large']));
		a.content.insert(0, 'small ');
		await pause(80);
		expect(log.posts.length).toBe(1);
		expect(isUnsynced(id)).toBe(true);
		expect(a.transport.hole).toBe(false);
		a.content.delete(6, 4_000);
		await stored(a);
		await a.close();
		tabs = [];
		const again = open();
		await vi.waitFor(async () => expect(await serverBody()).toBe('small tide'));
		await vi.waitFor(() => expect(isUnsynced(id)).toBe(false));
		expect(again.notices).toEqual([]);
	});

	it('does not post a snapshot again until the doc changes', async () => {
		await seed('x'.repeat(3_000));
		const a = open();
		await synced(a);
		log.blobMax = 2_000;
		a.content.insert(0, 'a');
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		await pause(120);
		expect(snapshots().length).toBe(1);
		expect(a.notices).toEqual([]);
		expect(a.transport.delivered).toBe(true);
		a.content.insert(0, 'b');
		await vi.waitFor(() => expect(snapshots().length).toBe(2));
	});
});

describe('the mark', () => {
	it('is the row’s seq at a start, and then the highest seq applied or posted', async () => {
		await seed('tide');
		const a = open({ seq: 0 });
		await synced(a);
		expect(await readMark(a.idb)).toBe(0);
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
		await vi.waitFor(async () => expect(await readMark(a.idb)).toBe(log.row(id).last));
		await a.close();
		tabs = [];
		// After a reload, and with a row from before.
		const again = open({ seq: 0 });
		await again.idb.whenSynced;
		expect(await readMark(again.idb)).toBe(log.row(id).last);
	});

	it('is not written at a start with no row', async () => {
		const a = open();
		await vi.waitFor(() => expect(a.stops).toEqual(['gone']));
		expect(await readMark(a.idb)).toBeNull();
		expect(a.marks).toBe(0);
	});

	it('is told to the entry once it is stored, and not by a transport that is destroyed', async () => {
		await seed('tide');
		const a = open({ seq: 0 });
		await vi.waitFor(() => expect(a.marks).toBe(1));
		expect(await readMark(a.idb)).toBe(0);
		const b = open({ seq: 3 });
		b.transport.destroy();
		await vi.waitFor(async () => expect(await readMark(b.idb)).toBe(3));
		await pause(10);
		expect(b.marks).toBe(0);
	});
});
