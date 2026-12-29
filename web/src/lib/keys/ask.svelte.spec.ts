import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readState, type ListBody } from './api';
import type { AnswerShown, AskShown } from './ask';
import { askedDb, KeyDb } from './device';
import { b64u, parseRecord, signedBytes, text, unb64u } from './encode';
import { LINES } from './lines';
import { AGE_SECONDS, rules } from './rules';
import {
	makePairs,
	removeDevices,
	setUpFromCode,
	setUpFromPasskey,
	takeList,
	turnOn
} from './setup';
import { keys, type Ask } from './state.svelte';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

type AskModule = typeof import('./ask');

const USER = 'user-1';
const DAY_MS = 24 * 60 * 60 * 1000;
const MISMATCH = "That code doesn't match. Try again.";
const UNFINISHED = "Setup didn't finish. Try again.";
const LIMIT = 'Too many tries today. Use your passkey or your recovery code.';
const NO_KEY =
	"Couldn't set up this device. The other device couldn't share your key. Try another way.";
const GONE = 'That device is no longer asking to be set up.';
const CANNOT =
	"This device can't share your key right now. Use another device, or set up that device with your recovery code.";

interface Row {
	id: string;
	alg: number;
	publicKey: string;
	last_used_at: number | null;
}

const fake = vi.hoisted(() => ({
	session: { id: 'session-o', label: 'Safari on macOS' },
	passkeys: [] as Row[]
}));
const feed = vi.hoisted(() => ({ open: false, opens: 0 }));
const here = vi.hoisted(() => ({ chain: null as unknown }));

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
vi.mock('$lib/api/feed', () => ({ feedOpen: () => feed.open, feedOpens: () => feed.opens }));
// A tick has no caller to give it a keychain, so it reads for the one of its page.
vi.mock('./sync', async (original) => ({
	...(await original<typeof import('./sync')>()),
	chain: () => Promise.resolve(here.chain)
}));

const LABELS: Record<string, string> = {
	'session-o': 'Safari on macOS',
	'session-n': 'Firefox on Windows'
};

let server: FakeServer;
let uninstall: () => void;
let passkey: FakePasskey;
let names: string[] = [];
let chains: Keychain[] = [];
let loads = 0;
let versions: ListBody[] = [];

/** Each device is a page of its own, so each has its own copy of the module. */
async function page(): Promise<AskModule> {
	const path = `./ask.ts?page=${++loads}`;
	return (await import(/* @vite-ignore */ path)) as AskModule;
}

function as(session: string) {
	server.session = session;
	fake.session = { id: session, label: LABELS[session] ?? session };
}

function serve(): FakeServer {
	const made = new FakeServer();
	const restore = made.install();
	const inner = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		if (String(input).endsWith('/api/keys/list')) {
			versions.push(JSON.parse(String(init?.body)) as ListBody);
		}
		return inner(input, init);
	};
	uninstall = restore;
	return made;
}

function later(ms: number) {
	vi.setSystemTime(Date.now() + ms);
	server.time += Math.floor(ms / 1000);
}

/** One end of an ask. */
class End {
	asks: AskShown = { is: 'idle' };
	answers: AnswerShown = { is: 'typing', line: null };

	private constructor(
		readonly session: string,
		readonly name: string,
		readonly c: Keychain,
		readonly ask: AskModule
	) {
		ask.watchAsk((shown) => (this.asks = shown));
		ask.watchAnswer((shown) => (this.answers = shown));
	}

	/** A page reads the keys as it loads, and resumes from an `ask` record. */
	static async of(session: string, name = `ask-spec-${crypto.randomUUID()}`): Promise<End> {
		if (!names.includes(name)) names.push(name);
		as(session);
		const c = await Keychain.open(USER, name);
		chains.push(c);
		await c.read();
		const end = new End(session, name, c, await page());
		await end.ask.resumeAsk(end.from);
		return end;
	}

	get from(): Promise<Keychain> {
		return Promise.resolve(this.c);
	}

	reload(): Promise<End> {
		return End.of(this.session, this.name);
	}

	/** A frame of the feed, or a tick of a device with no feed. */
	async frame(): Promise<void> {
		as(this.session);
		await this.ask.readAsks(this.from);
	}

	async start(enrolled: Parameters<AskModule['startAsk']>[0] = null): Promise<string> {
		as(this.session);
		await this.ask.startAsk(enrolled, this.from);
		return this.asks.is === 'asking' ? this.asks.digits : '';
	}

	get digits(): string {
		if (this.asks.is !== 'asking') throw new Error(`the device shows ${this.asks.is}`);
		return this.asks.digits;
	}

	async answer(digits: string): Promise<void> {
		as(this.session);
		await this.ask.readAsks(this.from);
		await this.ask.answerAsk(theAsk(this.session), digits, this.from);
	}

	async share(): Promise<void> {
		as(this.session);
		await this.ask.shareKey();
	}

	get setUp(): boolean {
		return this.c.device !== null && rules.setUp(rules, this.c.deviceFacts());
	}

	async record(): Promise<Record<string, unknown> | null> {
		return (await this.c.db.get('ask')) as Record<string, unknown> | null;
	}
}

const theAsk = (but: string): Ask | null => server.shown.find((a) => a.session !== but) ?? null;

async function turnedOn(): Promise<{ o: End; code: string }> {
	const o = await End.of('session-o');
	const shown = await turnOn(o.from);
	expect(await shown!.save()).toEqual({ step: 'done' });
	return { o, code: shown!.code };
}

async function exchange(n: End, o: End, digits: string): Promise<void> {
	await o.answer(digits);
	await n.frame();
	await o.frame();
}

async function confirmed(): Promise<{ o: End; n: End; code: string }> {
	const { o, code } = await turnedOn();
	const n = await End.of('session-n');
	await exchange(n, o, await n.start());
	expect(o.answers).toEqual({ is: 'verified', line: null });
	return { o, n, code };
}

const wrong = (digits: string) => (digits === '111111' ? '222222' : '111111');
const sent = (route: RegExp) => server.log.filter((l) => route.test(l));
const answers = () => sent(/^PUT \/api\/keys\/asks\/\w+\/answer$/);
const newDevice = () => server.newest!.recipients.find((r) => r.label === LABELS['session-n'])!;

async function secondPasskey(): Promise<FakePasskey> {
	const made = await FakePasskey.make('passkey-2', true);
	server.passkeys.push(made.entry);
	fake.passkeys.push({ id: made.id, alg: -7, publicKey: made.entry.key, last_used_at: null });
	vi.mocked(navigator.credentials.get).mockImplementation(prompts(passkey, made));
	return made;
}

/** What `admit` gives after an enroll that made `made`. */
const enrolled = (made: FakePasskey) => ({
	id: made.id,
	output: made.prf!.buffer,
	made: { publicKey: made.entry.key, alg: -7 }
});

/** `on` makes each wrap for `to` under a key that `to` doesn't have, until the
    returned function is called. */
