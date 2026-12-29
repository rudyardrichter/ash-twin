// The fakes respond after 1 ms. With a fake that responds in the task of the
// request, a transport that retries at once would hang the page instead of
// failing its spec.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchUpdates } from 'y-indexeddb';
import * as Y from 'yjs';

import { ApiError, Unanswered } from '$lib/api/client';

import {
	bodyOf,
	FakeKeys,
	FakeLog,
	logDoc,
	sealSnapshot,
	sealUpdate,
	tab,
	userKey,
	type Call,
	type Tab,
	type TabStart
} from './log-testing';
import { PACE, type LogApi, type UserKey } from './log-transport';
import { readMark, readRepair } from './mark';
import { newNoteId } from './minted';
import { forgetUnsynced, isUnsynced } from './unsynced';

const WAS = { ...PACE };
let id = '';
let log: FakeLog;
let key: UserKey;
let keys: FakeKeys;
let tabs: Tab[] = [];
let kept = 0;
/** Reads of the key that a transport encrypts with. */
let reads = 0;

const isPost = (c: Call): c is Extract<Call, { kind: 'post' }> => c.kind === 'post';
const snapshots = () => log.posts.filter((p) => 'through' in p);
const updates = () => log.posts.filter((p) => !('through' in p));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const slow = (api: LogApi): LogApi => ({
	pull: async (...args) => {
		await pause(1);
		return api.pull(...args);
	},
	post: async (...args) => {
		await pause(1);
		return api.post(...args);
	}
});

function open(start: Partial<TabStart> = {}): Tab {
	const keep = () => {
		kept++;
		return () => void kept--;
	};
	const t = tab({ id, db: `ashtwin:test:phases:${id}`, log: slow(log), keys, keep, ...start });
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

async function seed(body = 'tide'): Promise<Y.Doc> {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, body);
	log.postNow(id, { ...(await sealSnapshot(key, id, -1, doc)), create: true });
	return doc;
}

const serverBody = async () => bodyOf(await logDoc(log, keys, id));

/** The doc is only open for the snapshot that the transport owes, once the id
    has left the list of unsent docs. */
async function owesSnapshot(): Promise<Tab> {
	await seed('tide');
	const a = open();
	await synced(a);
	PACE.snapshot = 10_000;
	a.content.insert(0, 'low ');
	await delivered(a);
	await vi.waitFor(() => {
		expect(isUnsynced(id)).toBe(false);
		expect(kept).toBe(1);
	});
	return a;
}

async function tooLarge(a: Tab): Promise<void> {
	log.blobMax = 2_000;
	a.content.insert(0, 'x'.repeat(4_000));
	await vi.waitFor(() => expect(a.notices).toEqual(['large']));
}

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	log = new FakeLog();
	key = await userKey();
	keys = new FakeKeys(key);
	log.newest = key.id;
	kept = 0;
	reads = 0;
	keys.current = async () => {
		reads++;
		const now = keys.now;
		await pause(1);
		return now;
	};
});

afterEach(async () => {
	for (const t of tabs) await t.close();
	tabs = [];
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

describe('a transport that is paused', () => {
	it("doesn't make a request until the sign-in", async () => {
		await seed();
		const a = open();
		await synced(a);
		let lost = true;
		log.before = () => {
			if (lost) throw new ApiError(401, 'unauthorized');
		};
		a.content.insert(0, 'signed ');
		await vi.waitFor(() => expect(log.posts.length).toBe(1));
		const calls = log.calls.length;
		await pause(60);
		expect(log.calls.length).toBe(calls);
		lost = false;
		a.transport.resume();
		await vi.waitFor(async () => expect(await serverBody()).toBe('signed tide'));
	});
});

describe('a transport that stopped', () => {
	it('is not delivered, with nothing in its queue', async () => {
		await seed();
		const a = open();
		await delivered(a);
		log.row(id).encrypted = false;
		a.transport.row(log.row(id).last + 1);
		await vi.waitFor(() => expect(a.stops).toEqual(['plain']));
		expect(a.transport.delivered).toBe(false);
	});

	it("doesn't make a request after a pause and a sign-in", async () => {
		const a = open();
		await vi.waitFor(() => expect(a.stops).toEqual(['gone']));
		const calls = log.calls.length;
		a.transport.pause();
		a.transport.resume();
		a.content.insert(0, 'nowhere');
		await pause(60);
		expect(log.calls.length).toBe(calls);
		expect(a.stops).toEqual(['gone']);
	});

	it('does not tell the entry of a mark that is stored after the stop', async () => {
		const theirs = await seed();
		PACE.snapshot = 10_000;
		// This fake responds in the task of the request, so the 423 arrives
		// before IndexedDB has stored the push's mark.
		const a = open({ log });
		await synced(a);
		await vi.waitFor(() => expect(a.marks).toBe(1));
		// The response to the push is two past the last seq, so a pull follows at once.
		const before = Y.encodeStateVector(theirs);
		theirs.getText('content').insert(4, ' pools');
		log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(theirs, before)));
		log.before = (call) => {
			if (call.kind === 'pull') log.row(id).encrypted = false;
		};
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(a.stops).toEqual(['plain']));
		await vi.waitFor(async () => expect(await readMark(a.idb)).toBe(2));
		await pause(10);
		expect(a.marks).toBe(1);
	});
});

