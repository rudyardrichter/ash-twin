import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openWrap } from './aead';
import type { Answer, ListBody } from './api';
import type { AnswerShown, AskShown } from './ask';
import { askedDb } from './device';
import { unb64u } from './encode';
import { removeDevices, setUpFromCode, turnOn } from './setup';
import { keys, type Ask } from './state.svelte';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';

type AskModule = typeof import('./ask');

const USER = 'user-1';

const fake = vi.hoisted(() => ({
	session: { id: 'session-o', label: 'session-o' },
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
vi.mock('./sync', async (original) => ({
	...(await original<typeof import('./sync')>()),
	chain: () => Promise.resolve(null)
}));

let server: FakeServer;
let uninstall: () => void;
let passkey: FakePasskey;
let names: string[] = [];
let chains: Keychain[] = [];
let loads = 0;
let lists: ListBody[] = [];

function as(session: string) {
	server.session = session;
	fake.session = { id: session, label: session };
}

/** Each device is a page of its own, with its own copy of the module. */
class End {
	answers: AnswerShown = { is: 'typing', line: null };
	asks: AskShown = { is: 'idle' };

	private constructor(
		readonly session: string,
		readonly c: Keychain,
		readonly ask: AskModule
	) {
		ask.watchAsk((shown) => (this.asks = shown));
		ask.watchAnswer((shown) => (this.answers = shown));
	}

	static async of(session: string): Promise<End> {
		const name = `ask-stale-list-ask-${crypto.randomUUID()}`;
		names.push(name);
		as(session);
		const c = await Keychain.open(USER, name);
		chains.push(c);
		await c.read();
		const path = `./ask.ts?page=ask-stale-list-${++loads}`;
		const end = new End(session, c, (await import(/* @vite-ignore */ path)) as AskModule);
		await end.ask.resumeAsk(end.from);
		return end;
	}

	get from(): Promise<Keychain> {
		return Promise.resolve(this.c);
	}

	async frame(): Promise<void> {
		as(this.session);
		await this.ask.readAsks(this.from);
	}

	async start(): Promise<string> {
		as(this.session);
		await this.ask.startAsk(null, this.from);
		return this.asks.is === 'asking' ? this.asks.digits : '';
	}

	async answer(digits: string): Promise<void> {
		as(this.session);
		await this.ask.readAsks(this.from);
		const ask: Ask | null = server.shown.find((a) => a.session !== this.session) ?? null;
		await this.ask.answerAsk(ask, digits, this.from);
	}

	async share(): Promise<void> {
		as(this.session);
		await this.ask.shareKey();
	}
}

/** The server doesn't give `o` a nonce until `o` changes the list, and then delays its
    response to the request that `nonce()` makes for one. */
function holdsTheNonce(o: End): { reached: () => boolean; release: () => void } {
	const changes = vi.spyOn(o.c, 'change');
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let reached = false;
	const answers = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
		const reads = (init?.method ?? 'GET') === 'GET' && url.pathname === '/api/keys';
		const mine = reads && server.session === o.session && !reached;
		const res = await answers(input, init);
		if (!mine || !res.ok) return res;
		if (changes.mock.calls.length === 0) {
			const answer = (await res.json()) as Answer;
			return new Response(JSON.stringify({ ...answer, nonces: [] }), { status: res.status });
		}
		reached = true;
		await held;
		return res;
	};
	return { reached: () => reached, release };
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
	lists = [];
	server = new FakeServer();
	uninstall = server.install();
	const inner = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		if (String(input).endsWith('/api/keys/list')) {
			lists.push(JSON.parse(String(init?.body)) as ListBody);
		}
		return inner(input, init);
	};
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
	for (const name of names.flatMap((n) => [n, askedDb(n)])) indexedDB.deleteDatabase(name);
	names = [];
	chains = [];
	keys.asks = [];
	localStorage.removeItem('ashtwin:credential');
});

