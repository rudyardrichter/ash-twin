import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hasCheck, hkdfKey, keyId, openWrap } from './aead';
import { KeyDb } from './device';
import { b64u, encodeRecord, sha256, text, unb64u, type KeyRecord } from './encode';
import { AGE_SECONDS, rules } from './rules';
import {
	finishSetup,
	lastWayIn,
	LINES,
	newRecoveryCode,
	removeDevices,
	removePasskey,
	setUpFromCode,
	setUpFromPasskey,
	turnOn
} from './setup';
import { keys, NO_LIST } from './state.svelte';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

const USER = 'user-1';

const fake = vi.hoisted(() => ({
	session: { id: 'session-a', label: 'Chrome on Android' },
	passkeys: [] as { id: string; last_used_at: number | null }[],
	credential: null as string | null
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

let server: FakeServer;
let uninstall: () => void;
let passkey: FakePasskey;
let names: string[] = [];
let chains: Keychain[] = [];

async function device(session: string): Promise<Keychain> {
	const name = `keys-spec-${crypto.randomUUID()}`;
	names.push(name);
	server.session = session;
	fake.session = { id: session, label: `Browser ${session}` };
	const chain = await Keychain.open(USER, name);
	chains.push(chain);
	return chain;
}

function as(session: string) {
	server.session = session;
	fake.session = { id: session, label: `Browser ${session}` };
}

async function wrapsOpen(c: Keychain): Promise<boolean> {
	const mine = server.wraps.filter((w) => w.to === c.device!.id);
	for (const w of mine) {
		const record = server.records.find((r) => r.parsed.key_id === w.key)!.parsed;
		const bytes = await openWrap(unb64u(w.bytes)!, c.device!.x25519, USER, w.to, w.key);
		const good =
			bytes !== null && (await hasCheck(bytes, unb64u(record.list_hash)!, unb64u(record.check)!));
		if (!good) return false;
	}
	return mine.length > 0;
}

/** No request after `request` gets an answer, until `mend`. `request` itself does,
    unless `lose` or `next` drops it. */
function cut(request: string) {
	server.after = (r) => {
		if (r === request) server.down = 'before';
	};
}

function mend() {
	server.after = null;
	server.down = 'no';
}

async function turnedOn(): Promise<{ a: Keychain; code: string }> {
	const a = await device('session-a');
	const shown = await turnOn(Promise.resolve(a));
	expect(await shown!.save()).toEqual({ step: 'done' });
	return { a, code: shown!.code };
}

beforeEach(async () => {
	server = new FakeServer();
	uninstall = server.install();
	passkey = await FakePasskey.make('passkey-1', true);
	server.passkeys = [passkey.entry];
	fake.passkeys = [{ id: passkey.id, last_used_at: 1 }];
	localStorage.setItem('ashtwin:credential', passkey.id);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
});

afterEach(async () => {
	uninstall();
	vi.restoreAllMocks();
	for (const c of chains) c.stop();
	for (const name of names) indexedDB.deleteDatabase(name);
	names = [];
	chains = [];
	localStorage.removeItem('ashtwin:credential');
});

describe('turning encryption on', () => {
	it('sends nothing before "I saved it"', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		expect(shown!.code).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
		expect(server.log).toEqual([]);
	});

	it('stores version 1 with a passkey recipient, two anchors and a record', async () => {
		const { a } = await turnedOn();
		expect(server.versions).toHaveLength(1);
		expect(server.newest!.recipients.map((r) => r.kind)).toEqual(['device', 'passkey', 'code']);
		expect(server.records).toHaveLength(1);
		expect([...server.anchors.values()].filter((x) => x.listed)).toHaveLength(2);
		expect(rules.setUp(rules, a.deviceFacts())).toBe(true);
		expect(a.currentKey()?.id).toBe(server.records[0]!.parsed.key_id);
		expect(keys.setUp).toBe(true);
		expect(keys.on).toBe(true);
	});

	it('a closed prompt sends nothing and leaves the frame', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		passkey.answers = false;
		expect(await shown!.save()).toEqual({ step: 'cancelled' });
		expect(server.log.filter((l) => !l.startsWith('GET'))).toEqual([]);
	});

	it('a passkey with no output still turns encryption on, with no recipient for it', async () => {
		passkey.prf = null;
		await turnedOn();
		expect(server.newest!.recipients.map((r) => r.kind)).toEqual(['device', 'code']);
	});

	it('a 409 whose version 1 is this device goes on as after a 200', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.lose = 'POST /api/keys';
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(server.versions).toHaveLength(1);
		expect(keys.setUp).toBe(true);
	});

	it('a lost answer for a request that the server did not take sends the same bytes again', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.next.set('POST ', [0]);
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(server.log.filter((l) => l === 'POST /api/keys')).toHaveLength(2);
	});

	it('another 409 says that encryption was already turned on', async () => {
		await turnedOn();
		const b = await device('session-b');
		const shown = await turnOn(Promise.resolve(b));
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.alreadyOn });
		expect(b.device).toBeNull();
	});

	it('after a request that failed, "I saved it" tries again and the same code works', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.next.set('POST ', [503]);
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.reach });
		expect(a.device).toBeNull();
		expect(a.userKeys.size).toBe(0);
		expect(await shown!.save()).toEqual({ step: 'done' });
		const b = await device('session-b');
		expect(await setUpFromCode(shown!.code, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('a try that the server took with no answer is found at the next press', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.lose = 'POST /api/keys';
		cut('POST /api/keys');
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.reach });
		expect(await a.db.get('sent')).not.toBeNull();
		mend();
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(server.log.filter((l) => l === 'POST /api/keys')).toHaveLength(1);
		expect(a.currentKey()?.id).toBe(server.records[0]!.parsed.key_id);
		expect(await a.db.get('sent')).toBeNull();
	});

	it('a try that never arrived is sent again at the next start, with no prompt', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.next.set('POST ', [0]);
		cut('POST /api/keys');
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.reach });
		mend();
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		const again = await Keychain.open(USER, names[0]);
		chains.push(again);
		await again.read();
		expect(server.versions).toHaveLength(1);
		expect(again.currentKey()?.id).toBe(server.records[0]!.parsed.key_id);
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
		const b = await device('session-b');
		expect(await setUpFromCode(shown!.code, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('a second frame, after a try with no answer, ends with its own code in the list', async () => {
		const a = await device('session-a');
		const first = await turnOn(Promise.resolve(a));
		server.lose = 'POST /api/keys';
		cut('POST /api/keys');
		expect(await first!.save()).toEqual({ step: 'failed', line: LINES.reach });
		mend();
		const second = await turnOn(Promise.resolve(a));
		expect(second!.code).not.toBe(first!.code);
		expect(await second!.save()).toEqual({ step: 'done' });
		const b = await device('session-b');
		expect(await setUpFromCode(first!.code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.codeWrong
		});
		expect(await setUpFromCode(second!.code, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('a try with no answer, and then a read that fails, keeps what it made', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.lose = 'POST /api/keys';
		server.after = (r) => {
			if (r === 'POST /api/keys') server.next.set('GET ', [503]);
		};
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.reach });
		server.after = null;
		expect(a.device).not.toBeNull();
		expect(await a.db.get('sent')).not.toBeNull();
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(server.log.filter((l) => l === 'POST /api/keys')).toHaveLength(1);
	});

	it('a 409 for a request that the server took goes on as after a 200', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		server.instead.set('POST /api/keys', 409);
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(a.currentKey()?.id).toBe(server.records[0]!.parsed.key_id);
	});

	it('a read while the first request is on its way does not find that the server shows less', async () => {
		const a = await device('session-a');
		const shown = await turnOn(Promise.resolve(a));
		const during = { read: false, less: true, problem: keys.problem };
		server.after = async (request) => {
			if (request !== 'POST /api/keys') return;
			server.after = null;
			// The server has version 1 and its record, and the device has no answer yet.
			await a.read();
			Object.assign(during, { read: true, less: a.less, problem: keys.problem });
		};
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(during).toEqual({ read: true, less: false, problem: null });
		expect(a.less).toBe(false);
		expect(a.currentKey()?.id).toBe(server.records[0]!.parsed.key_id);
	});

	it('private keys and a user key cannot be exported', async () => {
		const { a } = await turnedOn();
		await expect(crypto.subtle.exportKey('pkcs8', a.device!.ecdsa)).rejects.toThrow();
		await expect(crypto.subtle.exportKey('pkcs8', a.device!.x25519)).rejects.toThrow();
		await expect(crypto.subtle.exportKey('raw', a.currentKey()!.key)).rejects.toThrow();
	});

	it("a reload doesn't require a prompt", async () => {
		const { a } = await turnedOn();
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		const again = await Keychain.open(USER, names[0]);
		chains.push(again);
		await again.read();
		expect(again.currentKey()?.id).toBe(a.currentKey()?.id);
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
	});

	it('a stored key that does not fit its record is made again from its wrap', async () => {
		const { a } = await turnedOn();
		const id = a.currentKey()!.id;
		const stored = (await a.db.userKeys())[0]!;
		const other = await hkdfKey(crypto.getRandomValues(new Uint8Array(32)));
		await a.db.putKey({ ...stored, key: other });
		const again = await Keychain.open(USER, names[0]);
		chains.push(again);
		expect(await keyId(again.keyFor(id)!)).toBe(id);
		expect(await keyId((await again.db.userKeys())[0]!.key)).toBe(id);
	});

	it('and is only dropped when the wrap does not open', async () => {
		const { a } = await turnedOn();
		const id = a.currentKey()!.id;
		const stored = (await a.db.userKeys())[0]!;
		const other = await hkdfKey(crypto.getRandomValues(new Uint8Array(32)));
		await a.db.putKey({ ...stored, key: other, wrap: b64u(new Uint8Array(80)) });
		const again = await Keychain.open(USER, names[0]);
		chains.push(again);
		expect(again.keyFor(id)).toBeNull();
		expect(await again.db.userKeys()).toHaveLength(0);
	});

	it('an offline start still has the key', async () => {
		const { a } = await turnedOn();
		server.down = 'before';
		const again = await Keychain.open(USER, names[0]);
		chains.push(again);
		await again.read();
		expect(again.currentKey()?.id).toBe(a.currentKey()?.id);
		expect(keys.list.read).toBe('failed');
	});
});

