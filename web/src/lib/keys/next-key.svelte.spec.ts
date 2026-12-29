import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { unsharedKey } from './device';
import { b64u } from './encode';
import { AGE_SECONDS } from './rules';
import { removeDevices, setUpFromCode, signOutWord, turnOn } from './setup';
import { keys } from './state.svelte';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

const USER = 'user-1';

const fake = vi.hoisted(() => ({ session: 'session-a' }));

vi.mock('$lib/auth/auth', () => ({
	CREDENTIAL_KEY: 'ashtwin:credential',
	auth: {
		sessions: {
			list: () =>
				Promise.resolve([
					{ id: fake.session, label: fake.session, current: true, created_at: 0, last_seen_at: 0 }
				])
		},
		passkeys: { list: () => Promise.resolve([]) }
	}
}));
vi.mock('$lib/auth/account.svelte', () => ({ account: { user: null } }));
vi.mock('$lib/app/errors', () => ({
	surfaceError: () => () => {},
	dropRejection: () => () => {}
}));

let server: FakeServer;
let uninstall: () => void;
let names: string[] = [];
let chains: Keychain[] = [];

function as(session: string) {
	server.session = session;
	fake.session = session;
}

async function device(session: string): Promise<Keychain> {
	const name = `keys-spec-${crypto.randomUUID()}`;
	names.push(name);
	as(session);
	const chain = await Keychain.open(USER, name);
	chains.push(chain);
	return chain;
}

async function two(): Promise<{ a: Keychain; b: Keychain; code: string }> {
	const a = await device('session-a');
	const shown = await turnOn(Promise.resolve(a));
	await shown!.save();
	const b = await device('session-b');
	await setUpFromCode(shown!.code, Promise.resolve(b));
	as('session-a');
	await a.read();
	return { a, b, code: shown!.code };
}

/** `on` makes each wrap for `to` under a key that `to` doesn't have. */
async function blind(on: Keychain, to: Keychain) {
	const other = (await crypto.subtle.generateKey('X25519', true, ['deriveBits'])) as CryptoKeyPair;
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey));
	const entry = on.newest!.version.recipients.find((r) => r.id === to.device!.id)!;
	entry.x25519 = b64u(raw);
}

const posts = (from: number) =>
	server.log.slice(from).filter((l) => !l.startsWith('GET') && !l.endsWith('/session'));

beforeEach(async () => {
	server = new FakeServer();
	uninstall = server.install();
	const passkey = await FakePasskey.make('passkey-1', true);
	server.passkeys = [passkey.entry];
	localStorage.setItem('ashtwin:credential', passkey.id);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
});

afterEach(() => {
	uninstall();
	vi.restoreAllMocks();
	vi.useRealTimers();
	for (const c of chains) c.stop();
	for (const name of names) indexedDB.deleteDatabase(name);
	names = [];
	chains = [];
	localStorage.removeItem('ashtwin:credential');
});

