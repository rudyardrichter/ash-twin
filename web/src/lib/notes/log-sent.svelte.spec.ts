// What the image outbox requires of the log transport: a field write is sent
// like typing but isn't an edit, and `whenSent` resolves when the server has
// it. The fakes respond after 1 ms.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { ApiError, Unanswered } from '$lib/api/client';

import {
	FakeKeys,
	FakeLog,
	logDoc,
	sealSnapshot,
	tab,
	userKey,
	type Call,
	type Tab,
	type TabStart
} from './log-testing';
import { PACE, type LogApi, type UserKey } from './log-transport';
import { newNoteId } from './minted';
import { FIELD } from './transport';
import { forgetUnsynced, isUnsynced } from './unsynced';

const WAS = { ...PACE };
const ENTRY = `image:${'5'.repeat(32)}`;

let id = '';
let log: FakeLog;
let key: UserKey;
let keys: FakeKeys;
let tabs: Tab[] = [];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const updates = () => log.posts.filter((p) => !('through' in p));
const isPost = (c: Call): boolean => c.kind === 'post';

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
	const t = tab({ id, db: `ashtwin:test:sent:${id}`, log: slow(log), keys, ...start });
	tabs.push(t);
	return t;
}

const resynced = (t: Tab) => vi.waitFor(() => expect(t.transport.resynced).toBe(true));

async function seed(body = 'tide'): Promise<void> {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, body);
	log.postNow(id, { ...(await sealSnapshot(key, id, -1, doc)), create: true });
}

const writeField = (t: Tab, value = 'c2VhbGVk') =>
	t.doc.transact(() => t.doc.getMap('meta').set(ENTRY, value), FIELD);

type Answer = boolean | 'waits';

/** What `whenSent` resolved to, or `waits` until it resolves. */
function watch(sent: Promise<boolean>): () => Answer {
	let answer: Answer = 'waits';
	void sent.then((value) => (answer = value));
	return () => answer;
}

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 10_000, backoff: [15], leave: 30, quiet: 20 });
	log = new FakeLog();
	key = await userKey();
	keys = new FakeKeys(key);
	log.newest = key.id;
});

