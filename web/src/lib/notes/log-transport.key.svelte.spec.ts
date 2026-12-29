import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { unbase64 } from '$lib/api/base64';
import type { LogPost } from '$lib/api/client';
import { keyIdOf } from '$lib/keys/aead';

import { FakeKeys, FakeLog, sealSnapshot, tab, userKey, type Tab } from './log-testing';
import { PACE } from './log-transport';
import { newNoteId } from './minted';
import { forgetUnsynced } from './unsynced';

const hooks = vi.hoisted(() => ({ during: null as ((what: string) => void) | null }));

vi.mock('$lib/keys/aead', async (importOriginal) => {
	const m = await importOriginal<typeof import('$lib/keys/aead')>();
	const hooked =
		<A extends unknown[], R>(what: string, f: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			const out = await f(...args);
			hooks.during?.(what);
			return out;
		};
	return {
		...m,
		encrypt: hooked('encrypt', m.encrypt),
		decrypt: hooked('decrypt', m.decrypt),
		noteKey: hooked('noteKey', m.noteKey),
		headKey: hooked('headKey', m.headKey)
	};
});

const WAS = { ...PACE };
let tabs: Tab[] = [];

const keysOf = (post: LogPost): (string | null)[] =>
	[post.blob, 'head' in post ? post.head : null].flatMap((b) => (b ? [keyIdOf(unbase64(b)!)] : []));

async function run(
	minted: boolean,
	during: (step: number, log: FakeLog, keys: FakeKeys) => void = () => {}
): Promise<{ steps: string[]; log: FakeLog }> {
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	const id = newNoteId();
	const log = new FakeLog();
	const key = await userKey();
	const keys = new FakeKeys(key);
	log.newest = key.id;
	if (!minted) {
		const theirs = new Y.Doc();
		theirs.getText('content').insert(0, 'tide');
		log.postNow(id, { ...(await sealSnapshot(key, id, -1, theirs)), create: true });
	}
	const steps: string[] = [];
	hooks.during = (what) => {
		during(steps.length, log, keys);
		steps.push(what);
	};
	// A change made during a read of the key is visible to the read.
	const read = keys.current;
	keys.current = async () => {
		hooks.during?.('current');
		return read();
	};
	const t = tab({ id, db: `ashtwin:test:log-key:${id}`, log, keys, minted: () => minted });
	tabs.push(t);
	if (minted) t.content.insert(0, 'tide');
	await vi.waitFor(() => expect(log.rows.has(id) && t.synced > 0).toBe(true));
	t.content.insert(4, ' rises');
	await vi.waitFor(() => {
		const last = log.row(id).entries.at(-1)!;
		expect(t.transport.delivered && last.seq >= 2 && last.through !== null).toBe(true);
	});
	hooks.during = null;
	forgetUnsynced(id);
	return { steps, log };
}

afterEach(async () => {
	hooks.during = null;
	for (const t of tabs) await t.close();
	tabs = [];
	Object.assign(PACE, WAS);
});

describe.each([
	['a note on the server', false],
	['a note that the device creates', true]
])('the posts of the log transport for %s, and a new user key during an await', (_name, minted) => {
	it('are not under the older key, whichever await has the change', async () => {
		const { steps, log } = await run(minted);
		expect(log.posts.some((p) => 'edit' in p)).toBe(true);
		expect(log.posts.some((p) => 'through' in p)).toBe(true);
		for (let at = 0; at < steps.length; at++) {
			let older: string | null = null;
			let from = 0;
			const newer = await userKey();
			const ran = await run(minted, (step, log, keys) => {
				if (step !== at) return;
				older = keys.now!.id;
				from = log.posts.length;
				keys.add(newer);
				keys.now = newer;
				log.newest = newer.id;
			});
			const sent = ran.log.posts.slice(from).flatMap(keysOf);
			expect(sent, `a change during await ${at}, ${ran.steps[at]}`).not.toContain(older);
		}
	});
});