describe('the next key', () => {
	it('is made for `age` after 30 days by the server time', async () => {
		const { a } = await two();
		const first = a.currentKey()!.id;
		server.time += AGE_SECONDS - 10;
		await a.read();
		expect(server.records).toHaveLength(1);
		server.time += 10;
		await a.read();
		expect(server.records).toHaveLength(2);
		expect(server.records[1]!.parsed).toMatchObject({ why: 'age', from: first, by: a.device!.id });
		expect(a.currentKey()!.id).toBe(server.records[1]!.parsed.key_id);
		expect(a.keyFor(first)).not.toBeNull();
	});

	it('the other device reads the new key and the older one', async () => {
		const { a, b } = await two();
		const first = a.currentKey()!.id;
		server.time += AGE_SECONDS;
		await a.read();
		as('session-b');
		await b.read();
		expect(b.currentKey()!.id).toBe(server.records[1]!.parsed.key_id);
		expect(b.keyFor(first)).not.toBeNull();
	});

	it('is only made for `cannot` at a second read a minute later', async () => {
		const { a, b } = await two();
		// Device b can't open its wrap of key 2.
		await blind(a, b);
		server.time += AGE_SECONDS;
		await a.read();
		as('session-b');
		await b.read();
		expect(b.currentKey()).toBeNull();
		expect(server.records).toHaveLength(2);
		server.time += 59;
		await b.read();
		expect(server.records).toHaveLength(2);
		server.time += 1;
		await b.read();
		expect(server.records).toHaveLength(3);
		expect(server.records[2]!.parsed).toMatchObject({
			why: 'cannot',
			from: server.records[0]!.parsed.key_id
		});
		expect(b.currentKey()!.id).toBe(server.records[2]!.parsed.key_id);
	});

	it("a device that a record bars doesn't make a key, and says which device", async () => {
		const { a, b } = await two();
		await blind(a, b);
		server.time += AGE_SECONDS;
		await a.read();
		as('session-b');
		await b.read();
		// Key 3 skips key 2, which device a signed. Device a can't open key 3.
		await blind(b, a);
		server.time += 60;
		await b.read();
		expect(server.records[2]!.parsed.why).toBe('cannot');
		as('session-a');
		await a.read();
		server.time += 60;
		await a.read();
		expect(server.records).toHaveLength(3);
		expect(keys.problem).toEqual({ kind: 'waits', device: b.device!.id, label: 'session-b' });
		expect(a.currentKey()).toBeNull();

		// A removal that the person starts makes a key with no wait.
		expect(await removeDevices([b.device!.id], Promise.resolve(a))).toEqual({ step: 'done' });
		expect(keys.problem).toBeNull();
		expect(a.currentKey()!.id).toBe(server.records[3]!.parsed.key_id);
	});

	it('a key whose record the server refuses as not the next is forgotten', async () => {
		const { a } = await two();
		server.time += AGE_SECONDS;
		server.next.set('POST /user', [409]);
		await a.read();
		expect(server.records.length).toBe(a.userKeys.size);
		expect(keys.have).toBe(a.userKeys.size);
		expect(await unsharedKey(names[0])).toBe(false);
	});

	it('a chain opens with the answer of the known-answer test, before it does anything', async () => {
		const name = `keys-spec-${crypto.randomUUID()}`;
		names.push(name);
		const c = await Keychain.open(USER, name, () => Promise.resolve(false));
		chains.push(c);
		expect(c.broken).toBe(true);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const shown = await turnOn(Promise.resolve(c));
		expect((await shown!.save()).step).toBe('failed');
		expect(server.versions).toHaveLength(0);
		expect(c.userKeys.size).toBe(0);
	});

	it("a device whose known-answer test failed doesn't make a key", async () => {
		const { a } = await two();
		a.broken = true;
		server.time += AGE_SECONDS;
		await a.read();
		expect(server.records).toHaveLength(1);
	});
});