async function blind(on: Keychain, to: Keychain): Promise<() => void> {
	const other = (await crypto.subtle.generateKey('X25519', true, ['deriveBits'])) as CryptoKeyPair;
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey));
	const entry = on.newest!.version.recipients.find((r) => r.id === to.device!.id)!;
	const real = entry.x25519;
	entry.x25519 = b64u(raw);
	return () => (entry.x25519 = real);
}

async function two(): Promise<{ a: End; b: End }> {
	const { o: a, code } = await turnedOn();
	const b = await End.of('session-b');
	expect(await setUpFromCode(code, b.from)).toEqual({ step: 'done' });
	as('session-o');
	await a.c.read();
	return { a, b };
}

/** Device `a` has key 2, which only it opens, and key 3 from device `b`, which skips it. */
async function skipped(): Promise<{ a: End; b: End; link: string }> {
	const { a, b } = await two();
	const see = await blind(a.c, b.c);
	server.time += AGE_SECONDS;
	await a.c.read();
	see();
	as('session-b');
	await b.c.read();
	server.time += 60;
	await b.c.read();
	const [, second, third] = server.records.map((r) => r.parsed.key_id);
	expect(server.records[2]!.parsed.why).toBe('cannot');
	return { a, b, link: `PUT /links/${third}/${second}` };
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
	versions = [];
	server = serve();
	passkey = await FakePasskey.make('passkey-1', true);
	server.passkeys = [passkey.entry];
	fake.passkeys = [{ id: passkey.id, alg: -7, publicKey: passkey.entry.key, last_used_at: 1 }];
	localStorage.setItem('ashtwin:credential', passkey.id);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
});

afterEach(() => {
	uninstall();
	vi.restoreAllMocks();
	vi.useRealTimers();
	for (const c of chains) c.stop();
	for (const name of names.flatMap((keys) => [keys, askedDb(keys)])) indexedDB.deleteDatabase(name);
	names = [];
	chains = [];
	keys.asks = [];
	Object.assign(feed, { open: false, opens: 0 });
	here.chain = null;
	localStorage.removeItem('ashtwin:credential');
});

describe('the digits', () => {
	it('with the same digits on both devices, both confirmations verify, and the device is set up', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		expect(digits).toMatch(/^\d{6}$/);
		expect(server.asks).toHaveLength(1);
		expect(server.asks[0]).toMatchObject({ label: 'Firefox on Windows', passkey: null });

		await o.answer(digits);
		expect(o.answers).toEqual({ is: 'waits' });
		await n.frame();
		expect(server.asks[0]!.confirm).toBeDefined();
		await o.frame();
		expect(o.answers).toEqual({ is: 'verified', line: null });

		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		expect(server.versions).toHaveLength(2);

		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.setUp).toBe(true);
		expect(n.c.currentKey()?.id).toBe(o.c.currentKey()?.id);
		expect(server.bound.get('session-n')).toBe(n.c.device!.id);
		expect(server.asks).toHaveLength(0);
		expect(await n.record()).toBeNull();
	});

	it('are made with no modulo bias, and 000042 confirms on both ends', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const real = crypto.getRandomValues.bind(crypto);
		const drawn = [4_294_967_295, 4_294_000_000, 42];
		vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
			const one = array instanceof Uint32Array && array.length === 1 && drawn.length > 0;
			if (one) array[0] = drawn.shift()!;
			return one ? array : real(array as Uint8Array<ArrayBuffer>);
		});
		expect(await n.start()).toBe('000042');
		expect(drawn).toEqual([]);
		await exchange(n, o, '000042');
		expect(server.asks[0]).toMatchObject({ failed: 0 });
		expect(o.answers).toEqual({ is: 'verified', line: null });
	});

	it('with other digits the confirmation fails, and the third wrong try ends the ask', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		const first = server.asks[0]!.id;
		for (const failed of [1, 2]) {
			await exchange(n, o, wrong(digits));
			expect(server.asks[0]).toMatchObject({ id: first, failed });
			expect(server.asks[0]!.answer).toBeUndefined();
			expect(n.asks).toEqual({ is: 'asking', digits, line: MISMATCH });
			expect(o.answers).toEqual({ is: 'typing', line: MISMATCH });
		}
		await exchange(n, o, wrong(digits));
		expect(server.asks).toHaveLength(1);
		expect(server.asks[0]!.id).not.toBe(first);
		expect(server.asks[0]!.failed).toBe(0);
		expect(n.asks).toMatchObject({ is: 'asking', line: MISMATCH });
		expect(o.answers).toEqual({ is: 'typing', line: MISMATCH });

		await exchange(n, o, n.digits);
		expect(o.answers).toEqual({ is: 'verified', line: null });
	});

	it('the right digits at the third try confirm, and the device is set up from that ask', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		for (let tries = 0; tries < 2; tries++) await exchange(n, o, wrong(digits));
		await exchange(n, o, digits);
		expect(o.answers).toEqual({ is: 'verified', line: null });
		await n.frame();
		expect(server.asks[0]).toMatchObject({ failed: 2 });
		expect(n.digits).toBe(digits);
		await o.share();
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it("the confirmation of the device that asks, sent back to it as the other's, does not verify", async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		await exchange(n, o, await n.start());
		const ask = server.asks[0]!;
		const reflected = b64u(
			new Uint8Array([...unb64u(ask.answer!)!.subarray(0, 32), ...unb64u(ask.confirm!)!])
		);
		// The device reads the same answer again, with its own confirmation in it.
		const record = (await n.record())!;
		await n.c.db.put('ask', { ...record, confirmed: null });
		Object.assign(ask, { answer: reflected, confirm: undefined });
		const again = await n.reload();
		expect(server.asks[0]).toMatchObject({ failed: 1 });
		expect(again.asks).toEqual({ is: 'asking', digits: again.digits, line: MISMATCH });
	});

	it.for(['sid', 'label'] as const)(
		'an ask whose %s the server changed gets an answer that does not confirm',
		async (field) => {
			const { o } = await turnedOn();
			const n = await End.of('session-n');
			const digits = await n.start();
			server.asks[0]![field] = field === 'sid' ? b64u(new Uint8Array(16)) : 'Chrome on Android';
			await exchange(n, o, digits);
			expect(server.asks[0]).toMatchObject({ failed: 1 });
			expect(n.asks).toEqual({ is: 'asking', digits, line: MISMATCH });
			expect(o.answers).toEqual({ is: 'typing', line: MISMATCH });
		}
	);

	it("a change of the digits before the other device has answered doesn't send a second answer", async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		await o.answer(wrong(digits));
		await o.ask.answerAsk(theAsk('session-o'), digits, o.from);
		expect(answers()).toHaveLength(1);
		expect(o.answers).toEqual({ is: 'waits' });
	});

	it('a 429 shows its line, and no digits', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		server.asked.set('session-n', Array<number>(5).fill(server.time));
		expect(await n.start()).toBe('');
		expect(n.asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });
		expect(server.asks).toEqual([]);
		expect((await n.reload()).asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });
	});
});