describe('setting a device up', () => {
	it('the recovery code sets a second device up with no prompt, and it has the first key', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		expect(await setUpFromCode(code.toLowerCase(), Promise.resolve(b))).toEqual({ step: 'done' });
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
		expect(server.versions).toHaveLength(2);
		expect(b.keyFor(a.currentKey()!.id)).not.toBeNull();
		expect(b.currentKey()?.id).toBe(a.currentKey()?.id);
		expect(server.bound.get('session-b')).toBe(b.device!.id);
	});

	it('a passkey output sets a device up', async () => {
		await turnedOn();
		const b = await device('session-b');
		expect(await setUpFromPasskey(passkey.prf!, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.currentKey()).not.toBeNull();
	});

	it('a code with a typing mistake has its line', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		const wrong = (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
		expect(await setUpFromCode(wrong, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.codeWrong
		});
		expect(await setUpFromCode('nonsense', Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.codeWrong
		});
		expect(b.device).toBeNull();
	});

	it('a passkey whose anchor does not open has its line', async () => {
		await turnedOn();
		const b = await device('session-b');
		const other = crypto.getRandomValues(new Uint8Array(32));
		expect(await setUpFromPasskey(other, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.passkey
		});
	});

	it('a request that fails has its line', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.down = 'before';
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.reach
		});
	});
});

