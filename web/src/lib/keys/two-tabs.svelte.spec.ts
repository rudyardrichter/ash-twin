import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dropRejection } from '$lib/app/errors';

import { newCode, showCode } from './code';
import { clearKeys, KeyDb, unsharedKey } from './device';
import { b64u, encodeVersion, sha256 } from './encode';
import { AGE_SECONDS } from './rules';
import {
	finishSetup,
	newRecoveryCode,
	removeDevices,
	removePasskey,
	setUpFromCode,
	setUpFromPasskey,
	turnOn
} from './setup';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

const USER = 'user-1';

const fake = vi.hoisted(() => ({
	session: { id: 'session-a', label: 'Chrome on Android' },
	passkeys: [] as { id: string; last_used_at: number | null }[]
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

function as(session: string) {
	server.session = session;
	fake.session = { id: session, label: `Browser ${session}` };
}

function database(): string {
	const name = `two-tabs-${crypto.randomUUID()}`;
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

const view = (c: Keychain) => ({
	versions: c.versions.map((v) => v.hash),
	series: c.records.map((r) => r.hash),
	key: c.currentKey()?.id ?? null,
	setUp: c.setUp
});

type View = ReturnType<typeof view>;

async function stored(session: string, name: string): Promise<View> {
	const next = await tab(session, name);
	const seen = view(next);
	next.stop();
	return seen;
}

function startsWith(chain: string[], start: string[]): boolean {
	return start.every((hash, i) => chain[i] === hash);
}

async function shownAsBefore(
	state: { versions: number; records: number },
	read: () => Promise<void>
): Promise<void> {
	const { versions, records } = server;
	server.versions = versions.slice(0, state.versions);
	server.records = records.slice(0, state.records);
	try {
		await read();
	} finally {
		server.versions = versions;
		server.records = records;
	}
}

interface Pages {
	name: string;
	session: string;
	first: Keychain;
	second: Keychain;
	b?: Keychain;
	code?: string;
}

async function turnedOn(name = database()): Promise<{ a: Keychain; code: string }> {
	const a = await tab('session-a', name);
	const shown = await turnOn(Promise.resolve(a));
	expect(await shown!.save()).toEqual({ step: 'done' });
	return { a, code: shown!.code };
}

async function twoPagesAndB(): Promise<Pages> {
	const name = database();
	const { a: first, code } = await turnedOn(name);
	const b = await tab('session-b', database());
	expect(await setUpFromCode(code, Promise.resolve(b))).toEqual({ step: 'done' });
	const second = await tab('session-a', name);
	await first.read();
	await second.read();
	return { name, session: 'session-a', first, second, b, code };
}

async function twoNewPages(): Promise<Pages> {
	const { code } = await turnedOn();
	const name = database();
	const first = await tab('session-n', name);
	const second = await tab('session-n', name);
	await second.read();
	return { name, session: 'session-n', first, second, code };
}

interface Writer {
	what: string;
	given: () => Promise<Pages>;
	act: (p: Pages) => Promise<void>;
}

const writers: Writer[] = [
	{
		what: 'turning encryption on',
		given: async () => {
			const name = database();
			const first = await tab('session-a', name);
			const second = await tab('session-a', name);
			await second.read();
			return { name, session: 'session-a', first, second };
		},
		act: async ({ first }) => {
			const shown = await turnOn(Promise.resolve(first));
			expect(await shown!.save()).toEqual({ step: 'done' });
		}
	},
	{
		what: 'a setup from the recovery code',
		given: twoNewPages,
		act: async ({ first, code }) => {
			as('session-n');
			expect(await setUpFromCode(code!, Promise.resolve(first))).toEqual({ step: 'done' });
		}
	},
	{
		what: 'a setup from a passkey',
		given: twoNewPages,
		act: async ({ first }) => {
			as('session-n');
			expect(await setUpFromPasskey(passkey.prf!, Promise.resolve(first))).toEqual({
				step: 'done'
			});
		}
	},
	{
		what: 'a setup that the server refuses',
		given: twoNewPages,
		act: async ({ first, code }) => {
			as('session-n');
			server.next.set('POST /list', [422]);
			expect((await setUpFromCode(code!, Promise.resolve(first))).step).toBe('failed');
		}
	},
	{
		what: 'the removal of another device',
		given: twoPagesAndB,
		act: async ({ first, b }) => {
			as('session-a');
			expect(await removeDevices([b!.device!.id], Promise.resolve(first))).toEqual({
				step: 'done'
			});
		}
	},
	{
		what: 'a new recovery code',
		given: twoPagesAndB,
		act: async ({ first }) => {
			as('session-a');
			const shown = await newRecoveryCode(Promise.resolve(first));
			expect(await shown!.save()).toEqual({ step: 'done' });
		}
	},
	{
		what: 'a passkey added and then removed',
		given: twoPagesAndB,
		act: async ({ first }) => {
			as('session-a');
			const added = await FakePasskey.make('passkey-2', true);
			server.passkeys.push(added.entry);
			vi.mocked(navigator.credentials.get).mockImplementation(prompts(passkey, added));
			const finishing = await finishSetup(added.id, Promise.resolve(first));
			if (!('confirm' in finishing)) throw new Error('no proof');
			expect(await finishing.confirm({ kind: 'passkey' })).toEqual({ step: 'done' });
			expect(await removePasskey(added.id, Promise.resolve(first))).toEqual({ step: 'done' });
		}
	},
	{
		what: "a read that takes another device's version and key",
		given: twoPagesAndB,
		act: async ({ first, b }) => {
			as('session-b');
			await b!.read();
			const shown = await newRecoveryCode(Promise.resolve(b!));
			expect(await shown!.save()).toEqual({ step: 'done' });
			as('session-a');
			await first.read();
		}
	},
	{
		what: 'a read that makes the next key for its age',
		given: twoPagesAndB,
		act: async ({ first }) => {
			as('session-a');
			const before = server.records.length;
			server.time += AGE_SECONDS;
			await first.read();
			expect(server.records).toHaveLength(before + 1);
		}
	},
	{
		what: 'a read that finds that another device removed this one',
		given: twoPagesAndB,
		act: async ({ first, b }) => {
			as('session-b');
			await b!.read();
			expect(await removeDevices([first.device!.id], Promise.resolve(b!))).toEqual({
				step: 'done'
			});
			as('session-a');
			await first.read();
			expect(first.device).toBeNull();
		}
	}
];

beforeEach(async () => {
	server = new FakeServer();
	uninstall = server.install();
	passkey = await FakePasskey.make('passkey-1', true);
	server.passkeys = [passkey.entry];
	fake.passkeys = [{ id: passkey.id, last_used_at: 1 }];
	localStorage.setItem('ashtwin:credential', passkey.id);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
});

afterEach(() => {
	uninstall();
	vi.restoreAllMocks();
	for (const c of chains) c.stop();
	for (const name of names) indexedDB.deleteDatabase(name);
	names = [];
	chains = [];
	localStorage.removeItem('ashtwin:credential');
});

describe('two tabs of one device: each writer of the keys in one, the other after it', () => {
	describe.each(writers)('$what', ({ given, act }) => {
		async function acted() {
			const pages = await given();
			const before = { versions: server.versions.length, records: server.records.length };
			await act(pages);
			const after = await stored(pages.session, pages.name);
			return { ...pages, before, after };
		}

		it('the other page does not act on what it had before, and takes what the first stored', async () => {
			const { second, after } = await acted();
			await vi.waitFor(() => expect(view(second)).toEqual(after));
		});

		it('a read in the other page that the server shows the state from before does not store that state', async () => {
			const { name, session, second, before, after } = await acted();
			as(session);
			await shownAsBefore(before, () => second.read());
			const next = await stored(session, name);
			expect(startsWith(next.versions, after.versions)).toBe(true);
			expect(startsWith(next.series, after.series)).toBe(true);
			expect(view(second).key === null || view(second).key === after.key).toBe(true);
		});

		it('an honest read in the other page stores nothing older', async () => {
			const { name, session, second, after } = await acted();
			as(session);
			await second.read();
			const next = await stored(session, name);
			expect(startsWith(next.versions, after.versions)).toBe(true);
			expect(startsWith(next.series, after.series)).toBe(true);
			expect(next.setUp).toBe(after.setUp);
			expect(view(second)).toEqual(next);
		});
	});

	it('a page whose read is on its way when another page stores a removal does not store its older list', async () => {
		const { name, first, second, b } = await twoPagesAndB();
		const old = second.currentKey()!.id;
		const read = holdNextRead();
		as('session-a');
		const reading = second.read();
		await vi.waitFor(() => expect(read.reached()).toBe(true));
		expect(await removeDevices([b!.device!.id], Promise.resolve(first))).toEqual({
			step: 'done'
		});
		const after = await stored('session-a', name);
		read.release();
		await reading;
		const next = await stored('session-a', name);
		expect(next.versions).toEqual(after.versions);
		expect(next.series).toEqual(after.series);
		expect(second.currentKey()?.id).not.toBe(old);
		await vi.waitFor(() => expect(second.currentKey()?.id).toBe(after.key));
	});

	function holdNextRead(): { reached: () => boolean; release: () => void } {
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let reached = false;
		server.after = async (request) => {
			if (request !== 'GET /api/keys') return;
			server.after = null;
			reached = true;
			await held;
		};
		return { reached: () => reached, release };
	}

	it('a version that another page stored with the number of a removal that this page verified stops the device for good', async () => {
		const { name, first, second, b } = await twoPagesAndB();
		const v2 = server.versions[1]!;
		// Storage doesn't keep a signature, and the page that stored a version
		// verified it.
		const fork = encodeVersion({ ...v2.parsed, version: 3, prev: v2.hash, by: b!.device!.id });
		const forked = { bytes: new TextDecoder().decode(fork), hash: b64u(await sha256(fork)) };
		let posted = false;
		server.after = async (request) => {
			if (request === 'POST /api/keys/list') posted = true;
			if (!posted || request !== 'GET /api/keys') return;
			server.after = null;
			const other = await KeyDb.open(name);
			await other.change('list', (was) => ({ versions: [...was!.versions, forked] }));
			other.close();
		};
		as('session-a');
		await removeDevices([b!.device!.id], Promise.resolve(first));
		await vi.waitFor(() => expect(first.less && second.less).toBe(true));
		expect(first.currentKey()).toBeNull();
		expect(second.currentKey()).toBeNull();
		await first.read();
		expect(first.currentKey()).toBeNull();
		const next = await tab('session-a', name);
		expect(next.less).toBe(true);
		expect(next.currentKey()).toBeNull();
	});

	it("a setup that fails in one page does not undo another page's setup", async () => {
		const { name, first, second, code } = await twoNewPages();
		const read = holdNextRead();
		as('session-n');
		const failing = setUpFromCode(showCode(newCode()), Promise.resolve(second));
		await vi.waitFor(() => expect(read.reached()).toBe(true));
		expect(await setUpFromCode(code!, Promise.resolve(first))).toEqual({ step: 'done' });
		const device = first.device!.id;
		read.release();
		expect((await failing).step).toBe('failed');
		const next = await tab('session-n', name);
		expect(next.device?.id).toBe(device);
		expect(next.setUp).toBe(true);
		await vi.waitFor(() => expect(view(second)).toEqual(view(next)));
	});

	it('a read whose answer came before another page found a wrap gone does not store the older count of stored wraps', async () => {
		const { name, first, second, b } = await twoPagesAndB();
		const key = server.records.at(-1)!.parsed.key_id;
		const read = holdNextRead();
		as('session-a');
		const reading = second.read();
		await vi.waitFor(() => expect(read.reached()).toBe(true));
		server.wraps = server.wraps.filter((w) => w.to !== b!.device!.id);
		server.next.set(`PUT /wraps/${key}/${b!.device!.id}`, [503]);
		server.time += 10;
		await first.read();
		expect(await unsharedKey(name)).toBe(true);
		read.release();
		await reading;
		expect(await unsharedKey(name)).toBe(true);
		const next = await tab('session-a', name);
		expect(next.currentKey()).toBeNull();
	});

	it('a page that had the device record from before a removal and a new setup does not delete the new one', async () => {
		const { name, first, second, b, code } = await twoPagesAndB();
		as('session-b');
		await b!.read();
		expect(await removeDevices([first.device!.id], Promise.resolve(b!))).toEqual({
			step: 'done'
		});
		as('session-a');
		await first.read();
		expect(first.device).toBeNull();
		expect(await setUpFromCode(code!, Promise.resolve(first))).toEqual({ step: 'done' });
		const again = first.device!.id;
		await second.read();
		const next = await tab('session-a', name);
		expect(next.device?.id).toBe(again);
		expect(next.setUp).toBe(true);
	});

	it("a page whose keys another page cleared doesn't give a key and stores nothing", async () => {
		const { name, second } = await twoPagesAndB();
		expect(second.currentKey()).not.toBeNull();
		await clearKeys(name);
		await vi.waitFor(() => expect(second.currentKey()).toBeNull());
		as('session-a');
		await second.read().catch(dropRejection('a page whose database another page cleared'));
		const db = await KeyDb.open(name);
		try {
			const left = await db.snapshot();
			expect(left).toMatchObject({ device: null, list: null, series: null, on: null });
			expect(left.keys).toEqual([]);
		} finally {
			db.close();
		}
	});

	it('the database has no write for the list or the series but `change` and `dropIf`', async () => {
		const db = await KeyDb.open(database());
		const list = { versions: [] };
		const refused = [
			// @ts-expect-error a write of the list reads what another page stored
			() => db.put('list', list),
			// @ts-expect-error a write of the series reads what another page stored
			() => db.drop('series')
		];
		try {
			expect(refused).toHaveLength(2);
			expect(await db.change('list', () => list)).toBe(true);
			expect(await db.dropIf('list', () => true)).toBe(true);
		} finally {
			db.close();
		}
	});
});
