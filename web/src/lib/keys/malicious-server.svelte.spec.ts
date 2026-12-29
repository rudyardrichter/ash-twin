import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { hkdfKey, openLink } from './aead';
import { startAsk, stopAsk } from './ask';
import { askedDb } from './device';
import { b64u, encodeRecord, sha256, text, unb64u, type KeyRecord } from './encode';
import { newRecoveryCode, removeDevices, setUpFromCode, turnOn } from './setup';
import { keys } from './state.svelte';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

const USER = 'user-1';
const LIST = 'POST /api/keys/list';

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

async function device(session: string): Promise<Keychain> {
	const name = `malicious-server-${crypto.randomUUID()}`;
	names.push(name);
	as(session);
	const chain = await Keychain.open(USER, name);
	chains.push(chain);
	return chain;
}

async function turnedOn(): Promise<{ a: Keychain; code: string }> {
	const a = await device('session-a');
	const shown = await turnOn(Promise.resolve(a));
	expect(await shown!.save()).toEqual({ step: 'done' });
	return { a, code: shown!.code };
}

const sent = (request: string) => server.log.filter((l) => l === request).length;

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

describe('a malicious server', () => {
	test("a removed device doesn't get a user key that was made after its removal, also when the server repeats an older record", async () => {
		const { a, code } = await turnedOn();
		const b = await device('session-b');
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		const old = server.records[0]!.parsed;
		const oldBytes = await b.bytesOf(old.key_id);
		expect(oldBytes).not.toBeNull();
		as('session-a');
		await a.read();
		expect(await removeDevices([b.device!.id], Promise.resolve(a))).toEqual({ step: 'done' });
		const removal = server.versions.at(-1)!;
		const next = server.records[1]!;
		expect(removal.parsed.recipients.some((r) => r.id === b.device!.id)).toBe(false);
		expect(a.currentKey()?.id).toBe(next.parsed.key_id);
		expect(b.keyFor(next.parsed.key_id)).toBeNull();

		const repeated: KeyRecord = {
			...old,
			n: 3,
			prev: next.hash,
			from: next.parsed.key_id,
			list: removal.version,
			list_hash: removal.hash,
			why: 'age',
			link: next.parsed.link,
			wraps: []
		};
		const bytes = encodeRecord(repeated);
		server.records.push({
			n: 3,
			bytes: b64u(bytes),
			sig: next.sig,
			text: new TextDecoder().decode(bytes),
			parsed: repeated,
			hash: b64u(await sha256(bytes))
		});
		await a.read();

		const link = server.links.find((l) => l.key === old.key_id && l.to === next.parsed.key_id);
		const got = link
			? await openLink(await hkdfKey(oldBytes!), unb64u(link.bytes)!, unb64u(next.parsed.check)!)
			: null;
		expect(got).toBeNull();
	});

	test('a device that asks does not send a public key that the server lists for the passkey that it made', async () => {
		const n = await device('session-n');
		const made = await FakePasskey.make('passkey-n', true);
		const theirs = await FakePasskey.make('passkey-of-the-server', false);
		fake.passkeys = [{ id: made.id, alg: -7, publicKey: theirs.entry.key, last_used_at: null }];
		await startAsk({ id: made.id, output: made.prf!.slice().buffer }, Promise.resolve(n));
		expect(server.asks).toHaveLength(1);
		expect(server.asks[0]!.passkey?.key).not.toBe(theirs.entry.key);
	});

	test('a device signs no version after the server showed less than it verified', async () => {
		const { a } = await turnedOn();
		server.versions[0]!.hash = b64u(await sha256(text('another version')));
		await a.read();
		expect(keys.problem).toEqual({ kind: 'less' });
		const before = sent(LIST);
		const shown = await newRecoveryCode(Promise.resolve(a));
		await shown!.save();
		expect(sent(LIST)).toBe(before);
	});

	test("a device doesn't give a key to encrypt with after the server showed less than it verified", async () => {
		const { a } = await turnedOn();
		expect(a.currentKey()).not.toBeNull();
		server.versions[0]!.hash = b64u(await sha256(text('another version')));
		await a.read();
		expect(keys.problem).toEqual({ kind: 'less' });
		expect(a.currentKey()).toBeNull();
	});

	test('a device signs no version with an approval by a passkey that its list does not have', async () => {
		const { a } = await turnedOn();
		const stranger = await FakePasskey.make('passkey-stranger', true);
		expect(a.newest!.version.passkeys.map((p) => p.id)).toEqual([passkey.id]);
		server.passkeys = [];
		vi.mocked(navigator.credentials.get).mockImplementation(prompts(stranger));
		const before = sent(LIST);
		const shown = await newRecoveryCode(Promise.resolve(a));
		await shown!.save();
		expect(sent(LIST)).toBe(before);
	});
});