describe('a setup that does not go through at once', () => {
	it('after a 409 for a list that moved, the second try sends wraps that this device opens', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.next.set('POST /list', [409]);
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(server.log.filter((l) => l === 'POST /api/keys/list')).toHaveLength(2);
		expect(server.newest!.recipients.filter((r) => r.kind === 'device')).toHaveLength(2);
		expect(await wrapsOpen(b)).toBe(true);
		expect(await b.bytesOf(b.currentKey()!.id)).not.toBeNull();
	});

	it("a setup that the server refuses doesn't leave a device, a key or a first version", async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.next.set('POST /list', [422]);
		expect((await setUpFromCode(code, Promise.resolve(b))).step).toBe('failed');
		expect(b.device).toBeNull();
		expect(b.versions).toHaveLength(0);
		expect(b.userKeys.size).toBe(0);
		expect(await b.db.get('list')).toBeNull();
		expect(await b.db.get('device')).toBeNull();
		expect(await setUpFromPasskey(passkey.prf!, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.root).not.toBeNull();
	});

	it('a setup whose request never arrived is sent again at the next start, with no prompt', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.next.set('POST /list', [0]);
		cut('POST /api/keys/list');
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.reach
		});
		expect(await b.db.get('sent')).not.toBeNull();
		mend();
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		const again = await Keychain.open(USER, names[1]);
		chains.push(again);
		await again.read();
		expect(server.log.filter((l) => l === 'POST /api/keys/list')).toHaveLength(2);
		expect(rules.setUp(rules, again.deviceFacts())).toBe(true);
		expect(again.currentKey()).not.toBeNull();
		expect(await again.db.get('sent')).toBeNull();
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
	});

	it('a second press, while the first has no answer and the server is away, drops nothing', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.lose = 'POST /api/keys/list';
		cut('POST /api/keys/list');
		expect((await setUpFromCode(code, Promise.resolve(b))).step).toBe('failed');
		const made = b.device!.id;
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.reach
		});
		expect(b.device?.id).toBe(made);
		expect(await b.db.get('sent')).not.toBeNull();
		mend();
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.device!.id).toBe(made);
		expect(server.newest!.recipients.filter((r) => r.kind === 'device')).toHaveLength(2);
		expect(b.currentKey()).not.toBeNull();
	});

	it('a request that is sent again, and that the server took the first time, gets a 409 and stays', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.next.set('POST /list', [0]);
		cut('POST /api/keys/list');
		await setUpFromCode(code, Promise.resolve(b));
		mend();
		server.instead.set('POST /api/keys/list', 409);
		const again = await Keychain.open(USER, names[1]);
		chains.push(again);
		await again.read();
		expect(again.device).not.toBeNull();
		expect(rules.setUp(rules, again.deviceFacts())).toBe(true);
		expect(await again.db.get('sent')).toBeNull();
	});

	it('a setup whose nonce is no longer good at the next start is dropped with what it stored', async () => {
		const { code } = await turnedOn();
		const b = await device('session-b');
		server.next.set('POST /list', [0]);
		cut('POST /api/keys/list');
		await setUpFromCode(code, Promise.resolve(b));
		mend();
		server.time += 301;
		const again = await Keychain.open(USER, names[1]);
		chains.push(again);
		await again.read();
		expect(server.versions).toHaveLength(1);
		expect(again.device).toBeNull();
		expect(again.versions).toHaveLength(0);
		expect(again.userKeys.size).toBe(0);
		expect(await again.db.get('sent')).toBeNull();
		expect(keys.needsSetup).toBe(true);
	});

	it('a key that another device made during the setup is opened with the anchor', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		server.time += 30 * 24 * 60 * 60;
		let made = false;
		server.after = async (request) => {
			if (made || request !== 'GET /api/keys' || server.session !== 'session-b') return;
			made = true;
			as('session-a');
			await a.read();
			as('session-b');
		};
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		server.after = null;
		expect(server.records).toHaveLength(2);
		expect(b.currentKey()?.id).toBe(server.records[1]!.parsed.key_id);
	});
});

