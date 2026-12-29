import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import type { Pulled } from '$lib/api/client';
import { dropRejection } from '$lib/app/errors';

import {
	FakeKeys,
	FakeLog,
	sealSnapshot,
	sealUpdate,
	tab,
	userKey,
	type Tab,
	type TabStart
} from './log-testing';
import { PACE, type LogApi, type UserKey } from './log-transport';
import { readMark } from './mark';
import { newNoteId } from './minted';
import { forgetUnsynced } from './unsynced';

const WAS = { ...PACE };
let id = '';
let log: FakeLog;
let key: UserKey;
let keys: FakeKeys;
let tabs: Tab[] = [];

function open(start: Partial<TabStart> = {}): Tab {
	const t = tab({ id, db: `ashtwin:test:log-mark:${id}`, log, keys, ...start });
	tabs.push(t);
	return t;
}

/** The note on the server, whose last seq is `last`. */
async function seed(last: number): Promise<void> {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, 'tide');
	log.postNow(id, { ...(await sealSnapshot(key, id, -1, doc)), create: true });
	for (let seq = 1; seq <= last; seq++) {
		const before = Y.encodeStateVector(doc);
		doc.getText('content').insert(doc.getText('content').length, ` ${seq}`);
		log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(doc, before)));
	}
}

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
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

describe('the mark of a doc', () => {
	it('does not go down after the server answers a pull with a `seq` that is no number', async () => {
		await seed(7);
		let said: unknown = null;
		const lying: LogApi = {
			post: (...post) => log.post(...post),
			async pull(...pull): Promise<Pulled> {
				const answer = await log.pull(...pull);
				return said === null || 'reset' in answer ? answer : { ...answer, seq: said as number };
			}
		};
		const first = open({ log: lying });
		await vi.waitFor(async () => expect(await readMark(first.idb)).toBe(7));
		said = '1000';
		const marks = first.marks;
		first.transport.row(8);
		const marked = () => expect(first.marks).toBeGreaterThan(marks);
		await vi.waitFor(marked).catch(dropRejection('a transport that refuses the answer'));
		await first.close();
		tabs = [];

		// A later page, with a row of the note whose `seq` the server chose.
		const hangs: LogApi = { post: lying.post, pull: () => new Promise<Pulled>(() => {}) };
		const second = open({ log: hangs, seq: 3 });
		await vi.waitFor(() => expect(second.marks).toBe(1));
		expect(await readMark(second.idb)).toBeGreaterThanOrEqual(7);
	});
});