describe('the limit that the device keeps', () => {
	const asksSent = () => sent(/^POST \/api\/keys\/asks$/);
	const guess = () => b64u(crypto.getRandomValues(new Uint8Array(64)));
	const noLimit = () => server.asked.clear();
	const serverAnswers = () => Object.assign(server.asks[0]!, { answer: guess(), by: 'server' });
	const tried = async (end: End) => ((await end.record())!.tried as string[]).length;

	async function fiveAsks(): Promise<End> {
		await turnedOn();
		const n = await End.of('session-n');
		server.after = noLimit;
		for (let made = 0; made < 5; made++) expect(await n.start()).toMatch(/^\d{6}$/);
		return n;
	}

	async function refusesTheSixth(end: End) {
		expect(await end.start()).toBe('');
		expect(end.asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });
		expect(asksSent()).toHaveLength(5);
	}

	it("doesn't make a sixth ask in 24 hours, and a reload keeps the count", async () => {
		const again = await (await fiveAsks()).reload();
		await refusesTheSixth(again);
		expect((await again.reload()).asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });

		later(DAY_MS - 1000);
		await refusesTheSixth(again);
		later(1000);
		expect(await again.start()).toMatch(/^\d{6}$/);
		expect(asksSent()).toHaveLength(6);
	});

	it('stores a sixth ask as over, so a page that closes before it says so sends none after a reload', async () => {
		const n = await fiveAsks();
		const real = KeyDb.prototype.change as (...args: unknown[]) => Promise<boolean>;
		vi.spyOn(KeyDb.prototype, 'change').mockImplementation(function (this: KeyDb, ...args) {
			return args[0] === 'ask' ? Promise.reject(new Error('closed')) : real.apply(this, args);
		});
		await expect(n.start()).rejects.toThrow('closed');
		vi.mocked(KeyDb.prototype.change).mockRestore();
		const again = await n.reload();
		expect(again.asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });
		expect(asksSent()).toHaveLength(5);
	});

	it('keeps the count through a sign-out and a sign-in by another person, which each delete the database of the keys', async () => {
		const n = await fiveAsks();
		n.c.stop();
		await new Promise((resolve) => {
			indexedDB.deleteDatabase(n.name).onsuccess = resolve;
		});
		const again = await n.reload();
		expect(await again.record()).toBeNull();
		await refusesTheSixth(again);
	});

	it('a server that answers each ask wrong three times, each time at once, gets five asks and no sixth', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		server.after = () => {
			noLimit();
			if (server.asks[0] && server.asks[0].answer === undefined) serverAnswers();
		};
		await n.start();
		for (let tries = 0; tries < 15; tries++) {
			expect(n.asks).toMatchObject({ is: 'asking' });
			await n.frame();
		}
		expect(n.asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });
		expect(asksSent()).toHaveLength(5);
		expect(sent(/\/failed$/)).toHaveLength(15);
		expect(sent(/\/confirm$/)).toEqual([]);
		await n.frame();
		expect(asksSent()).toHaveLength(5);
	});

	it("a count of the server that is higher than the device's ends the ask, and doesn't give an ask over the limit", async () => {
		await turnedOn();
		const n = await End.of('session-n');
		server.after = () => {
			noLimit();
			if (server.asks[0]) server.asks[0].failed = 3;
		};
		await n.start();
		await n.frame();
		expect(n.asks).toMatchObject({ is: 'asking', line: MISMATCH });
		expect(asksSent()).toHaveLength(2);
		for (let frames = 0; frames < 4; frames++) await n.frame();
		expect(n.asks).toEqual({ is: 'failed', why: 'limit', line: LIMIT });
		expect(asksSent()).toHaveLength(5);
	});

	it('counts an ask that the server refused, and one that did not arrive', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		server.next.set('POST /asks', [0, 500, 503, 0, 500]);
		for (let made = 0; made < 5; made++) expect(await n.start()).toBe('');
		expect(n.asks).toMatchObject({ is: 'failed', why: 'ended' });
		await refusesTheSixth(n);
	});

	it.for([
		['the count 0', 0],
		['a count that is a string', '0.5'],
		['a count that is no number', {}]
	] as const)(
		'a server that fails each `failed` step, and shows %s, gets three tries for an ask',
		async ([, shows]) => {
			const { o } = await turnedOn();
			const n = await End.of('session-n');
			const digits = await n.start();
			const ask = server.asks[0]!;
			server.next.set(`PUT /asks/${ask.id}/failed`, [500, 500, 500]);
			for (const tries of [1, 2, 3]) {
				Object.assign(serverAnswers(), { failed: shows });
				await n.frame();
				expect(await tried(n)).toBe(tries);
			}
			Object.assign(ask, { answer: undefined, by: undefined });
			await o.answer(digits);
			expect(o.answers).toEqual({ is: 'waits' });
			await n.frame();
			expect(sent(/\/confirm$/)).toEqual([]);
			expect(asksSent()).toHaveLength(2);
			expect(n.asks).toMatchObject({ is: 'asking', line: MISMATCH });
		}
	);

	it('two tabs of the device have three tries between them, when the server shows each tab another answer', async () => {
		const { o } = await turnedOn();
		const first = await End.of('session-n');
		const digits = await first.start();
		const second = await first.reload();
		const ask = server.asks[0]!;
		server.next.set(`PUT /asks/${ask.id}/failed`, [500, 500, 500]);
		for (const [tries, tab] of [first, second, first].entries()) {
			serverAnswers();
			await tab.frame();
			expect(await tried(first)).toBe(tries + 1);
		}
		Object.assign(ask, { answer: undefined, by: undefined });
		await o.answer(digits);
		await second.frame();
		expect(sent(/\/confirm$/)).toEqual([]);
		expect(asksSent()).toHaveLength(1);
		await second.frame();
		expect(asksSent()).toHaveLength(2);
		expect(sent(/\/confirm$/)).toEqual([]);
	});

	it('takes one try for an answer whose `failed` step did not arrive, when the server shows it again', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		const { id } = server.asks[0]!;
		server.next.set(`PUT /asks/${id}/failed`, [0]);
		await o.answer(wrong(digits));
		await n.frame();
		expect(await tried(n)).toBe(1);
		expect(server.asks[0]).toMatchObject({ id, failed: 0 });
		await n.frame();
		expect(await tried(n)).toBe(1);
		expect(server.asks[0]).toMatchObject({ id, failed: 1 });
		expect(n.asks).toEqual({ is: 'asking', digits, line: MISMATCH });
	});

	it('shows the line of a wrong try when the answer to its `failed` step is lost', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		const { id } = server.asks[0]!;
		server.lose = `PUT /api/keys/asks/${id}/failed`;
		await o.answer(wrong(digits));
		await n.frame();
		expect(server.asks[0]).toMatchObject({ id, failed: 1 });
		expect(n.asks).toEqual({ is: 'asking', digits, line: MISMATCH });
		await n.frame();
		expect(n.asks).toEqual({ is: 'asking', digits, line: MISMATCH });
	});
});