describe('a device that was set up before', () => {
	/** Device b is set up from a code whose anchor trusts version 2. */
	async function removed() {
		const { a, code: first } = await turnedOn();
		const second = await newRecoveryCode(Promise.resolve(a));
		await second!.save();
		const third = await newRecoveryCode(Promise.resolve(a));
		await third!.save();
		const b = await device('session-b');
		expect(await setUpFromCode(third!.code, Promise.resolve(b))).toEqual({ step: 'done' });
		as('session-a');
		await a.read();
		await removeDevices([b.device!.id], Promise.resolve(a));
		as('session-b');
		await b.read();
		expect(b.device).toBeNull();
		return { a, b, code: third!.code, first };
	}

	it('takes a root from an anchor that trusts a version which it verified', async () => {
		const { b, code } = await removed();
		expect(b.versions[0]!.version.version).toBe(2);
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.root).not.toBeNull();
		expect(b.versions[0]!.version.version).toBe(2);
	});

	it('sends wraps that its new key pair opens, also of the keys that it had before', async () => {
		const { b, code } = await removed();
		const had = [...b.userKeys.keys()];
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(await wrapsOpen(b)).toBe(true);
		for (const key of had) expect(await b.bytesOf(key)).not.toBeNull();
	});

	it('keeps the keys that it had when a setup fails', async () => {
		const { b, code } = await removed();
		const had = [...b.userKeys.keys()];
		const root = b.root;
		expect(had.length).toBeGreaterThan(0);
		server.next.set('POST /list', [422]);
		expect((await setUpFromCode(code, Promise.resolve(b))).step).toBe('failed');
		expect(b.device).toBeNull();
		expect([...b.userKeys.keys()].sort()).toEqual([...had].sort());
		expect((await b.db.userKeys()).map((k) => k.id).sort()).toEqual([...had].sort());
		expect(b.root).toEqual(root);
		expect(b.versions.length).toBeGreaterThan(0);
		for (const key of had) expect(b.keyFor(key)).not.toBeNull();
	});

	it("doesn't take a root from an anchor that trusts a version before its first, and still has the keys", async () => {
		const { b } = await removed();
		expect(await setUpFromPasskey(passkey.prf!, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.root).toBeNull();
		expect(b.versions[0]!.version.version).toBe(2);
		expect(b.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);
	});

	it('refuses an anchor that trusts another version than the one it verified', async () => {
		const { b, code } = await removed();
		const other = b.versions[1]!.hash;
		b.versions[0]!.hash = other;
		// What the device verified is what it stored.
		await b.db.change('list', (was) => ({
			versions: was!.versions.map((v, i) => (i === 0 ? { ...v, hash: other } : v))
		}));
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.neither
		});
		expect(b.device).toBeNull();
	});

	it('does not set itself up after the server showed it less, until a read that does not find it', async () => {
		const { b, code } = await removed();
		const newest = server.versions.at(-1)!;
		const real = newest.hash;
		newest.hash = b64u(new Uint8Array(32));
		await b.read();
		expect(b.less).toBe(true);
		const before = server.log.length;
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.less
		});
		expect(server.log.slice(before)).toEqual([]);

		newest.hash = real;
		await b.read();
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('shows that it needs setup in a page load with no network', async () => {
		await removed();
		server.down = 'before';
		Object.assign(keys, { on: false, needsSetup: false });
		const again = await Keychain.open(USER, names[1]);
		chains.push(again);
		again.publish(null, null);
		expect(keys.needsSetup).toBe(true);
	});
});