afterEach(async () => {
	for (const t of tabs) await t.close();
	tabs = [];
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

describe('the write of an image field', () => {
	it('is pushed as typing is, with no `edit`, and lists the doc as unsent until then', async () => {
		await seed();
		const a = open();
		await resynced(a);

		writeField(a);

		expect(isUnsynced(id)).toBe(true);
		await vi.waitFor(() => expect(updates()).toHaveLength(1));
		expect(updates()[0]).toMatchObject({ edit: false });
		const server = await logDoc(log, keys, id);
		expect(server.getMap('meta').get(ENTRY)).toBe('c2VhbGVk');
	});

	it('is pushed with `edit` when the queue has typing too', async () => {
		await seed();
		const a = open();
		await resynced(a);

		a.content.insert(0, 'low ');
		writeField(a);

		await vi.waitFor(() => expect(updates()).toHaveLength(1));
		expect(updates()[0]).toMatchObject({ edit: true });
	});

	it('leaves the `edit` of the typing that comes after its push', async () => {
		await seed();
		const a = open();
		await resynced(a);
		writeField(a);
		await vi.waitFor(() => expect(updates()).toHaveLength(1));

		a.content.insert(0, 'low ');

		await vi.waitFor(() => expect(updates()).toHaveLength(2));
		expect(updates().map((p) => 'edit' in p && p.edit)).toEqual([false, true]);
	});
});

describe('whenSent', () => {
	it('is true at once after a comparison, with an empty queue', async () => {
		await seed();
		const a = open();
		await resynced(a);
		expect(await a.transport.whenSent()).toBe(true);
	});

	it('waits for the comparison of a transport that has not made one', async () => {
		await seed();
		let release!: () => void;
		log.before = () => new Promise<void>((r) => (release = r));
		const a = open();
		const sent = watch(a.transport.whenSent());
		await pause(30);
		expect(a.transport.resynced).toBe(false);
		expect(sent()).toBe('waits');

		log.before = null;
		release();

		await vi.waitFor(() => expect(sent()).toBe(true));
	});

	it('is true when the server has stored the post with the field, and not before', async () => {
		await seed();
		const a = open();
		await resynced(a);
		let release!: () => void;
		log.before = (call) => (isPost(call) ? new Promise<void>((r) => (release = r)) : undefined);

		writeField(a);
		const sent = watch(a.transport.whenSent());
		await vi.waitFor(() => expect(log.calls.filter(isPost)).toHaveLength(1));
		await pause(20);
		expect(sent()).toBe('waits');

		log.before = null;
		release();

		await vi.waitFor(() => expect(sent()).toBe(true));
		expect((await logDoc(log, keys, id)).getMap('meta').get(ENTRY)).toBe('c2VhbGVk');
	});

	it('does not wait for what the person types after the call', async () => {
		await seed();
		const a = open();
		await resynced(a);
		const held: (() => void)[] = [];
		log.before = (call) => (isPost(call) ? new Promise<void>((r) => held.push(r)) : undefined);

		writeField(a);
		const sent = watch(a.transport.whenSent());
		await vi.waitFor(() => expect(held).toHaveLength(1));
		// Typed while the post with the field is on its way.
		a.content.insert(0, 'low ');
		held[0]!();

		await vi.waitFor(() => expect(sent()).toBe(true));
		expect(a.transport.delivered).toBe(false);
		log.before = null;
		for (const release of held.slice(1)) release();
	});

	it('is false when the transport stops', async () => {
		await seed();
		const a = open();
		await resynced(a);
		log.before = (call) => {
			if (isPost(call)) throw new ApiError(423, 'the note is not encrypted');
		};

		writeField(a);
		const sent = a.transport.whenSent();

		expect(await sent).toBe(false);
		expect(a.stops).toEqual(['plain']);
		expect(await a.transport.whenSent()).toBe(false);
	});

	it('is false when the transport is destroyed', async () => {
		await seed();
		const a = open();
		await resynced(a);
		log.before = () => new Promise<void>(() => {});
		writeField(a);
		const sent = a.transport.whenSent();

		a.transport.destroy();

		expect(await sent).toBe(false);
	});

	it('is false when the transport starts its log again', async () => {
		await seed();
		const a = open();
		await resynced(a);
		log.before = (call) => {
			if (isPost(call)) throw new Unanswered('offline');
		};
		writeField(a);
		const sent = a.transport.whenSent();

		a.transport.sends();

		expect(await sent).toBe(false);
	});

	it('is false when the transport goes silent, and `silent` says so', async () => {
		await seed();
		const a = open();
		await resynced(a);
		expect(a.transport.silent).toBe(false);
		log.blobMax = 2_000;

		writeField(a, 'x'.repeat(4_000));
		const sent = a.transport.whenSent();

		expect(await sent).toBe(false);
		expect(a.transport.silent).toBe(true);
		expect(a.notices).toEqual(['large']);
		expect(await a.transport.whenSent()).toBe(false);
	});
});

describe('a transport of a note that this device creates', () => {
	it('is synced before the post of the create, and only resynced after its 200', async () => {
		let release!: () => void;
		log.before = (call) => (isPost(call) ? new Promise<void>((r) => (release = r)) : undefined);
		const a = open({ minted: () => true });
		await vi.waitFor(() => expect(a.synced).toBe(1));
		a.content.insert(0, 'tide');
		await vi.waitFor(() => expect(log.calls.filter(isPost)).toHaveLength(1));

		expect(a.transport.synced).toBe(true);
		expect(a.transport.resynced).toBe(false);
		const sent = watch(a.transport.whenSent());
		await pause(20);
		expect(sent()).toBe('waits');

		log.before = null;
		release();

		await vi.waitFor(() => expect(a.transport.resynced).toBe(true));
		await vi.waitFor(() => expect(sent()).toBe(true));
	});
});

describe('the progress of a transport', () => {
	it('moves with each answer of the server, and not with a request that got none', async () => {
		await seed();
		const a = open();
		await resynced(a);
		const after = a.transport.progress;
		expect(after).toBeGreaterThan(0);

		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(updates()).toHaveLength(1));
		await vi.waitFor(() => expect(a.transport.progress).toBe(after + 1));

		log.before = () => {
			throw new Unanswered('offline');
		};
		a.content.insert(0, 'ebb ');
		await vi.waitFor(() => expect(log.calls.filter(isPost).length).toBeGreaterThan(1));
		await pause(20);
		expect(a.transport.progress).toBe(after + 1);
	});
});

describe('the faults of a transport', () => {
	it('do not move with an answer, and move when a request gets none', async () => {
		await seed();
		const a = open();
		await resynced(a);
		const before = a.transport.faults;

		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(updates()).toHaveLength(1));
		expect(a.transport.faults).toBe(before);

		log.before = () => {
			throw new Unanswered('offline');
		};
		a.content.insert(0, 'ebb ');
		await vi.waitFor(() => expect(a.transport.faults).toBeGreaterThan(before));
	});

	it('move when the device cannot send, and when the transport is paused', async () => {
		await seed();
		const a = open();
		await resynced(a);
		const before = a.transport.faults;

		keys.now = null;
		a.content.insert(0, 'low ');
		await vi.waitFor(() => expect(a.transport.faults).toBeGreaterThan(before));

		const blocked = a.transport.faults;
		a.transport.pause();
		expect(a.transport.faults).toBeGreaterThan(blocked);
	});

	it('move when the transport stops', async () => {
		await seed();
		const a = open();
		await resynced(a);
		const before = a.transport.faults;
		log.before = (call) => {
			if (isPost(call)) throw new ApiError(423, 'the note is not encrypted');
		};

		a.content.insert(0, 'low ');

		await vi.waitFor(() => expect(a.stops).toEqual(['plain']));
		expect(a.transport.faults).toBeGreaterThan(before);
	});
});