describe('the device that answers', () => {
	it('says that the device no longer asks, for an ask that is gone and for one that has an answer', async () => {
		const { o } = await turnedOn();
		await o.answer('123456');
		expect(o.answers).toEqual({ is: 'typing', line: GONE });

		const n = await End.of('session-n');
		const digits = await n.start();
		Object.assign(server.asks[0]!, { answer: 'from another device', by: 'session-z' });
		await o.answer(digits);
		expect(o.answers).toEqual({ is: 'typing', line: GONE });
		// Only the session that sent an answer ends the ask for it.
		await vi.waitFor(() => expect(sent(/^DELETE/)).toHaveLength(1));
		expect(server.asks).toHaveLength(1);

		// The server dropped the ask between the read and the answer.
		server.asks[0]!.answer = undefined;
		server.next.set(`PUT /asks/${server.asks[0]!.id}/answer`, [404]);
		await o.answer(digits);
		expect(o.answers).toEqual({ is: 'typing', line: GONE });
	});

	it('says to try again when the server refuses the answer of a session that is not bound, and answers at the next digits', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		// The server lost the binding, and no new bind reaches it.
		server.bound.delete('session-o');
		server.next.set('POST /session', new Array<number>(9).fill(0));
		await o.answer(digits);
		expect(answers()).toHaveLength(1);
		expect(server.asks[0]!.answer).toBeUndefined();
		expect(o.answers).toEqual({ is: 'typing', line: LINES.failed });

		server.next.delete('POST /session');
		await o.answer(digits);
		expect(server.bound.get('session-o')).toBe(o.c.device!.id);
		expect(o.answers).toEqual({ is: 'waits' });
	});

	it('answers no ask whose passkey the account does not have', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const other = await FakePasskey.make('passkey-3', true);
		fake.passkeys.push({ id: other.id, alg: -7, publicKey: other.entry.key, last_used_at: null });
		const digits = await n.start(enrolled(other));
		expect(server.asks[0]!.passkey).toMatchObject({ id: other.id });
		await o.answer(digits);
		expect(answers()).toEqual([]);
		expect(o.answers).toEqual({ is: 'typing', line: GONE });
	});

	it.for([
		['a label that no device makes', { label: 'A "quoted" label' }],
		['a key of the wrong length', { x25519: b64u(new Uint8Array(31)) }],
		['a device that the list has', {}]
	] as const)('answers no ask with %s', async ([, change]) => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		const mine = o.c.newest!.version.recipients[0]!;
		const same = { x25519: mine.x25519, ecdsa: mine.ecdsa };
		Object.assign(server.asks[0]!, Object.keys(change).length > 0 ? change : same);
		await o.answer(digits);
		expect(answers()).toEqual([]);
		expect(o.answers).toEqual({ is: 'typing', line: GONE });
	});

	it('makes the next key before it answers, when it does not encrypt with the newest', async () => {
		const { a, b } = await two();
		// Device b can't open its wrap of key 2.
		await blind(a.c, b.c);
		server.time += AGE_SECONDS;
		await a.c.read();
		as('session-b');
		await b.c.read();
		server.time += 60;
		const n = await End.of('session-n');
		const digits = await n.start();
		expect(b.c.currentKey()).toBeNull();
		await b.answer(digits);
		expect(server.records).toHaveLength(3);
		expect(server.records[2]!.parsed).toMatchObject({ why: 'cannot', by: b.c.device!.id });
		const made = server.log.lastIndexOf('POST /api/keys/user');
		expect(server.log.indexOf(answers()[0]!)).toBeGreaterThan(made);
		expect(b.answers).toEqual({ is: 'waits' });
	});

	it("says that it cannot share, when the rules don't let it make a key", async () => {
		const { a, b } = await two();
		await blind(a.c, b.c);
		server.time += AGE_SECONDS;
		await a.c.read();
		as('session-b');
		await b.c.read();
		// Key 3 skips key 2, which device a signed. Device a can't open key 3.
		await blind(b.c, a.c);
		server.time += 60;
		await b.c.read();
		as('session-o');
		await a.c.read();
		server.time += 60;
		const n = await End.of('session-n');
		const digits = await n.start();
		await a.answer(digits);
		expect(keys.problem).toMatchObject({ kind: 'waits' });
		expect(a.answers).toEqual({ is: 'typing', line: CANNOT });
		expect(answers()).toEqual([]);
		expect(server.records).toHaveLength(3);
	});

	it('ends an ask that a page of its session answered before it closed, so that the other device asks again', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		await o.answer(digits);
		const again = await o.reload();
		await again.answer(digits);
		expect(again.answers).toEqual({ is: 'typing', line: GONE });
		await vi.waitFor(() => expect(server.asks).toEqual([]));
		await n.frame();
		expect(n.asks).toEqual({ is: 'failed', why: 'ended', line: UNFINISHED });
	});

	it('ends the ask when the confirmation that it reads is not that of the device that asks', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		await o.answer(await n.start());
		server.asks[0]!.confirm = b64u(new Uint8Array(32).fill(1));
		await o.frame();
		expect(o.answers).toEqual({ is: 'typing', line: MISMATCH });
		await vi.waitFor(() => expect(server.asks).toEqual([]));
		expect(sent(/^DELETE/)).toHaveLength(1);
	});

	it('says that the server is out of reach, and answers at the next digits', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		server.down = 'before';
		await o.ask.answerAsk(theAsk('session-o'), digits, o.from);
		expect(o.answers).toEqual({ is: 'typing', line: LINES.reach });
		server.down = 'no';
		await o.answer(digits);
		expect(o.answers).toEqual({ is: 'waits' });
	});
});