describe('the last way in', () => {
	it('is this device when the list has one device and no passkey recipient', async () => {
		passkey.prf = null;
		const { a } = await turnedOn();
		expect(await lastWayIn(Promise.resolve(a))).toBe(true);
	});

	it('is not this device when a passkey is supported', async () => {
		const { a } = await turnedOn();
		expect(await lastWayIn(Promise.resolve(a))).toBe(false);
	});

	it('is this device when the passkey of the list has no anchor', async () => {
		const { a } = await turnedOn();
		server.anchors.delete(server.newest!.recipients.find((r) => r.kind === 'passkey')!.id);
		await a.read();
		expect(await lastWayIn(Promise.resolve(a))).toBe(true);
	});

	it('is not this device after a read that failed, when the list has a passkey recipient', async () => {
		const { a } = await turnedOn();
		server.down = 'before';
		await a.read();
		expect(keys.list.read).toBe('failed');
		expect(await lastWayIn(Promise.resolve(a))).toBe(false);
	});
});

describe('removing', () => {
	it('"remove" on a device sends one request with the version and the next key, with no prompt', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		as('session-a');
		await a.read();
		const before = server.log.length;
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		expect(await removeDevices([b.device!.id], Promise.resolve(a))).toEqual({ step: 'done' });
		expect(server.log.slice(before).filter((l) => l.startsWith('POST'))).toEqual([
			'POST /api/keys/list'
		]);
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
		expect(server.versions).toHaveLength(3);
		expect(server.records).toHaveLength(2);
		expect(server.records[1]!.parsed.why).toBe('removal');
		expect(a.currentKey()?.id).toBe(server.records[1]!.parsed.key_id);
	});

	it('the removed device learns of it from the list: it deletes its key pairs and keeps its keys', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		const old = b.currentKey()!.id;
		as('session-a');
		await a.read();
		await removeDevices([b.device!.id], Promise.resolve(a));
		as('session-b');
		await b.read();
		expect(b.device).toBeNull();
		expect(b.keyFor(old)).not.toBeNull();
		expect(b.currentKey()).toBeNull();
		expect(keys.needsSetup).toBe(true);
		expect(b.keyFor(server.records[1]!.parsed.key_id)).toBeNull();
	});

	it('a 401 removes nothing', async () => {
		const { a } = await turnedOn();
		server.next.set('GET ', [401]);
		await a.read();
		expect(a.device).not.toBeNull();
	});

	it('a device that is set up again keeps its list and its ids', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		const firstId = b.device!.id;
		as('session-a');
		await a.read();
		await removeDevices([firstId], Promise.resolve(a));
		as('session-b');
		await b.read();
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.device!.ids).toEqual([firstId, b.device!.id]);
		expect(b.versions[0]!.version.version).toBe(1);
		expect(b.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);

		// A record that its old id signed still counts as its own for the wait.
		const facts = b.deviceFacts();
		const first = facts.records[0]!.record;
		const mine = { ...first, key_id: 'mine', check: 'mine', from: first.key_id, by: firstId };
		const theirs = { ...mine, key_id: 'theirs', check: 'theirs', why: 'cannot' as const };
		theirs.by = a.device!.id;
		const records = [
			...facts.records,
			{ record: { ...mine, why: 'age' as const }, signed: true },
			{ record: theirs, signed: true }
		];
		expect(rules.bars(rules, { ...facts, records }, theirs)).toBe(true);
		expect(rules.bars(rules, { ...facts, records, ids: [b.device!.id] }, theirs)).toBe(false);
	});

	it('"remove" on a passkey asks a passkey of the list first', async () => {
		const { a } = await turnedOn();
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		const second = await FakePasskey.make('passkey-2', true);
		server.passkeys.push(second.entry);
		vi.mocked(navigator.credentials.get).mockImplementation(prompts(passkey, second));
		const finishing = await finishSetup(second.id, Promise.resolve(a));
		if (!('confirm' in finishing)) throw new Error('no proof');
		expect(await finishing.confirm({ kind: 'passkey' })).toEqual({ step: 'done' });
		expect(server.newest!.passkeys.map((p) => p.id)).toEqual([passkey.id, second.id]);
		const asked = vi.mocked(navigator.credentials.get).mock.calls.length;
		expect(asked).toBe(prompted + 2);
		expect(await removePasskey(second.id, Promise.resolve(a))).toEqual({ step: 'done' });
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(asked + 1);
		expect(server.newest!.passkeys.map((p) => p.id)).toEqual([passkey.id]);
		expect(server.newest!.recipients.filter((r) => r.kind === 'passkey')).toHaveLength(1);
	});
});