describe('"Share key" on the list from before a wait', () => {
	async function beforeTheShare() {
		const o = await End.of('session-o');
		const shown = await turnOn(o.from);
		expect(await shown!.save()).toEqual({ step: 'done' });
		const b = await End.of('session-b');
		expect(await setUpFromCode(shown!.code, b.from)).toEqual({ step: 'done' });
		const c = await End.of('session-c');
		expect(await setUpFromCode(shown!.code, c.from)).toEqual({ step: 'done' });
		const gone = b.c.device!;
		as('session-o');
		await o.c.read();
		expect(o.c.newest?.version.version).toBe(3);
		const before = o.c.currentKey()?.id;
		expect(before).toBe(server.records[0]!.parsed.key_id);

		as('session-c');
		await c.c.read();
		expect(await removeDevices([gone.id], c.from)).toEqual({ step: 'done' });
		const removal = server.records.at(-1)!.parsed;
		expect(removal.why).toBe('removal');
		const hidden = { version: server.versions.pop()!, record: server.records.pop()! };

		const n = await End.of('session-n');
		await o.answer(await n.start());
		await n.frame();
		await o.frame();
		expect(o.answers).toEqual({ is: 'verified', line: null });
		expect(o.c.newest?.version.version).toBe(3);
		return { o, n, gone, removal, hidden };
	}

	async function showTheRemoval(
		o: End,
		hidden: Awaited<ReturnType<typeof beforeTheShare>>['hidden']
	) {
		server.versions.push(hidden.version);
		server.records.push(hidden.record);
		as('session-o');
		await o.c.read();
		expect(o.c.newest?.version.version).toBe(4);
		expect(o.c.currentKey()?.id).toBe(hidden.record.parsed.key_id);
	}

	async function sharedAcrossTheRemoval() {
		const { o, n, gone, removal, hidden } = await beforeTheShare();
		const nonce = holdsTheNonce(o);
		const from = lists.length;
		const sharing = o.share();
		await vi.waitFor(() => expect(nonce.reached()).toBe(true));
		expect(lists).toHaveLength(from);

		server.versions.push(hidden.version);
		server.records.push(hidden.record);
		as('session-o');
		await o.c.read();
		expect(o.c.newest?.version.version).toBe(4);
		expect(o.c.newest!.version.recipients.some((r) => r.id === gone.id)).toBe(false);
		expect(o.c.currentKey()?.id).toBe(removal.key_id);

		nonce.release();
		await sharing;
		return { o, n, gone, removal, from };
	}

	it('seals the key whose wraps go with the version, and not the key that it read before the wait', async () => {
		const { o, n, gone, removal } = await sharedAcrossTheRemoval();
		expect(o.answers).toEqual({ is: 'sent' });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.c.newest?.version.version).toBe(5);
		expect(n.c.newest!.version.recipients.some((r) => r.id === gone.id)).toBe(false);
		expect(n.c.root?.key).toBe(removal.key_id);
		expect(n.c.currentKey()?.id).toBe(removal.key_id);
	});

	it('does not give a removed device a wrap of the key that was made at its removal, also when the server held the request for the nonce and then showed the removal', async () => {
		const { gone, removal, from } = await sharedAcrossTheRemoval();
		expect(lists.length).toBeGreaterThan(from);

		const opened: string[] = [];
		for (const { key, to, bytes } of lists.slice(from).flatMap((l) => l.wraps)) {
			if (to !== gone.id) continue;
			if (await openWrap(unb64u(bytes)!, gone.x25519, USER, gone.id, key)) opened.push(key);
		}
		expect(opened).not.toContain(removal.key_id);
	});

	it('seals nothing when the server showed the removal during the passkey prompt, and the next press shares the key of the removal', async () => {
		const { o, n, gone, removal, hidden } = await beforeTheShare();
		let release = () => {};
		const answered = new Promise<void>((resolve) => (release = resolve));
		let prompted = false;
		vi.spyOn(navigator.credentials, 'get').mockImplementation(async (options) => {
			prompted = true;
			await answered;
			return prompts(passkey)(options);
		});
		const from = { lists: lists.length, log: server.log.length };
		const sharing = o.share();
		await vi.waitFor(() => expect(prompted).toBe(true));
		await showTheRemoval(o, hidden);
		release();
		await sharing;
		expect(o.answers).toEqual({ is: 'verified', line: null });
		expect(lists).toHaveLength(from.lists);
		expect(server.log.slice(from.log).filter((r) => r.endsWith('/sealed'))).toEqual([]);

		vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
		await o.share();
		expect(o.answers).toEqual({ is: 'sent' });
		await n.frame();
		expect(n.asks).toEqual({ is: 'done' });
		expect(n.c.newest!.version.recipients.some((r) => r.id === gone.id)).toBe(false);
		expect(n.c.root?.key).toBe(removal.key_id);
	});
});