describe('"Share key"', () => {
	it('does nothing before the confirmation of the device that asks has verified', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		await o.answer(await n.start());
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		await o.share();
		expect(o.answers).toEqual({ is: 'waits' });
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted);
		expect(server.versions).toHaveLength(1);
	});

	it('asks a passkey of the list to approve the version, and a closed prompt leaves it as it was', async () => {
		const { o, n } = await confirmed();
		const prompted = vi.mocked(navigator.credentials.get).mock.calls.length;
		passkey.answers = false;
		await o.share();
		expect(o.answers).toEqual({ is: 'verified', line: null });
		expect(vi.mocked(navigator.credentials.get).mock.calls.length).toBe(prompted + 1);
		const options = vi.mocked(navigator.credentials.get).mock.lastCall![0]!;
		const allowed = options.publicKey!.allowCredentials!.map((c) =>
			b64u(new Uint8Array(c.id as ArrayBuffer))
		);
		expect(allowed).toEqual([passkey.id]);
		expect(server.versions).toHaveLength(1);
		expect(server.asks[0]!.sealed).toBeUndefined();

		passkey.answers = true;
		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		const approves = signedBytes('ashtwin approve v1', new Uint8Array(0));
		expect([...passkey.asked.at(-1)!.subarray(0, approves.length)]).toEqual([...approves]);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it('sends the sealed message and then the version, with wraps of the newest key for the new device only', async () => {
		const { o, n } = await confirmed();
		await o.share();
		const sealed = server.log.findIndex((l) => l.endsWith('/sealed'));
		expect(sealed).toBeGreaterThan(-1);
		expect(server.log.indexOf('POST /api/keys/list')).toBeGreaterThan(sealed);
		// The second sealed message is the frame at which the new device finds the version.
		const again = server.log.findLastIndex((l) => l.endsWith('/sealed'));
		expect(again).toBeGreaterThan(server.log.indexOf('POST /api/keys/list'));
		expect(sent(/\/sealed$/)).toHaveLength(2);
		const newest = server.records.at(-1)!.parsed.key_id;
		expect(versions.at(-1)!.wraps.map(({ key, to }) => ({ key, to }))).toEqual([
			{ key: newest, to: newDevice().id }
		]);
		expect(newDevice()).toMatchObject({ kind: 'device', label: 'Firefox on Windows' });
		await n.frame();
		expect(n.c.device!.id).toBe(newDevice().id);
	});

	it('after a 409 for a version that the list does not have, shows again, and the new device goes by the highest count', async () => {
		const { o, n } = await confirmed();
		const count = async () => ((await n.record())!.sealed as { count: number } | null)?.count;

		server.next.set('POST /list', [409]);
		await o.share();
		expect(o.answers).toEqual({ is: 'verified', line: null });
		const first = server.asks[0]!.sealed!;
		await n.frame();
		expect(await count()).toBe(1);
		expect(n.asks).toMatchObject({ is: 'asking' });

		server.next.set('POST /list', [409]);
		await o.share();
		expect(server.asks[0]!.sealed).not.toBe(first);
		await n.frame();
		expect(await count()).toBe(2);

		server.asks[0]!.sealed = first;
		await n.frame();
		expect(await count()).toBe(2);

		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(server.versions).toHaveLength(2);
	});

	it('says that the key was sent when the second sealed message does not reach the server', async () => {
		const { o, n } = await confirmed();
		const { id } = server.asks[0]!;
		server.after = (request) => {
			if (request === 'POST /api/keys/list') server.next.set(`PUT /asks/${id}/sealed`, [0]);
		};
		await o.share();
		server.after = null;
		expect(o.answers).toEqual({ is: 'sent' });
		expect(sent(/\/sealed$/)).toHaveLength(2);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it('a 409 for a version that the list has goes on as a 200', async () => {
		const { o, n } = await confirmed();
		server.instead.set('POST /api/keys/list', 409);
		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it('after an answer that was lost, the next press finds the version in the list', async () => {
		const { o, n } = await confirmed();
		server.lose = 'POST /api/keys/list';
		server.after = (request) => {
			if (request === 'POST /api/keys/list') server.down = 'before';
		};
		await o.share();
		expect(o.answers).toEqual({ is: 'verified', line: LINES.reach });
		server.after = null;
		server.down = 'no';
		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		expect(server.versions).toHaveLength(2);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it('gives the key to the device that the digits confirmed, when the server then gives other keys under its id', async () => {
		const { o, n } = await confirmed();
		const { x25519, ecdsa } = server.asks[0]!;
		const theirs = await makePairs(false);
		Object.assign(server.asks[0]!, { x25519: theirs.publicX25519, ecdsa: theirs.publicEcdsa });
		await o.frame();
		expect(keys.asks[0]).toMatchObject({ x25519: theirs.publicX25519 });
		expect(o.answers).toEqual({ is: 'verified', line: null });

		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		const devices = server.newest!.recipients.filter((r) => r.kind === 'device');
		expect(devices).toHaveLength(2);
		expect(devices[1]).toMatchObject({ x25519, ecdsa });
		expect(versions.at(-1)!.wraps.map((w) => w.to)).toEqual([devices[1]!.id]);
		expect(server.newest!.recipients.some((r) => r.id === theirs.id)).toBe(false);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it('says that the key was sent when the other device ended its ask after a version whose answer was lost', async () => {
		const { o, n } = await confirmed();
		server.lose = 'POST /api/keys/list';
		server.after = (request) => {
			if (request === 'POST /api/keys/list') server.down = 'before';
		};
		await o.share();
		expect(o.answers).toEqual({ is: 'verified', line: LINES.reach });
		server.after = null;
		server.down = 'no';
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(server.asks).toEqual([]);
		await o.frame();
		expect(o.answers).toEqual({ is: 'sent' });
	});

	it('sends its links before the version, and stops when one is not stored', async () => {
		const { a, link } = await skipped();
		const n = await End.of('session-n');
		const digits = await n.start();
		// The link fails at the read of the answer, and at the read of the first press.
		server.next.set(link, [503, 503]);
		await exchange(n, a, digits);
		expect(a.answers).toEqual({ is: 'verified', line: null });
		await a.share();
		expect(a.answers).toEqual({ is: 'verified', line: LINES.reach });
		expect(sent(/sealed$/)).toEqual([]);
		expect(versions.filter((v) => v.record === null)).toHaveLength(1);

		await a.share();
		expect(a.answers).toEqual({ is: 'sent' });
		const stored = server.log.lastIndexOf(link.replace('PUT ', 'PUT /api/keys'));
		const sealed = server.log.findIndex((l) => l.endsWith('/sealed'));
		expect(stored).toBeGreaterThan(-1);
		expect(sealed).toBeGreaterThan(stored);
		expect(server.log.lastIndexOf('POST /api/keys/list')).toBeGreaterThan(sealed);

		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(a.c.userKeys.size).toBe(3);
		for (const id of a.c.userKeys.keys()) expect(n.c.keyFor(id)).not.toBeNull();
		expect(n.c.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);
	});

	it('"Cancel" after an answer ends the ask, and before an answer sends nothing', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		o.ask.closeAnswer();
		expect(sent(/^DELETE/)).toEqual([]);

		await o.answer(digits);
		as('session-o');
		o.ask.closeAnswer();
		await vi.waitFor(() => expect(server.asks).toEqual([]));
		expect(sent(/^DELETE/)).toHaveLength(1);
		expect(o.answers).toEqual({ is: 'typing', line: null });
		await n.frame();
		expect(n.asks).toEqual({ is: 'failed', why: 'ended', line: UNFINISHED });
	});

	it('after the version is taken, a close ends nothing', async () => {
		const { o } = await confirmed();
		await o.share();
		o.ask.closeAnswer();
		await Promise.resolve();
		expect(sent(/^DELETE/)).toEqual([]);
		expect(server.asks).toHaveLength(1);
	});
});

describe('the device that asks', () => {
	it('stores the sealed message, reads the keys again, and is set up when the version arrives', async () => {
		const { o, n } = await confirmed();
		let reads = 0;
		server.after = async (request) => {
			if (!request.endsWith('/sealed')) return;
			server.after = null;
			const before = server.log.length;
			await n.frame();
			reads = server.log.slice(before).filter((l) => l === 'GET /api/keys').length;
			as('session-o');
		};
		await o.share();
		expect(reads).toBe(1);
		expect(n.asks).toMatchObject({ is: 'asking' });
		const sealed = (await n.record())!.sealed as { list: number; list_hash: string; count: number };
		expect(sealed).toMatchObject({
			count: 1,
			list: 2,
			list_hash: server.versions[1]!.hash,
			key_id: server.records[0]!.parsed.key_id,
			check: server.records[0]!.parsed.check
		});
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
	});

	it("doesn't take a version with the number of the sealed message and another hash", async () => {
		const { o, n, code } = await confirmed();
		server.next.set('POST /list', [409]);
		await o.share();
		// Another device adds itself, and its version takes that number.
		const third = await End.of('session-c');
		expect(await setUpFromCode(code, third.from)).toEqual({ step: 'done' });
		expect(server.versions).toHaveLength(2);
		await n.frame();
		expect(n.asks).toMatchObject({ is: 'asking' });
		expect(n.c.versions).toEqual([]);
		expect(n.setUp).toBe(false);

		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.c.versions[0]!.version.version).toBe(3);
	});

	it('only takes its root with the check of the sealed message', async () => {
		const { o } = await turnedOn();
		const record = server.records[0]!;
		const other = b64u(new Uint8Array(32).fill(7));
		const changed = record.text.replace(record.parsed.check, other);
		expect(parseRecord(text(changed))?.check).toBe(other);
		record.bytes = b64u(text(changed));
		const n = await End.of('session-n');
		await exchange(n, o, await n.start());
		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		await n.frame();
		expect(n.setUp).toBe(true);
		expect(n.c.root).toBeNull();
		expect(await n.c.db.get('root')).toBeNull();
		expect(n.c.userKeys.size).toBe(0);
		expect(n.asks).toMatchObject({ is: 'asking' });
	});

	it('when its wrap does not open, reads the keys again a minute later, and then says so', async () => {
		const { o, n } = await confirmed();
		await o.share();
		const wrap = server.wraps.find((w) => w.to === newDevice().id)!;
		wrap.bytes = b64u(new Uint8Array(80));
		await n.frame();
		expect(n.setUp).toBe(true);
		expect(n.asks).toMatchObject({ is: 'asking' });

		const reads = () => sent(/^GET \/api\/keys$/).length;
		later(59_000);
		const before = reads();
		await n.frame();
		expect(reads()).toBe(before);
		later(1_000);
		await n.frame();
		expect(reads()).toBeGreaterThan(before);
		expect(n.asks).toEqual({ is: 'failed', why: 'noKey', line: NO_KEY });
		// It had no list before the ask, so it deletes the list with its key pairs.
		expect(n.c.device).toBeNull();
		expect(n.c.versions).toEqual([]);
		for (const name of ['device', 'list', 'root'] as const) {
			expect(await n.c.db.get(name)).toBeNull();
		}
		expect((await n.record())!.device).toBeNull();
		expect(keys.needsSetup).toBe(true);
		expect(server.asks).toEqual([]);
	});

	it('is set up when another device adds a wrap for it within the minute', async () => {
		const { o, n } = await confirmed();
		await o.share();
		const wrap = server.wraps.find((w) => w.to === newDevice().id)!;
		wrap.bytes = b64u(new Uint8Array(80));
		await n.frame();
		expect(n.asks).toMatchObject({ is: 'asking' });
		as('session-o');
		await o.c.read();
		later(60_000);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.c.currentKey()?.id).toBe(o.c.currentKey()?.id);
	});

	it('a device that had a list keeps its first version, and the ids that it saw removed', async () => {
		const { o, code } = await turnedOn();
		const n = await End.of('session-n');
		expect(await setUpFromCode(code, n.from)).toEqual({ step: 'done' });
		const old = n.c.device!.id;
		as('session-o');
		await o.c.read();
		expect(await removeDevices([old], o.from)).toEqual({ step: 'done' });
		as('session-n');
		await n.c.read();
		expect(n.setUp).toBe(false);
		expect(n.c.versions.map((v) => v.version.version)).toEqual([1, 2, 3]);

		await exchange(n, o, await n.start());
		await o.share();
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.c.versions.map((v) => v.version.version)).toEqual([1, 2, 3, 4]);
		expect(n.c.device!.ids).toEqual([old, n.c.device!.id]);
		expect(n.c.currentKey()?.id).toBe(server.records.at(-1)!.parsed.key_id);

		const again = await n.reload();
		expect(again.c.versions[0]!.version.version).toBe(1);
		expect(rules.gone(rules, again.c.versions)).toEqual([old]);
		expect(again.setUp).toBe(true);
	});

	it('a device whose list the version does not follow says so, and keeps its list', async () => {
		const { o: first, code } = await turnedOn();
		const n = await End.of('session-n');
		expect(await setUpFromCode(code, n.from)).toEqual({ step: 'done' });
		as('session-o');
		await first.c.read();
		expect(await removeDevices([n.c.device!.id], first.from)).toEqual({ step: 'done' });
		as('session-n');
		await n.c.read();

		// The same person on a server with another list.
		uninstall();
		server = serve();
		server.passkeys = [passkey.entry];
		const { o } = await turnedOn();
		await exchange(n, o, await n.start());
		await o.share();
		await n.frame();
		expect(n.asks).toEqual({ is: 'failed', why: 'noKey', line: NO_KEY });
		expect(n.setUp).toBe(false);
		expect(n.c.versions.map((v) => v.version.version)).toEqual([1, 2, 3]);
		expect(await n.c.db.get('list')).not.toBeNull();
	});

	it('a reload goes on from the record, with the same digits', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		await o.answer(digits);
		const again = await n.reload();
		expect(again.asks).toEqual({ is: 'asking', digits, line: null });
		expect(server.asks[0]!.confirm).toBeDefined();
		await o.frame();
		await o.share();
		const last = await again.reload();
		expect(last.asks).toEqual({ is: 'done' });
		expect(last.setUp).toBe(true);
	});

	it('says that the setup did not finish when ten minutes pass, and when the server lost the ask', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		const digits = await n.start();
		later(10 * 60_000 - 1_000);
		await n.frame();
		expect(n.asks).toEqual({ is: 'asking', digits, line: null });
		later(1_000);
		await n.frame();
		expect(n.asks).toEqual({ is: 'failed', why: 'ended', line: UNFINISHED });
		expect((await n.reload()).asks).toEqual({ is: 'failed', why: 'ended', line: UNFINISHED });

		const next = await n.start();
		expect(next).toMatch(/^\d{6}$/);
		server.asks = [];
		await n.frame();
		expect(n.asks).toEqual({ is: 'failed', why: 'ended', line: UNFINISHED });
	});

	it('ends its ask when the device is set up in another way', async () => {
		const { code } = await turnedOn();
		const n = await End.of('session-n');
		await n.start();
		expect(await setUpFromCode(code, n.from)).toEqual({ step: 'done' });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(server.asks).toEqual([]);
		expect(await n.record()).toBeNull();
	});

	it('stops when another way is pressed, and forgets its record with no session', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		await n.start();
		await n.ask.stopAsk();
		expect(n.asks).toEqual({ is: 'idle' });
		expect(server.asks).toEqual([]);
		expect(await n.record()).toBeNull();

		await n.start();
		server.next.set('GET /asks', [401]);
		await n.frame();
		expect(n.asks).toEqual({ is: 'idle' });
		expect(await n.record()).toBeNull();
		expect(await (await n.reload()).ask.resumeAsk(n.from)).toBe(false);
	});

	it('takes its place from a sealed message when the list has the version, also after the ask has ended', async () => {
		const { o, n } = await confirmed();
		server.after = async (request) => {
			if (!request.endsWith('/sealed')) return;
			server.after = null;
			await n.frame();
			as('session-o');
		};
		await o.share();
		expect(n.asks).toMatchObject({ is: 'asking' });
		expect((await n.record())!.sealed).not.toBeNull();
		server.asks = [];
		later(10 * 60_000);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.setUp).toBe(true);
		expect(n.c.currentKey()?.id).toBe(o.c.currentKey()?.id);
	});

	it('a tab with an older ask writes nothing over the record of a newer ask', async () => {
		const { o } = await turnedOn();
		const first = await End.of('session-n');
		const digits = await first.start();
		const second = await first.reload();
		expect(second.asks).toEqual({ is: 'asking', digits, line: null });
		for (let tries = 0; tries < 3; tries++) await exchange(first, o, wrong(digits));
		const newer = { digits: first.digits, sent: { sid: server.asks[0]!.sid } };
		expect(await first.record()).toMatchObject(newer);
		expect(server.asks).toHaveLength(1);

		await second.frame();
		expect(second.asks).toEqual({ is: 'failed', why: 'ended', line: UNFINISHED });
		expect(await first.record()).toMatchObject({ ...newer, stage: { is: 'asks' } });
		expect(server.asks).toHaveLength(1);
		await second.ask.stopAsk();
		expect(second.asks).toEqual({ is: 'idle' });
		expect(await first.record()).toMatchObject(newer);
	});

	it('forgets an ask that failed once the device is set up in another way', async () => {
		const { code } = await turnedOn();
		const n = await End.of('session-n');
		await n.start();
		later(10 * 60_000);
		await n.frame();
		expect(n.asks).toMatchObject({ is: 'failed', why: 'ended' });
		expect(await n.record()).not.toBeNull();
		expect(await setUpFromCode(code, n.from)).toEqual({ step: 'done' });
		const again = await n.reload();
		expect(again.asks).toEqual({ is: 'idle' });
		expect(await again.record()).toBeNull();
	});

	it('says that the server is out of reach when the ask does not arrive', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		server.next.set('POST /asks', [0]);
		expect(await n.start()).toBe('');
		expect(n.asks).toEqual({ is: 'failed', why: 'ended', line: LINES.reach });
	});
});

