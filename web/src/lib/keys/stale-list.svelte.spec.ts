import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { codeAnchorKey, openAnchor, openWrap } from './aead';
import type { Answer, ListBody, Signed } from './api';
import { stopAsk } from './ask';
import { readCode } from './code';
import { askedDb, KeyDb } from './device';
import { parseRecord, parseVersion, text, unb64u } from './encode';
import { AGE_SECONDS } from './rules';
import { newRecoveryCode, removeDevices, setUpFromCode, turnOn } from './setup';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

const USER = 'user-1';

const fake = vi.hoisted(() => ({
	session: { id: 'session-a', label: 'Chrome on Android' },
	passkeys: [] as { id: string; alg: number; publicKey: string; last_used_at: number | null }[]
}));

vi.mock('$lib/auth/auth', () => ({
	CREDENTIAL_KEY: 'ashtwin:credential',
	auth: {
		sessions: {
			list: () =>
				Promise.resolve([{ ...fake.session, current: true, created_at: 0, last_seen_at: 0 }])
		},
		passkeys: { list: () => Promise.resolve(fake.passkeys) }
	}
}));
vi.mock('$lib/auth/account.svelte', () => ({ account: { user: null } }));
vi.mock('$lib/app/errors', () => ({
	surfaceError: () => () => {},
	dropRejection: () => () => {}
}));
vi.mock('$lib/api/feed', () => ({ feedOpen: () => false, feedOpens: () => 0 }));

let server: FakeServer;
let uninstall: () => void;
let passkey: FakePasskey;
let names: string[] = [];
let chains: Keychain[] = [];

function as(session: string) {
	server.session = session;
	fake.session = { id: session, label: `Browser ${session}` };
}

function database(): string {
	const name = `stale-list-${crypto.randomUUID()}`;
	names.push(name);
	return name;
}

async function tab(session: string, name: string): Promise<Keychain> {
	as(session);
	const chain = await Keychain.open(USER, name);
	chains.push(chain);
	return chain;
}

beforeEach(async () => {
	server = new FakeServer();
	uninstall = server.install();
	passkey = await FakePasskey.make('passkey-1', true);
	server.passkeys = [passkey.entry];
	fake.passkeys = [{ id: passkey.id, alg: -7, publicKey: passkey.entry.key, last_used_at: 1 }];
	localStorage.setItem('ashtwin:credential', passkey.id);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
});

afterEach(async () => {
	await stopAsk();
	uninstall();
	vi.restoreAllMocks();
	for (const c of chains) c.stop();
	for (const name of names.flatMap((n) => [n, askedDb(n)])) indexedDB.deleteDatabase(name);
	names = [];
	chains = [];
	localStorage.removeItem('ashtwin:credential');
});