describe('what a device adds', () => {
	it('sends nothing when the server has its wraps', async () => {
		const { a } = await two();
		const from = server.log.length;
		await a.read();
		expect(posts(from)).toEqual([]);
	});

	it('sends a wrap that the server lacks, once and signed', async () => {
		const { a, b } = await two();
		server.wraps = [];
		const from = server.log.length;
		await a.read();
		const key = a.currentKey()!.id;
		expect(posts(from)).toEqual([`PUT /api/keys/wraps/${key}/${b.device!.id}`]);
		const again = server.log.length;
		await a.read();
		expect(posts(again)).toEqual([]);
	});

	it('answers no key to encrypt with before its wraps are stored', async () => {
		const { a, b } = await two();
		server.wraps = [];
		server.next.set(`PUT /wraps/${a.currentKey()!.id}/${b.device!.id}`, [503]);
		await a.read();
		expect(a.currentKey()).toBeNull();
		// `cannot` is for a device with no key from `rules.encrypts`. This device has
		// one, and only its wraps aren't stored yet.
		server.time += 60;
		await a.read();
		expect(server.records).toHaveLength(1);
		expect(a.currentKey()).not.toBeNull();
	});

	it('a place that is full counts as stored', async () => {
		const { a, b } = await two();
		server.wraps = [];
		const key = a.currentKey()!.id;
		const real = globalThis.fetch;
		globalThis.fetch = (input, init) =>
			init?.method === 'PUT'
				? Promise.resolve(
						new Response(JSON.stringify({ error: 'full', full: true }), { status: 409 })
					)
				: real(input, init);
		try {
			await a.read();
		} finally {
			globalThis.fetch = real;
		}
		expect(a.currentKey()!.id).toBe(key);
		expect(b.device).not.toBeNull();
	});

	it("a wrap that got a 503 goes again a minute later, and the device doesn't make a key", async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { a, b } = await two();
		const key = a.currentKey()!.id;
		server.wraps = [];
		server.next.set(`PUT /wraps/${key}/${b.device!.id}`, [503]);
		await a.read();
		expect(a.currentKey()).toBeNull();
		const from = server.log.length;
		await vi.advanceTimersByTimeAsync(60_000);
		await a.read();
		expect(posts(from)).toEqual([`PUT /api/keys/wraps/${key}/${b.device!.id}`]);
		expect(a.currentKey()?.id).toBe(key);
		expect(server.records).toHaveLength(1);
	});

	it('a key that the links do not reach counts as writing that was not sent, until its link is stored', async () => {
		const { a, b } = await two();
		await blind(a, b);
		server.time += AGE_SECONDS;
		await a.read();
		const skipped = server.records[1]!.parsed.key_id;
		as('session-b');
		await b.read();
		server.time += 60;
		await b.read();
		expect(server.records[2]!.parsed.why).toBe('cannot');
		const newest = server.records[2]!.parsed.key_id;
		as('session-a');
		server.next.set(`PUT /links/${newest}/${skipped}`, [503]);
		await a.read();
		expect(a.currentKey()?.id).toBe(newest);
		expect(await unsharedKey(names[0])).toBe(true);
		await a.read();
		expect(server.links.some((l) => l.key === newest && l.to === skipped)).toBe(true);
		expect(await unsharedKey(names[0])).toBe(false);
	});

	it('a key that no other recipient can open counts as writing that was not sent', async () => {
		const { a, b } = await two();
		expect(await unsharedKey(names[0])).toBe(false);
		server.wraps = [];
		server.next.set(`PUT /wraps/${a.currentKey()!.id}/${b.device!.id}`, [503]);
		await a.read();
		expect(await unsharedKey(names[0])).toBe(true);
		expect(await unsharedKey('no-such-database')).toBe(false);
	});

	it('counts the keys that the device has', async () => {
		const { a } = await two();
		expect(keys.have).toBe(1);
		server.time += AGE_SECONDS;
		await a.read();
		expect(keys.have).toBe(2);
	});
});

describe('the removals that wait', () => {
	it('a device that is set up signs the removal of a device that signed out', async () => {
		const { a, b } = await two();
		as('session-b');
		await b.read();
		await signOutWord(Promise.resolve(b));
		expect(server.signedOut).toEqual([b.device!.id]);
		as('session-a');
		const from = server.log.length;
		await a.read();
		expect(posts(from)).toEqual(['POST /api/keys/list']);
		expect(server.newest!.recipients.some((r) => r.id === b.device!.id)).toBe(false);
		expect(server.records.at(-1)!.parsed.why).toBe('removal');
	});

	it('a signed word that the server does not take stops nothing', async () => {
		const { b } = await two();
		as('session-b');
		await b.read();
		server.next.set('POST /signout', [503]);
		await expect(signOutWord(Promise.resolve(b))).resolves.toBeUndefined();
		expect(server.signedOut).toEqual([]);
	});

	it("the entry of a person's only device that signed out stays", async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		await shown!.save();
		await signOutWord(Promise.resolve(a));
		await a.read();
		expect(server.versions).toHaveLength(1);
	});
});

describe('a request that a closed page left', () => {
	it('is dropped at the next start, and no prompt opens', async () => {
		const { a } = await two();
		await a.db.put('sent', { route: 'user', body: {}, hash: 'x', time: 0 });
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		const again = await Keychain.open(USER, names[0]);
		chains.push(again);
		const from = server.log.length;
		await again.read();
		expect(await again.db.get('sent')).toBeNull();
		expect(posts(from)).toEqual([]);
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
	});
});