describe('the recovery code', () => {
	it('a new code sends nothing before "I saved it", and then replaces the old one', async () => {
		const { a, code } = await turnedOn();
		const before = server.log.length;
		const shown = await newRecoveryCode(Promise.resolve(a));
		expect(server.log.length).toBe(before);
		expect(await shown!.save()).toEqual({ step: 'done' });
		const b = await device('session-b');
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({
			step: 'failed',
			line: LINES.codeWrong
		});
		expect(await setUpFromCode(shown!.code, Promise.resolve(b))).toEqual({ step: 'done' });
		expect(b.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);
	});

	it('after an answer that is no 200, the frame says that the old code still works', async () => {
		const { a } = await turnedOn();
		const shown = await newRecoveryCode(Promise.resolve(a));
		server.next.set('POST /list', [422]);
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.notSaved });
	});

	it('a try with no answer says that the server was not reached, and no later read sends it', async () => {
		const { a, code } = await turnedOn();
		const shown = await newRecoveryCode(Promise.resolve(a));
		server.next.set('POST /list', [0]);
		cut('POST /api/keys/list');
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.reach });
		mend();
		expect(await a.db.get('sent')).toBeNull();
		const from = server.log.length;
		await a.read();
		expect(server.log.slice(from).filter((l) => l.startsWith('POST'))).toEqual([]);
		expect(server.versions).toHaveLength(1);
		const b = await device('session-b');
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('after a closed prompt, "I saved it" asks the passkey again and saves the code', async () => {
		const { a } = await turnedOn();
		const shown = await newRecoveryCode(Promise.resolve(a));
		passkey.answers = false;
		expect(await shown!.save()).toEqual({ step: 'cancelled' });
		passkey.answers = true;
		expect(await shown!.save()).toEqual({ step: 'done' });
		const b = await device('session-b');
		expect(await setUpFromCode(shown!.code, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('the prompt for an approval allows the passkeys of the list, also when the server lists none', async () => {
		const { a } = await turnedOn();
		server.passkeys = [];
		const asked = vi.mocked(navigator.credentials.get);
		const shown = await newRecoveryCode(Promise.resolve(a));
		await shown!.save();
		const allowed = asked.mock.lastCall![0]!.publicKey!.allowCredentials!;
		expect(allowed.map((c) => b64u(new Uint8Array(c.id as ArrayBuffer)))).toEqual([passkey.id]);
	});

	it.each([
		['a passkey that the list does not have', 'passkey-stranger'],
		['a passkey with the id of a listed one and another key', 'passkey-1']
	])('an approval by %s is not accepted, and no version is signed', async (_, name) => {
		const { a } = await turnedOn();
		const other = await FakePasskey.make(name, true);
		vi.mocked(navigator.credentials.get).mockImplementation((options) => other.get(options!));
		const before = server.log.length;
		const shown = await newRecoveryCode(Promise.resolve(a));
		expect(await shown!.save()).toEqual({ step: 'failed', line: LINES.rejected });
		expect(await removePasskey(passkey.id, Promise.resolve(a))).toEqual({
			step: 'failed',
			line: LINES.rejected
		});
		expect(server.log.slice(before).filter((l) => l.startsWith('POST'))).toEqual([]);
		expect(server.versions).toHaveLength(1);
	});

	it('after a closed prompt, "confirm with another passkey" asks again and adds the passkey', async () => {
		const { a } = await turnedOn();
		const second = await FakePasskey.make('passkey-2', true);
		server.passkeys.push(second.entry);
		vi.mocked(navigator.credentials.get).mockImplementation(prompts(passkey, second));
		const finishing = await finishSetup(second.id, Promise.resolve(a));
		if (!('confirm' in finishing)) throw new Error('no proof');
		passkey.answers = false;
		expect(await finishing.confirm({ kind: 'passkey' })).toEqual({ step: 'cancelled' });
		passkey.answers = true;
		expect(await finishing.confirm({ kind: 'passkey' })).toEqual({ step: 'done' });
		const b = await device('session-b');
		expect(await setUpFromPasskey(second.prf!, Promise.resolve(b))).toEqual({ step: 'done' });
	});

	it('"finish setup" with the recovery code approves with the code', async () => {
		const { a, code } = await turnedOn();
		const second = await FakePasskey.make('passkey-2', true);
		server.passkeys.push(second.entry);
		vi.mocked(navigator.credentials.get).mockImplementation(prompts(second));
		const finishing = await finishSetup(second.id, Promise.resolve(a));
		if (!('confirm' in finishing)) throw new Error('no proof');
		expect(await finishing.confirm({ kind: 'code', typed: 'wrong' })).toEqual({
			step: 'failed',
			line: LINES.codeWrong
		});
		expect(await finishing.confirm({ kind: 'code', typed: code })).toEqual({ step: 'done' });
		const approval = server.versions.at(-1)!.approval as { by: string };
		expect(approval.by).toBe(
			server.versions[0]!.parsed.recipients.find((r) => r.kind === 'code')!.id
		);
		const b = await device('session-b');
		expect(await setUpFromPasskey(second.prf!, Promise.resolve(b))).toEqual({ step: 'done' });
	});
});

describe('whose records a device has', () => {
	it('opens them for their owner, whoever the page names, and deletes none', async () => {
		const { a } = await turnedOn();
		const key = a.currentKey()!.id;
		const other = await Keychain.open('user-2', names[0]);
		chains.push(other);
		expect(other.user).toBe(USER);
		expect(other.on).toBe(true);
		expect(other.device?.id).toBe(a.device!.id);
		expect(other.keyFor(key)).not.toBeNull();
	});

	it('keeps `on` for its owner on a device that is not set up, and the ids of one that was removed', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await b.read();
		const unset = await Keychain.open('user-2', names[1]);
		chains.push(unset);
		expect([unset.user, unset.on]).toEqual([USER, true]);

		await setUpFromCode(code, Promise.resolve(b));
		const id = b.device!.id;
		as('session-a');
		await a.read();
		await removeDevices([id], Promise.resolve(a));
		as('session-b');
		await b.read();
		const removed = await Keychain.open('user-2', names[1]);
		chains.push(removed);
		expect([removed.user, removed.formerIds]).toEqual([USER, [id]]);
	});
});

describe('what the server shows', () => {
	it('a version that the server changed by one byte is not taken', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		const v2 = server.versions[1]!;
		v2.bytes = b64u(text(v2.text.replace('"version":2', '"version":2 ')));
		as('session-a');
		await a.read();
		expect(a.versions).toHaveLength(1);
		expect(keys.problem).toEqual({ kind: 'less' });
	});

	it('an older list than the device verified is the problem "less"', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		as('session-a');
		await a.read();
		expect(a.versions).toHaveLength(2);
		server.versions.pop();
		await a.read();
		expect(keys.problem).toEqual({ kind: 'less' });
		const sent = server.log.length;
		await a.read();
		expect(server.log.slice(sent).every((l) => l.startsWith('GET'))).toBe(true);
	});

	it('after the server showed less, the device refuses each action until a read that does not find it', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		as('session-a');
		await a.read();
		const newest = server.versions[1]!;
		const real = newest.hash;
		newest.hash = b64u(new Uint8Array(32));
		server.time += AGE_SECONDS;
		await a.read();
		const refused = { step: 'failed', line: LINES.less };
		const before = server.log.length;
		expect(await removeDevices([b.device!.id], Promise.resolve(a))).toEqual(refused);
		expect(await finishSetup(passkey.id, Promise.resolve(a))).toEqual(refused);
		server.down = 'before';
		await a.read();
		server.down = 'no';
		expect(a.less).toBe(true);
		expect(a.currentKey()).toBeNull();
		expect(server.log.slice(before).every((l) => l.startsWith('GET'))).toBe(true);

		newest.hash = real;
		await a.read();
		expect(keys.problem).toBeNull();
		expect(server.records.map((r) => r.parsed.why)).toEqual(['first', 'age']);
		expect(a.currentKey()?.id).toBe(server.records[1]!.parsed.key_id);
	});

	async function show(shown: KeyRecord, sig: string) {
		const bytes = encodeRecord(shown);
		server.records[shown.n - 1] = {
			n: shown.n,
			bytes: b64u(bytes),
			sig,
			text: new TextDecoder().decode(bytes),
			parsed: shown,
			hash: b64u(await sha256(bytes))
		};
	}

	it.each([
		['key id', { check: b64u(new Uint8Array(32)) }],
		['check', { key_id: '0123456789abcdef' }]
	])(
		'a record with the %s of an earlier record is the problem "less", and is not stored',
		async (_, other) => {
			const { a } = await turnedOn();
			const first = server.records[0]!;
			const link = b64u(new Uint8Array(48));
			const from = first.parsed.key_id;
			const again = { ...first.parsed, ...other, n: 2, prev: first.hash, from, link };
			await show(again, first.sig);
			await a.read();
			expect(keys.problem).toEqual({ kind: 'less' });
			expect(a.records).toHaveLength(1);
			expect((await a.db.get('series'))!.records).toHaveLength(1);
		}
	);

	it('another record for a key that this device made is the problem "less", and the device does not encrypt with that key', async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		await setUpFromCode(code, Promise.resolve(b));
		as('session-a');
		await a.read();
		// The record that the server shows has a list version after any removal.
		server.after = async (request) => {
			if (request !== 'POST /api/keys/user') return;
			server.after = null;
			const made = server.records.at(-1)!;
			await show({ ...made.parsed, list: 9 }, made.sig);
		};
		server.time += AGE_SECONDS;
		await a.read();
		expect(server.records).toHaveLength(2);
		expect(keys.problem).toEqual({ kind: 'less' });
		expect(a.records.map((r) => r.hash)).not.toContain(server.records[1]!.hash);
		expect(a.currentKey()?.id).not.toBe(server.records[1]!.parsed.key_id);
	});

	it('a 404 for a device that has `on` is the problem "less"', async () => {
		const { a } = await turnedOn();
		server.offered = false;
		await a.read();
		expect(keys.problem).toEqual({ kind: 'less' });
		expect(keys.list.read).toBe('none');
	});

	it('a device with no list draws the list that the server shows, and takes none of it', async () => {
		const { a } = await turnedOn();
		const b = await device('session-b');
		await b.read();
		expect(keys.needsSetup).toBe(true);
		expect(keys.list.read).toBe('answered');
		expect(keys.list.device).toBeNull();
		expect(keys.list.devices.map((d) => d.recipient)).toEqual([a.device!.id]);
		expect(keys.list.devices[0]!.sessions).toEqual(['session-a']);
		expect(keys.list.passkeys).toEqual([
			{ id: passkey.id, approves: true, supported: true, deleted: false }
		]);
		expect(b.versions).toHaveLength(0);
		expect(await b.db.get('device')).toBeNull();
	});

	it('a passkey of the list that the account does not have is deleted, by the same read', async () => {
		const { a } = await turnedOn();
		expect(keys.list.passkeys).toMatchObject([{ id: passkey.id, deleted: false }]);
		server.passkeys = [];
		await a.read();
		expect(keys.list.passkeys).toMatchObject([{ id: passkey.id, approves: true, deleted: true }]);
	});

	it('a 404 for a person with no list means that the server offers none', async () => {
		const a = await device('session-a');
		server.offered = false;
		await a.read();
		expect(keys.offered).toBe(false);
		expect(keys.problem).toBeNull();
	});

	it('a bind that the server refuses in every round is logged, and the read publishes the list', async () => {
		const { a } = await turnedOn();
		as('session-c');
		server.next.set('POST /session', [403, 403, 403]);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		keys.list = NO_LIST;
		const before = server.log.length;
		await a.read();
		expect(keys.list.read).toBe('answered');
		expect(keys.list.devices.map((d) => d.recipient)).toEqual([a.device!.id]);
		expect(logged).toHaveBeenCalledTimes(3);
		expect(server.log.slice(before)).toEqual(
			Array(3).fill(['GET /api/keys', 'POST /api/keys/session']).flat()
		);
	});

	it('a bind with no answer is not logged, and the next round binds', async () => {
		const { a } = await turnedOn();
		as('session-c');
		server.next.set('POST /session', [0]);
		const logged = vi.spyOn(console, 'error');
		await a.read();
		expect(server.bound.get('session-c')).toBe(a.device!.id);
		expect(keys.list.read).toBe('answered');
		expect(logged).not.toHaveBeenCalled();
	});

	async function laterRead(a: Keychain, settled: () => void) {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const unhandled = vi.fn();
		window.addEventListener('unhandledrejection', unhandled);
		keys.list = NO_LIST;
		a.later(0);
		await vi.waitFor(settled);
		// `unhandledrejection` fires in a later task, so wait a task before checking `unhandled`.
		await new Promise((resolve) => setTimeout(resolve, 20));
		window.removeEventListener('unhandledrejection', unhandled);
		return { logged, unhandled };
	}

	it('a read that `later` starts, and that loses the network in its second round, ends with "failed" and logs nothing', async () => {
		const { a } = await turnedOn();
		as('session-c');
		cut('POST /api/keys/session');
		const { logged, unhandled } = await laterRead(a, () => expect(keys.list.read).toBe('failed'));
		expect(unhandled).not.toHaveBeenCalled();
		expect(logged).not.toHaveBeenCalled();
	});

	it("a read that `later` starts, and that a fault of the code ends, is logged and doesn't leave a rejection", async () => {
		const { a } = await turnedOn();
		const fault = new Error('a fault');
		vi.spyOn(a, 'state').mockRejectedValue(fault);
		const { logged, unhandled } = await laterRead(a, () => expect(keys.list.read).toBe('failed'));
		expect(unhandled).not.toHaveBeenCalled();
		expect(logged).toHaveBeenCalledExactlyOnceWith('reading the keys failed', fault);
	});

	it('two reads at once send one request', async () => {
		const { a } = await turnedOn();
		const before = server.log.length;
		await Promise.all([a.read(), a.read()]);
		expect(server.log.slice(before).filter((l) => l === 'GET /api/keys')).toHaveLength(1);
	});

	it('wipes with the database', async () => {
		await turnedOn();
		const db = await KeyDb.open(names[0]);
		expect(await db.get('device')).not.toBeNull();
		db.close();
	});
});