describe('a request built on the list from before an await', () => {
	async function atVersion2() {
		const a = await tab('session-a', database());
		const shown = await turnOn(Promise.resolve(a));
		expect(await shown!.save()).toEqual({ step: 'done' });
		const b = await tab('session-b', database());
		expect(await setUpFromCode(shown!.code, Promise.resolve(b))).toEqual({ step: 'done' });
		as('session-a');
		await a.read();
		expect(a.newest?.version.version).toBe(2);
		expect(a.currentKey()?.id).toBe(server.records[0]!.parsed.key_id);
		return { a, b: b.device!, code: shown!.code };
	}

	function posted<T>(path: string): T[] {
		const bodies: T[] = [];
		const answers = globalThis.fetch;
		globalThis.fetch = (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (init?.method === 'POST' && url.pathname === path) {
				bodies.push(JSON.parse(String(init.body)) as T);
			}
			return answers(input, init);
		};
		return bodies;
	}

	function holds(request: string, skip = 0): { reached: () => boolean; release: () => void } {
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let reached = false;
		let seen = 0;
		server.after = async (r) => {
			if (r !== request || seen++ < skip) return;
			server.after = null;
			reached = true;
			await held;
		};
		return { reached: () => reached, release };
	}

	/** Makes the `nonce()` after the next read request one from the server. */
	function noNoncesOnce(): void {
		const answers = globalThis.fetch;
		let done = false;
		globalThis.fetch = async (input, init) => {
			const res = await answers(input, init);
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (done || init?.method !== 'GET' || url.pathname !== '/api/keys' || !res.ok) return res;
			done = true;
			const answer = (await res.json()) as Answer;
			return new Response(JSON.stringify({ ...answer, nonces: [] }), { status: res.status });
		};
	}

	test('a removed device does not get a user key that this device made after it took the removal, also when the request for the nonce was held', async () => {
		const { a, b } = await atVersion2();
		const users = posted<Signed>('/api/keys/user');
		server.time += AGE_SECONDS;
		noNoncesOnce();
		const nonce = holds('GET /api/keys', 1);
		const reading = a.read();
		await vi.waitFor(() => expect(nonce.reached()).toBe(true));
		const removing = removeDevices([b.id], Promise.resolve(a));
		await vi.waitFor(() => expect(a.newest?.version.version).toBe(3));
		expect(server.versions).toHaveLength(3);
		expect(a.newest!.version.recipients.some((r) => r.id === b.id)).toBe(false);
		expect(a.recordOf(server.records[1]!.parsed.key_id)).toBeDefined();
		nonce.release();
		await reading;
		expect(await removing).toEqual({ step: 'done' });
		const made = users.flatMap((u) => parseRecord(text(u.bytes)) ?? []);
		for (const r of made) expect(a.currentKey()?.id).not.toBe(r.key_id);
		const opened: string[] = [];
		for (const r of made) {
			const wrap = r.wraps.find(([to]) => to === b.id)?.[1];
			const bytes = wrap && (await openWrap(unb64u(wrap)!, b.x25519, USER, b.id, r.key_id));
			if (bytes) opened.push(r.key_id);
		}
		expect(opened).toEqual([]);
	});

	test('a device that took the removal of one device does not send a version of the list that still has it', async () => {
		const { a, b, code } = await atVersion2();
		const c = await tab('session-c', database());
		expect(await setUpFromCode(code, Promise.resolve(c))).toEqual({ step: 'done' });
		const third = c.device!.id;
		as('session-a');
		await a.read();
		expect(a.newest?.version.recipients.some((r) => r.id === third)).toBe(true);
		const lists = posted<ListBody>('/api/keys/list');
		a.pool = { ...a.pool, nonces: [] };
		const nonce = holds('GET /api/keys');
		const removingThird = removeDevices([third], Promise.resolve(a));
		await vi.waitFor(() => expect(nonce.reached()).toBe(true));
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		expect(server.newest!.recipients.some((r) => r.id === b.id)).toBe(false);
		expect(a.newest!.version.recipients.some((r) => r.id === b.id)).toBe(false);
		const from = lists.length;
		nonce.release();
		await removingThird;
		const listsB = lists
			.slice(from)
			.flatMap((l) => parseVersion(text(l.version)) ?? [])
			.filter((v) => v.recipients.some((r) => r.id === b.id));
		expect(listsB).toEqual([]);
	});

	test('a read ends, and shows less, when another page marks the device parted while the request for a nonce is held', async () => {
		const { a } = await atVersion2();
		const other = await tab('session-a', a.db.name);
		server.time += AGE_SECONDS;
		noNoncesOnce();
		const nonce = holds('GET /api/keys', 1);
		const reading = a.read();
		await vi.waitFor(() => expect(nonce.reached()).toBe(true));
		await other.db.change('list', (was) => was && { ...was, parted: true as const });
		await vi.waitFor(() => expect(a.less).toBe(true));
		nonce.release();
		await expect(reading).resolves.toBeUndefined();
		expect(a.currentKey()).toBeNull();
	});

	test('a page that has not heard of a removal that another page stored does not send a version on the list from before it', async () => {
		const { a, b, code } = await atVersion2();
		const c = await tab('session-c', database());
		expect(await setUpFromCode(code, Promise.resolve(c))).toEqual({ step: 'done' });
		as('session-a');
		await a.read();
		const deaf = vi.spyOn(KeyDb.prototype, 'onOther').mockImplementation(() => {});
		const late = await tab('session-a', a.db.name);
		deaf.mockRestore();
		await late.read();
		expect(late.newest?.version.version).toBe(3);

		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		expect(late.newest!.version.recipients.some((r) => r.id === b.id)).toBe(true);
		const lists = posted<ListBody>('/api/keys/list');
		await removeDevices([c.device!.id], Promise.resolve(late));
		const gave = lists.flatMap((l) => parseRecord(text(l.record?.bytes ?? ''))?.wraps ?? []);
		expect(gave.filter(([to]) => to === b.id)).toEqual([]);
	});

	test('the second try of a new code, after a conflict and a read that verified a removal, stores an anchor that trusts the list after the removal', async () => {
		const { a, b, code } = await atVersion2();
		const c = await tab('session-c', database());
		expect(await setUpFromCode(code, Promise.resolve(c))).toEqual({ step: 'done' });
		expect(await removeDevices([b.id], Promise.resolve(c))).toEqual({ step: 'done' });
		const hidden = { version: server.versions.pop()!, record: server.records.pop()! };
		as('session-a');
		await a.read();
		expect(a.newest?.version.version).toBe(3);

		const shown = await newRecoveryCode(Promise.resolve(a));
		server.after = (request) => {
			if (!request.startsWith('PUT /api/keys/anchors/')) return;
			server.after = null;
			server.versions.push(hidden.version);
			server.records.push(hidden.record);
		};
		expect(await shown!.save()).toEqual({ step: 'failed', line: expect.anything() });
		expect(a.newest?.version.version).toBe(4);
		expect(await shown!.save()).toEqual({ step: 'done' });

		const listed = server.newest!.recipients.find((r) => r.kind === 'code')!;
		const anchor = unb64u(server.anchors.get(listed.id)!.bytes)!;
		const plain = await openAnchor(await codeAnchorKey(readCode(shown!.code)!), anchor);
		expect(plain).toMatchObject({
			list: 4,
			list_hash: hidden.version.hash,
			key_id: hidden.record.parsed.key_id
		});
	});
});