describe('the tick', () => {
	const reads = () => sent(/^GET \/api\/keys\/asks$/).length;
	const tick = () => vi.advanceTimersByTime(5000);
	const settled = () => new Promise((r) => setTimeout(r, 30));

	/** A session with no page in this spec asks. */
	async function askFrom(session: string) {
		as(session);
		const body = { x25519: 'eA', ecdsa: 'ZQ', label: 'Firefox', sid: 'c2lk', message: 'bQ' };
		await fetch('/api/keys/asks', { method: 'POST', body: JSON.stringify(body) });
	}

	it('reads the asks each 5 seconds on a device that waits with no feed', async () => {
		await turnedOn();
		const n = await End.of('session-n');
		here.chain = n.c;
		await n.start();
		const before = reads();
		tick();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		tick();
		await vi.waitFor(() => expect(reads()).toBe(before + 2));
	});

	it('reads nothing while the feed is open, and once after the feed opened again', async () => {
		const { o } = await turnedOn();
		here.chain = o.c;
		await askFrom('session-n');
		Object.assign(feed, { open: true, opens: 1 });
		await o.frame();
		expect(keys.asks).toHaveLength(1);
		const before = reads();
		tick();
		await settled();
		expect(reads()).toBe(before);

		// The frame of an ask that ended while no socket was open didn't reach any page.
		feed.opens = 2;
		tick();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		tick();
		await settled();
		expect(reads()).toBe(before + 1);
	});

	it("doesn't show an ask, and stops, on a page that has no session", async () => {
		const { o } = await turnedOn();
		here.chain = o.c;
		await askFrom('session-n');
		await o.frame();
		expect(keys.asks).toHaveLength(1);
		server.next.set('GET /asks', [401]);
		const before = reads();
		tick();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		expect(keys.asks).toEqual([]);
		tick();
		await settled();
		expect(reads()).toBe(before + 1);
	});

	it('stops on a device that shows an ask when no ask is left', async () => {
		const { o } = await turnedOn();
		here.chain = o.c;
		await askFrom('session-n');
		await o.frame();
		expect(keys.asks).toHaveLength(1);
		server.asks = [];
		const before = reads();
		tick();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		expect(keys.asks).toEqual([]);
		tick();
		await settled();
		expect(reads()).toBe(before + 1);
	});
});