describe('a transport that is destroyed', () => {
	it('is not delivered, with nothing in its queue', async () => {
		await seed();
		const a = open();
		await delivered(a);
		a.transport.destroy();
		expect(a.transport.delivered).toBe(false);
	});

	it("doesn't make a request after a pause and a sign-in", async () => {
		await seed();
		const a = open();
		await synced(a);
		a.content.insert(0, 'queued ');
		a.transport.destroy();
		const calls = log.calls.length;
		a.transport.pause();
		a.transport.resume();
		await pause(60);
		expect(log.calls.length).toBe(calls);
	});

	it('is still destroyed when a create that was on its way gets a 410', async () => {
		log.tombstones.add(id);
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		log.before = (call) => (isPost(call) ? gate : undefined);
		const a = open({ minted: () => true });
		await synced(a);
		a.content.insert(0, 'deleted elsewhere');
		await vi.waitFor(() => expect(log.posts.length).toBe(1));
		await stored(a);
		a.transport.destroy();
		release();
		await vi.waitFor(() => expect(a.stops).toEqual(['deleted']));
		// A transport that is only stopped puts its id back in the list of unsent docs.
		forgetUnsynced(id);
		a.transport.listChanged();
		expect(isUnsynced(id)).toBe(false);
	});
});

describe('a transport that posts nothing more in this page load', () => {
	it('is not delivered after a pull that the server refused, with nothing in its queue', async () => {
		await seed();
		const a = open();
		await delivered(a);
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		log.before = (call) => {
			if (call.kind === 'pull') throw new ApiError(400, 'bad request');
		};
		a.transport.row(log.row(id).last + 1);
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		error.mockRestore();
		expect(a.transport.delivered).toBe(false);
	});

	it('posts nothing when the device can send again', async () => {
		await seed('tide');
		const a = open();
		await synced(a);
		await tooLarge(a);
		log.blobMax = 8 << 20;
		const posts = log.posts.length;
		const pulls = log.pulls.length;
		a.transport.sends();
		await vi.waitFor(() => expect(log.pulls.length).toBe(pulls + 1));
		await pause(80);
		expect(log.posts.length).toBe(posts);
		expect(a.transport.delivered).toBe(false);
	});

	it('ends a repair, and records the row’s seq', async () => {
		await seed('tide');
		const a = open({ seq: 0 });
		await synced(a);
		await tooLarge(a);
		expect(await a.transport.repair(7)).toBe(true);
		expect(await readRepair(a.idb)).toBe(7);
	});

	it('does not keep the doc open for a snapshot', async () => {
		const a = await owesSnapshot();
		await tooLarge(a);
		await vi.waitFor(() => expect(kept).toBe(0));
	});
});

describe('a device that cannot send', () => {
	it('reads its key once for a push, and not again until it can send', async () => {
		await seed();
		const a = open();
		await synced(a);
		const before = reads;
		keys.now = null;
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(reads).toBe(before + 1));
		await pause(60);
		expect(reads).toBe(before + 1);
		expect(log.posts).toEqual([]);
	});

	it('reads its key once for a create, and not again until it can send', async () => {
		const a = open({ minted: () => true });
		await synced(a);
		const before = reads;
		keys.now = null;
		a.content.insert(0, 'made here');
		await vi.waitFor(() => expect(reads).toBe(before + 1));
		await pause(60);
		expect(reads).toBe(before + 1);
		expect(log.posts).toEqual([]);
	});

	it('ends a repair for now, records nothing, and uploads the snapshot when it can send', async () => {
		await seed('tide');
		const a = open({ seq: 0 });
		await synced(a);
		keys.now = null;
		expect(await a.transport.repair(7)).toBe(false);
		expect(await readRepair(a.idb)).toBeNull();
		expect(log.posts).toEqual([]);
		keys.now = key;
		a.transport.sends();
		await vi.waitFor(() => expect(snapshots().length).toBe(1));
	});

	it('does not keep the doc open for a snapshot, and keeps it again when it can send', async () => {
		const a = await owesSnapshot();
		keys.now = null;
		a.content.insert(0, 'very ');
		await vi.waitFor(() => expect(kept).toBe(0));
		keys.now = key;
		a.transport.sends();
		await vi.waitFor(async () => expect(await serverBody()).toBe('very low tide'));
		await vi.waitFor(() => {
			expect(isUnsynced(id)).toBe(false);
			expect(kept).toBe(1);
		});
	});
});

