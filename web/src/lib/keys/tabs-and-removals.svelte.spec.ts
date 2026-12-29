import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { stopAsk } from './ask';
import { askedDb, type DeviceRecord } from './device';
import { b64u, encodeVersion, LABEL, sha256, sign, type Recipient, type Version } from './encode';
import { removeDevices, setUpFromCode, turnOn } from './setup';
import { keys } from './state.svelte';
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
	const name = `tabs-and-removals-${crypto.randomUUID()}`;
	names.push(name);
	return name;
}

/** A second call with one name is a second tab of that device. */
async function tab(session: string, name: string): Promise<Keychain> {
	as(session);
	const chain = await Keychain.open(USER, name);
	chains.push(chain);
	return chain;
}

async function turnedOn(name = database()): Promise<{ a: Keychain; code: string }> {
	const a = await tab('session-a', name);
	const shown = await turnOn(Promise.resolve(a));
	expect(await shown!.save()).toEqual({ step: 'done' });
	return { a, code: shown!.code };
}

async function shownAsBefore(back: number, read: () => Promise<void>): Promise<void> {
	const { versions, records } = server;
	server.versions = versions.slice(0, -back);
	server.records = records.slice(0, -back);
	try {
		await read();
	} finally {
		server.versions = versions;
		server.records = records;
	}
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

describe('two tabs of one device', () => {
	async function removedInOneTab() {
		const name = database();
		const { a: first, code } = await turnedOn(name);
		const b = await tab('session-b', database());
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		const second = await tab('session-a', name);
		await first.read();
		await second.read();
		const old = server.records.at(-1)!.parsed.key_id;
		expect(second.currentKey()?.id).toBe(old);
		expect(await removeDevices([b.device!.id], Promise.resolve(first))).toEqual({ step: 'done' });
		const removal = server.versions.at(-1)!;
		expect(removal.parsed.recipients.some((r) => r.id === b.device!.id)).toBe(false);
		expect(first.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);
		return { name, second, old, removal };
	}

	test('a read in a tab that the server shows an older list does not write that list over the removal that the device stored', async () => {
		const { name, second, removal } = await removedInOneTab();
		await shownAsBefore(1, () => second.read());
		const next = await tab('session-a', name);
		expect(next.newest?.version.version).toBe(removal.version);
		expect(next.keyFor(server.records.at(-1)!.parsed.key_id)).not.toBeNull();
	});

	test('a tab does not encrypt with the key from before a removal that another tab of the device verified and stored', async () => {
		const { second, old } = await removedInOneTab();
		await shownAsBefore(1, () => second.read());
		expect(second.currentKey()?.id).not.toBe(old);
	});

	test('a tab stops encrypting with the key from before a removal once another tab of the device has stored it, with no read of its own', async () => {
		const { second, old } = await removedInOneTab();
		await vi.waitFor(() => expect(second.currentKey()?.id).not.toBe(old));
	});

	test('a read in a tab that is not set up does not delete the list that a setup in another tab stored', async () => {
		const { code } = await turnedOn();
		const name = database();
		const first = await tab('session-n', name);
		const second = await tab('session-n', name);
		await second.read();
		expect(await setUpFromCode(code, Promise.resolve(first))).toEqual({ step: 'done' });
		expect(first.setUp).toBe(true);
		await second.read();
		const next = await tab('session-n', name);
		expect(next.setUp).toBe(true);
	});
});

describe('the server shows a device that made a removal what the removed device signed', () => {
	type Stored = FakeServer['versions'][number];

	/** With the recipients of `base`, the version doesn't require approval. */
	async function signedBy(
		b: DeviceRecord,
		base: Stored,
		recipients?: Recipient[]
	): Promise<Stored> {
		const parsed: Version = {
			...base.parsed,
			version: base.version + 1,
			prev: base.hash,
			nonce: `${b.id}@${base.version + 1}`,
			by: b.id,
			recipients: recipients ?? base.parsed.recipients
		};
		const bytes = encodeVersion(parsed);
		return {
			version: parsed.version,
			bytes: b64u(bytes),
			sig: b64u(await sign(b.ecdsa, LABEL.list, bytes)),
			approval: null,
			proof: null,
			hash: b64u(await sha256(bytes)),
			text: new TextDecoder().decode(bytes),
			parsed
		};
	}

	async function atVersion2() {
		const name = database();
		const { a, code } = await turnedOn(name);
		const b = await tab('session-b', database());
		expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
		as('session-a');
		await a.read();
		const old = server.records[0]!.parsed.key_id;
		expect(a.currentKey()?.id).toBe(old);
		return { name, code, a, b: b.device!, old, v2: server.versions[1]! };
	}

	function afterTheRemoval(then: () => void | Promise<void>): void {
		server.after = async (request) => {
			if (request !== 'POST /api/keys/list') return;
			server.after = null;
			await then();
		};
	}

	function showsInstead(fork: Stored): void {
		server.versions = [server.versions[0]!, server.versions[1]!, fork];
		server.records = server.records.slice(0, 1);
	}

	async function reloaded(name: string): Promise<Keychain> {
		const next = await tab('session-a', name);
		await next.read();
		return next;
	}

	const stored = async (c: Keychain) => (await c.db.get('list'))?.versions.map((v) => v.hash);
	const linksFrom = (key: string) => server.links.filter((l) => l.key === key);

	test('a device that made a removal does not take the version with that number that the removed device signed', async () => {
		const { name, a, b, old, v2 } = await atVersion2();
		const fork = await signedBy(b, v2);
		afterTheRemoval(() => showsInstead(fork));
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		await a.read();
		expect(a.currentKey()?.id).not.toBe(old);
		expect(a.versions.map((v) => v.hash)).not.toContain(fork.hash);
		expect(await stored(a)).not.toContain(fork.hash);
		expect(linksFrom(old)).toEqual([]);
		expect((await reloaded(name)).currentKey()?.id).not.toBe(old);
	});

	test('a device whose removal the server refused after it took the version with that number that the removed device signed removes it on top of that version', async () => {
		const { a, b, old, v2 } = await atVersion2();
		server.versions.push(await signedBy(b, v2));
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		const removal = server.versions.at(-1)!;
		expect(removal.version).toBe(4);
		expect(removal.parsed.recipients.some((r) => r.id === b.id)).toBe(false);
		expect(a.newest?.hash).toBe(removal.hash);
		expect(a.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);
		expect(a.currentKey()?.id).not.toBe(old);
	});

	test('a device that took the version with the number of its removal that the removed device signed, while the removal was on its way, does not encrypt under the key from before it', async () => {
		const { name, a, b, old, v2 } = await atVersion2();
		const fork = await signedBy(b, v2);
		afterTheRemoval(async () => {
			showsInstead(fork);
			await a.read();
		});
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		await a.read();
		expect(a.currentKey()?.id).not.toBe(old);
		expect(linksFrom(old)).toEqual([]);
		expect((await reloaded(name)).currentKey()?.id).not.toBe(old);
	});

	test('a device that read its removal once does not take the version with that number that the removed device signed after a reload', async () => {
		const { name, a, b, old, v2 } = await atVersion2();
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		expect(a.currentKey()?.id).not.toBe(old);
		a.stop();
		const fork = await signedBy(b, v2);
		showsInstead(fork);
		const next = await reloaded(name);
		expect(next.currentKey()?.id).not.toBe(old);
		expect(next.versions.map((v) => v.hash)).not.toContain(fork.hash);
		expect(await stored(next)).not.toContain(fork.hash);
	});

	test('a device that made a removal does not take a version 4 that the removed device signed on top of it with the list from before', async () => {
		const { name, a, b, old, v2 } = await atVersion2();
		afterTheRemoval(async () => {
			server.versions.push(await signedBy(b, server.versions.at(-1)!, v2.parsed.recipients));
		});
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		const back = server.versions.at(-1)!;
		expect(a.currentKey()?.id).not.toBe(old);
		expect(a.versions.map((v) => v.hash)).not.toContain(back.hash);
		expect(linksFrom(old)).toEqual([]);
		a.stop();
		showsInstead(await signedBy(b, v2));
		expect((await reloaded(name)).currentKey()?.id).not.toBe(old);
	});

	test('a device whose removal the server refuses each time with a newer version that the removed device signed does not show the removed device as removed', async () => {
		const { a, b } = await atVersion2();
		const answers = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const removal = init?.method === 'POST' && String(input).endsWith('/api/keys/list');
			if (removal) server.versions.push(await signedBy(b, server.versions.at(-1)!));
			return answers(input, init);
		};
		try {
			expect((await removeDevices([b.id], Promise.resolve(a))).step).toBe('failed');
		} finally {
			globalThis.fetch = answers;
		}
		expect(server.versions.at(-1)!.parsed.by).toBe(b.id);
		expect(a.newest?.version.recipients.some((r) => r.id === b.id)).toBe(true);
		expect(keys.list.devices.map((d) => d.recipient)).toContain(b.id);
	});

	test('a device that verified a removal in an answer whose next version does not verify does not take the version with that number that the removed device signed after a reload', async () => {
		const { name, code, a, b, old } = await atVersion2();
		const c = await tab('session-c', database());
		expect(await setUpFromCode(code, Promise.resolve(c))).toEqual({ step: 'done' });
		expect(await removeDevices([b.id], Promise.resolve(c))).toEqual({ step: 'done' });
		const v3 = server.versions[2]!;
		const removal = server.versions[3]!;
		server.versions.push(await signedBy(b, removal, v3.parsed.recipients));
		as('session-a');
		await a.read();
		expect(a.versions.map((v) => v.hash)).toContain(removal.hash);
		expect(a.currentKey()?.id).not.toBe(old);
		a.stop();
		server.versions = [...server.versions.slice(0, 3), await signedBy(b, v3)];
		server.records = server.records.slice(0, 1);
		expect((await reloaded(name)).currentKey()?.id).not.toBe(old);
	});

	function holds(request: (r: string) => boolean): { reached: () => boolean; release: () => void } {
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let reached = false;
		server.after = async (r) => {
			if (!request(r)) return;
			server.after = null;
			reached = true;
			await held;
		};
		return { reached: () => reached, release };
	}

	test('a page whose read is held while it removes two devices does not seal a newer key under the key from before the removals', async () => {
		const { code, a, b, old } = await atVersion2();
		const c = await tab('session-c', database());
		expect(await setUpFromCode(code, Promise.resolve(c))).toEqual({ step: 'done' });
		const third = c.device!.id;
		as('session-a');
		await a.read();
		server.wraps = server.wraps.filter((w) => w.to !== third);
		const put = holds((r) => r.startsWith('PUT /api/keys/wraps/'));
		const reading = a.read();
		await vi.waitFor(() => expect(put.reached()).toBe(true));
		const first = removeDevices([b.id], Promise.resolve(a));
		await vi.waitFor(() => expect(server.versions).toHaveLength(4));
		const second = removeDevices([third], Promise.resolve(a));
		await vi.waitFor(() => expect(server.versions).toHaveLength(5));
		put.release();
		await reading;
		expect(await first).toEqual({ step: 'done' });
		expect(await second).toEqual({ step: 'done' });
		const removal = server.records[1]!.parsed.key_id;
		expect(linksFrom(old).map((l) => l.to)).not.toContain(removal);
	});

	test('a read whose answer is from before a removal that its page made does not show less', async () => {
		const { a, b, old } = await atVersion2();
		const get = holds((r) => r === 'GET /api/keys');
		const reading = a.read();
		await vi.waitFor(() => expect(get.reached()).toBe(true));
		const removing = removeDevices([b.id], Promise.resolve(a));
		await vi.waitFor(() => expect(server.versions).toHaveLength(3));
		get.release();
		await reading;
		expect(await removing).toEqual({ step: 'done' });
		expect(a.less).toBe(false);
		expect(keys.problem).not.toEqual({ kind: 'less' });
		expect(a.currentKey()?.id).not.toBe(old);
	});

	test('a device gives a sender no key from before its removal once the server took it', async () => {
		const { a, b, old } = await atVersion2();
		let taken = false;
		afterTheRemoval(() => {
			taken = true;
		});
		const seen: (string | undefined)[] = [];
		const digest = crypto.subtle.digest.bind(crypto.subtle);
		vi.spyOn(crypto.subtle, 'digest').mockImplementation((...args) => {
			if (taken) seen.push(a.currentKey()?.id);
			return digest(...args);
		});
		expect(await removeDevices([b.id], Promise.resolve(a))).toEqual({ step: 'done' });
		expect(seen.length).toBeGreaterThan(0);
		expect(seen).not.toContain(old);
	});
});