describe('an ask from a device that just made a passkey', () => {
	it("doesn't keep an output, or a private key that script can read", async () => {
		await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		await n.start(enrolled(made));
		const record = (await n.record())!;
		const output = b64u(made.prf!);
		const secrets: CryptoKey[] = [];
		const walk = (value: unknown): void => {
			if (value instanceof CryptoKey) {
				if (value.type !== 'public') secrets.push(value);
			} else if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
				expect(b64u(new Uint8Array(value))).not.toBe(output);
			} else if (typeof value === 'string') expect(value).not.toBe(output);
			else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
		};
		walk(record);
		// Two keys of the device, the key that signs for the recipient, and the anchor's key.
		expect(secrets).toHaveLength(4);
		expect(secrets.every((key) => !key.extractable)).toBe(true);
		const kept = record.recipient as { key: CryptoKey; signs: CryptoKey };
		await expect(crypto.subtle.exportKey('raw', kept.key)).rejects.toThrow();
		await expect(crypto.subtle.exportKey('pkcs8', kept.signs)).rejects.toThrow();
	});

	it('adds the passkey and its recipient in the same version, and the passkey then sets a device up', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		await exchange(n, o, await n.start(enrolled(made)));
		expect(server.asks[0]!.passkey).toMatchObject({ id: made.id, alg: -7, key: made.entry.key });
		const { id } = server.asks[0]!;
		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		expect(server.versions).toHaveLength(2);
		const list = server.newest!;
		expect(list.passkeys.map((p) => p.id)).toEqual([passkey.id, made.id]);
		const opener = list.recipients.find((r) => r.passkey === made.id)!;
		expect(opener).toMatchObject({ kind: 'passkey', label: null });
		const newest = server.records.at(-1)!.parsed.key_id;
		expect(versions.at(-1)!.wraps.map(({ key, to }) => ({ key, to }))).toEqual([
			{ key: newest, to: newDevice().id },
			{ key: newest, to: opener.id }
		]);
		expect(versions.at(-1)!.anchors).toEqual([]);

		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(server.anchors.get(opener.id)).toMatchObject({ listed: true });
		const anchored = server.log.indexOf(`PUT /api/keys/anchors/${opener.id}`);
		expect(anchored).toBeGreaterThan(server.log.indexOf('POST /api/keys/list'));
		expect(server.log.indexOf(`DELETE /api/keys/asks/${id}`)).toBeGreaterThan(anchored);
		expect(await n.record()).toBeNull();

		const later = await End.of('session-c');
		expect(await setUpFromPasskey(made.prf!, later.from)).toEqual({ step: 'done' });
		expect(later.c.currentKey()?.id).toBe(o.c.currentKey()?.id);
	});

	it('stores the anchor at a later step when the server is out of reach, with the same bytes', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		await exchange(n, o, await n.start(enrolled(made)));
		await o.share();
		const opener = server.newest!.recipients.find((r) => r.passkey === made.id)!;
		server.next.set(`PUT /anchors/${opener.id}`, [503]);
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(server.asks).toEqual([]);
		expect(server.anchors.has(opener.id)).toBe(false);
		const kept = ((await n.record())!.recipient as { anchor: string }).anchor;

		const again = await n.reload();
		expect(again.asks).toEqual({ is: 'done' });
		expect(server.anchors.get(opener.id)).toMatchObject({ bytes: kept, listed: true });
		expect(server.asks).toEqual([]);
		expect(await again.record()).toBeNull();
	});

	it('a device that is set up reads the list again when the ask ends, with the session and the anchor of the new device', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		await exchange(n, o, await n.start(enrolled(made)));
		await o.share();
		expect(keys.list.passkeys.find((p) => p.id === made.id)).toMatchObject({ supported: false });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });

		// In this spec both devices have one `keys`; the ask is the one that `o` read.
		expect(keys.asks.map((ask) => ask.session)).toEqual(['session-n']);
		const reads = sent(/^GET \/api\/keys$/).length;
		await o.frame();
		await vi.waitFor(() => expect(sent(/^GET \/api\/keys$/).length).toBeGreaterThan(reads));
		await vi.waitFor(() => expect(keys.list.device).toBe(o.c.device!.id));
		expect(keys.list.passkeys.find((p) => p.id === made.id)).toMatchObject({
			approves: true,
			supported: true,
			deleted: false
		});
		const device = keys.list.devices.find((d) => d.recipient === newDevice().id)!;
		expect(device.sessions).toEqual(['session-n']);
	});

	it('goes on to its key and its anchor after a page that closed before the record said that the device had its place', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		await exchange(n, o, await n.start(enrolled(made)));
		await o.share();
		const opener = server.newest!.recipients.find((r) => r.passkey === made.id)!;
		server.next.set(`PUT /anchors/${opener.id}`, [503]);
		await n.frame();
		const record = (await n.record())!;
		expect(record.stage).toEqual({ is: 'anchors' });
		await n.c.db.put('ask', { ...record, stage: { is: 'asks' } });

		const again = await n.reload();
		expect(again.asks).toEqual({ is: 'done' });
		expect(server.anchors.get(opener.id)).toMatchObject({ listed: true });
		expect(await again.record()).toBeNull();
	});

	it('has the passkey again in the ask after three wrong tries', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		const digits = await n.start(enrolled(made));
		const recipient = server.asks[0]!.passkey!.recipient;
		for (let tries = 0; tries < 3; tries++) await exchange(n, o, wrong(digits));
		expect(server.asks[0]!.passkey).toEqual({
			id: made.id,
			alg: -7,
			key: made.entry.key,
			recipient
		});
		await exchange(n, o, n.digits);
		await o.share();
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		const opener = server.newest!.recipients.find((r) => r.passkey === made.id)!;
		expect(server.anchors.get(opener.id)).toMatchObject({ listed: true });
	});

	it('has no passkey when the server lists another key for it', async () => {
		await turnedOn();
		const made = await secondPasskey();
		const theirs = await FakePasskey.make('passkey-of-the-server', false);
		fake.passkeys.find((p) => p.id === made.id)!.publicKey = theirs.entry.key;
		const n = await End.of('session-n');
		await n.start(enrolled(made));
		expect(server.asks).toHaveLength(1);
		expect(server.asks[0]!.passkey).toBeNull();
		expect((await n.record())!.recipient).toBeNull();
	});

	it('has no passkey when the browser gave no key for it', async () => {
		await turnedOn();
		const made = await secondPasskey();
		const n = await End.of('session-n');
		await n.start({ ...enrolled(made), made: null });
		expect(server.asks).toHaveLength(1);
		expect(server.asks[0]!.passkey).toBeNull();
	});

	it('has no passkey after three wrong tries when the server then lists another key for it', async () => {
		const { o } = await turnedOn();
		const n = await End.of('session-n');
		const made = await secondPasskey();
		const theirs = await FakePasskey.make('passkey-of-the-server', false);
		const digits = await n.start(enrolled(made));
		expect(server.asks[0]!.passkey).toMatchObject({ id: made.id, key: made.entry.key });
		fake.passkeys.find((p) => p.id === made.id)!.publicKey = theirs.entry.key;
		for (let tries = 0; tries < 3; tries++) await exchange(n, o, wrong(digits));
		expect(n.digits).not.toBe(digits);
		expect(server.asks).toHaveLength(1);
		expect(server.asks[0]!.passkey).toBeNull();
	});
});

describe('the list that a setup takes', () => {
	it('only gives a root when the record of the key has the trusted check', async () => {
		await turnedOn();
		const { key_id, check } = server.records[0]!.parsed;
		const trusted = { list: 1, list_hash: server.versions[0]!.hash, key_id, check };
		const answer = await readState(0, 0);
		const other = b64u(new Uint8Array(32).fill(7));

		const a = await End.of('session-a');
		expect(await takeList(a.c, answer, trusted, true)).toBe('root');
		expect(a.c.versions.map((v) => v.version.version)).toEqual([1]);

		const b = await End.of('session-b');
		expect(await takeList(b.c, answer, { ...trusted, check: other }, true)).toBe('no root');

		const c = await End.of('session-c');
		expect(await takeList(c.c, answer, { ...trusted, list_hash: other }, true)).toBeNull();
		expect(c.c.versions).toEqual([]);
	});
});