describe("a resync that doesn't make a comparison", () => {
	it('queues what IndexedDB loads, also after the device can send again in the middle of it', async () => {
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
		let asked = 0;
		keys.get = async (keyId) => {
			asked++;
			await held;
			return get(keyId);
		};
		a.transport.sends();
		// The resync's pull has its response, and the transport is waiting for
		// its entry's key.
		await vi.waitFor(() => expect(asked).toBe(1));
		a.transport.sends();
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

describe('a first pull that fails', () => {
	it('waits before it pulls again, after a first pull that got a status with no rule', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		PACE.backoff = [10_000];
		log.before = (call) => {
			if (call.kind === 'pull') throw new ApiError(400, 'bad request');
		};
		const a = open();
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		await pause(100);
		const pulls = log.pulls.length;
		// The next pull gets a 404, which stops the transport.
		log.before = null;
		a.transport.retry();
		await vi.waitFor(() => expect(a.stops).toEqual(['gone']));
		error.mockRestore();
		expect(pulls).toBe(1);
	});

	it('waits before it pulls again, after a first pull that answered reset', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		PACE.backoff = [10_000];
		await seed();
		let resets = true;
		const a = open({
			log: slow({
				pull: async (...args) => {
					const answer = await log.pull(...args);
					return resets ? { reset: true } : answer;
				},
				post: log.post.bind(log)
			})
		});
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		await pause(100);
		const pulls = log.pulls.length;
		resets = false;
		a.transport.retry();
		await synced(a);
		error.mockRestore();
		expect(pulls).toBe(1);
	});

	it('waits before it pulls again, after a read of a key that rejects in a first pull', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		PACE.backoff = [10_000];
		await seed();
		const get = keys.get;
		keys.get = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));
		const a = open();
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		await pause(100);
		const pulls = log.pulls.length;
		keys.get = get;
		a.transport.retry();
		await synced(a);
		error.mockRestore();
		expect(pulls).toBe(1);
	});

	it('pulls again when the wait ends, and posts what was typed during the wait', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		PACE.backoff = [300];
		await seed('');
		let refused = false;
		log.before = (call) => {
			if (call.kind === 'pull' && !refused) {
				refused = true;
				throw new ApiError(400, 'bad request');
			}
		};
		const a = open();
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		a.content.insert(0, 'typed in the wait');
		expect(log.pulls.length).toBe(1);
		await synced(a);
		await vi.waitFor(async () => expect(await serverBody()).toBe('typed in the wait'));
		error.mockRestore();
	});

	it('posts its create when the device can send again, after a first pull that got a status with no rule as the id was minted', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		PACE.backoff = [10_000];
		let minted = false;
		log.before = (call) => {
			if (call.kind !== 'pull') return;
			// A stored tag write can put the id back in the list of minted ids.
			minted = true;
			throw new ApiError(400, 'bad request');
		};
		const a = open({ minted: () => minted });
		a.content.insert(0, 'made here');
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		log.before = null;
		error.mockRestore();
		const before = reads;
		keys.now = null;
		a.transport.retry();
		await vi.waitFor(() => expect(reads).toBe(before + 1));
		await synced(a);
		keys.now = key;
		a.transport.sends();
		await vi.waitFor(() => expect(log.posts.length).toBe(1));
	});
});

describe('not fixed yet', () => {
	it.fails('answers a caller of pulled() when a resync takes the pull that was owed', async () => {
		await seed();
		const a = open();
		await synced(a);
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		log.before = (call) => (isPost(call) ? gate : undefined);
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(log.posts.length).toBe(1));
		let answer: boolean | null = null;
		void a.transport.pulled().then((ok) => (answer = ok));
		a.transport.sends();
		release();
		await vi.waitFor(() => expect(answer).not.toBeNull());
	});

	it.fails('posts typing with `edit` when the create was on its way as it was typed', async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		log.before = (call) => (isPost(call) && 'through' in call.post ? gate : undefined);
		const a = open({ minted: () => !log.rows.has(id) });
		await synced(a);
		a.content.insert(0, 'made here');
		await vi.waitFor(() => expect(log.posts.length).toBe(1));
		a.content.insert(0, 'typed while the create was on its way ');
		release();
		await vi.waitFor(() => expect(updates().length).toBe(1));
		expect(updates()[0]).toMatchObject({ edit: true });
	});
});
