import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { stopAsk } from './ask';
import type { ListBody } from './api';
import { askedDb, KeyDb, type DeviceRecord } from './device';
import { parseVersion, text, type Recipient, type Version } from './encode';
import { AGE_SECONDS } from './rules';
import {
	approvers,
	byPasskey,
	finishSetup,
	makePairs,
	newRecoveryCode,
	removeDevices,
	removePasskey,
	setUpFromCode,
	turnOn,
	type Outcome
} from './setup';
import { Keychain } from './sync';
import { FakePasskey, prompts } from './testing/fake-passkey';
import { FakeServer } from './testing/fake-server';
import { Liar, type Lie, type Made, type Stored } from './testing/liar';

/**
 * What B opens isn't computed from `rules.ts`, so the check doesn't share a bug with
 * a rule. B doesn't keep the code that set it up; with it, B would open each wrap for
 * the code's recipient, and the claim would only be true after a new code.
 */

const USER = 'user-1';
const LONG = Number(import.meta.env.VITE_HOLDS_SEEDS ?? '0');
const FROM = Number(import.meta.env.VITE_HOLDS_FROM ?? '1');
const RUNS = 100;
/** Seeds past `RUNS` that broke the claim. */
const FOUND = [213, 787];
const SEEDS =
	LONG > 0
		? Array.from({ length: LONG }, (_, i) => i + FROM)
		: [...Array.from({ length: RUNS }, (_, i) => i + 1), ...FOUND];
const STEPS = 16;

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

let passkey: FakePasskey;
let second: FakePasskey;
let atPrompt: (() => Promise<void>) | null = null;
const deaf = new WeakSet<Keychain>();

beforeEach(async () => {
	passkey = await FakePasskey.make('passkey-1', true);
	second = await FakePasskey.make('passkey-2', true);
	fake.passkeys = [{ id: passkey.id, alg: -7, publicKey: passkey.entry.key, last_used_at: 1 }];
	localStorage.setItem('ashtwin:credential', passkey.id);
	const answer = prompts(passkey, second);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(async (options) => {
		const wait = atPrompt;
		atPrompt = null;
		await wait?.();
		return answer(options);
	});
});

afterEach(async () => {
	await stopAsk();
	vi.restoreAllMocks();
	localStorage.removeItem('ashtwin:credential');
});

function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

interface Honest {
	name: string;
	session: string;
	db: string;
	tabs: Keychain[];
	since: number | null;
}

type Kind =
	| 'read'
	| 'remove'
	| 'reload'
	| 'tab'
	| 'both'
	| 'age'
	| 'lie'
	| 'fork'
	| 'sign'
	| 'record'
	| 'wrap'
	| 'held'
	| 'add'
	| 'code'
	| 'passkey'
	| 'other'
	| 'delay';

const KINDS: [Kind, number][] = [
	['read', 6],
	['remove', 4],
	['reload', 2],
	['tab', 1],
	['both', 2],
	['age', 1],
	['lie', 3],
	['fork', 3],
	['sign', 1],
	['record', 2],
	['wrap', 1],
	['held', 2],
	['add', 3],
	['code', 1],
	['passkey', 1],
	['other', 1],
	['delay', 6]
];

const DELAYED: Kind[] = ['remove', 'add', 'code', 'passkey', 'other', 'age', 'read'];

const LIES: Lie[] = ['older', 'omit', 'repeat', 'reorder', 'unstored', 'nonces'];

const has = (v: Pick<Version, 'recipients'>, id: string) => v.recipients.some((r) => r.id === id);

const usable = (t: Keychain) => t.setUp && !t.less;

async function until(ok: () => boolean, ms = 2000): Promise<boolean> {
	for (let waited = 0; waited < ms && !ok(); waited += 5) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return ok();
}

/** Each page has taken the list that another page of its device stored, or doesn't
    give a key. Under load the message between two pages takes longer than a step. */
async function heard(devices: readonly Honest[]): Promise<boolean> {
	for (const d of devices) {
		const stored = (await d.tabs[0]?.db.get('list'))?.versions ?? [];
		const behind = d.tabs.some(
			(t) => !t.less && !deaf.has(t) && stored.some((v, i) => t.versions[i]?.hash !== v.hash)
		);
		if (behind) return false;
	}
	return true;
}

async function settled(devices: readonly Honest[]): Promise<void> {
	for (let waited = 0; waited < 1000 && !(await heard(devices)); waited += 10) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** A change that adds a device, as the answer to an ask makes it. */
async function addsDevice(t: Keychain, label: string): Promise<string> {
	const made = await makePairs(false);
	const n: Recipient = {
		id: made.id,
		kind: 'device',
		x25519: made.publicX25519,
		ecdsa: made.publicEcdsa,
		label,
		passkey: null
	};
	try {
		const answer = await t.state();
		t.take(answer);
		return await t.change(
			(base) => ({ passkeys: base.passkeys, recipients: [...base.recipients, n] }),
			{ approval: byPasskey(t, approvers(t, answer)) }
		);
	} catch (err) {
		if (err instanceof TypeError || err instanceof ReferenceError) throw err;
		return `refused, ${String(err)}`;
	}
}

async function run(seed: number, three: boolean): Promise<string | null> {
	const rand = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
	const server = new FakeServer();
	server.passkeys = [passkey.entry, second.entry];
	const liar = new Liar(server, USER, rand);
	const uninstall = [server.install()];
	const honest: Honest[] = [];
	const knowing = new WeakSet<Keychain>();
	const chains: Keychain[] = [];
	const names: string[] = [];
	const trace: string[] = [];
	let broken: string | null = null;
	let b: { device: DeviceRecord; had: Made[]; made: Made[] } | null = null;
	let added = 0;

	const as = (session: string) => {
		server.session = session;
		fake.session = { id: session, label: `Browser ${session}` };
	};

	const removesB = (sent: string): boolean => {
		const version = parseVersion(text(sent));
		const before = version?.prev ? liar.versions.get(version.prev) : undefined;
		return (
			b !== null && !!version && !has(version, b.device.id) && !!before && has(before, b.device.id)
		);
	};

	async function open(session: string, db: string, d?: Honest, late = false): Promise<Keychain> {
		as(session);
		const hears = late ? vi.spyOn(KeyDb.prototype, 'onOther').mockImplementation(() => {}) : null;
		const chain = await Keychain.open(USER, db).finally(() => hears?.mockRestore());
		if (late) deaf.add(chain);
		chains.push(chain);
		if (!d) return chain;
		const send = chain.send.bind(chain);
		chain.send = async (route, body, hash, setup) => {
			const out = await send(route, body, hash, setup);
			if (out === 'taken' && route === 'list' && removesB((body as ListBody).version)) {
				knowing.add(chain);
				d.since ??= liar.requests;
			}
			return out;
		};
		d.tabs.push(chain);
		return chain;
	}

	function observe(): void {
		const id = b?.device.id;
		if (id === undefined) return;
		for (const d of honest) {
			for (const t of d.tabs) {
				const seen = t.versions.some((v, i) => {
					const before = t.versions[i - 1];
					return before !== undefined && has(before.version, id) && !has(v.version, id);
				});
				if (seen) {
					knowing.add(t);
					d.since ??= liar.requests;
				}
			}
		}
	}

	function check(all: boolean): string | null {
		if (!b) return null;
		const ids = [b.device.id];
		const had = [...b.had, ...b.made].map((m) => m.id);
		const theirs = liar.opens(ids, had);
		// A page that hears late gives a sender the key from before the removal until it reads.
		const checked = (t: Keychain) => knowing.has(t) || (all && !deaf.has(t));
		for (const d of honest) {
			const since = d.since;
			if (since === null) continue;
			for (const t of d.tabs.filter(checked)) {
				const key = t.currentKey()?.id;
				if (key !== undefined && theirs.has(key)) {
					return `${d.name} encrypts under ${key}, which B opens`;
				}
			}
			const without = liar.opens(ids, had, (g) => g.session === d.session && g.at >= since);
			const gave = [...theirs].filter((k) => !without.has(k));
			if (gave.length > 0) return `${d.name} gave B the key ${gave.join(', ')}`;
		}
		return null;
	}

	uninstall.push(
		liar.install(() => {
			observe();
			broken ??= check(false);
		})
	);

	const device = (name: string): Honest => {
		const d: Honest = {
			name,
			session: `session-${name}`,
			db: `holds-${crypto.randomUUID()}`,
			tabs: [],
			since: null
		};
		names.push(d.db);
		honest.push(d);
		return d;
	};

	const nameOf = (id: string): string =>
		id === b?.device.id
			? 'B'
			: (honest.find((h) => h.tabs.some((p) => p.device?.id === id))?.name ??
				server.versions.flatMap((v) => v.parsed.recipients).find((r) => r.id === id)?.label ??
				'a device');

	async function forked(n: number): Promise<boolean> {
		const base = server.versions[n - 2];
		if (!b || !base || !has(base.parsed, b.device.id)) return false;
		liar.fork(await liar.version(b.device, base, base.parsed.recipients));
		return true;
	}

	const outcome = (route: 'list' | 'user'): string => {
		const r = rand();
		const post = `POST /api/keys/${route}`;
		const then = (what: string, act: () => Promise<unknown>) => {
			server.after = async (request) => {
				if (request !== post) return;
				server.after = null;
				await act();
			};
			return what;
		};
		if (r < 0.35) return 'taken';
		if (r < 0.45) {
			server.next.set(`POST /${route}`, [409]);
			return 'refused';
		}
		if (r < 0.55) {
			server.instead.set(post, 409);
			return 'taken with a 409';
		}
		if (r < 0.65) {
			server.lose = post;
			return 'taken with no answer';
		}
		if (r < 0.85 || route === 'user') {
			const lie = pick(LIES);
			return then(`taken, and the next read gets ${lie}`, async () => liar.lies.push(lie));
		}
		return then('taken, and then the server has a version that B signed in its place', () =>
			forked(server.versions.length)
		);
	};
	const clearOutcome = () => {
		server.next.clear();
		server.instead.clear();
		server.lose = null;
		server.after = null;
	};
	const stash = () => {
		const kept = {
			next: new Map(server.next),
			instead: new Map(server.instead),
			lose: server.lose,
			after: server.after,
			lies: liar.lies
		};
		clearOutcome();
		liar.lies = [];
		return () => {
			Object.assign(server, { next: kept.next, instead: kept.instead });
			server.lose = kept.lose;
			server.after = kept.after;
			liar.lies = kept.lies;
		};
	};

	const withId = (id: string): Stored | undefined =>
		server.versions.findLast((v) => has(v.parsed, id));

	function prompt(): { reached: () => boolean; release: () => void } {
		let release = () => {};
		const until = new Promise<void>((r) => (release = r));
		let reached = false;
		atPrompt = async () => {
			reached = true;
			await until;
		};
		return {
			reached: () => reached,
			release: () => {
				atPrompt = null;
				release();
			}
		};
	}

	async function meanwhile(d: Honest, t: Keychain): Promise<string> {
		const B = b!;
		const page = d.tabs.find((p) => p !== t) ?? (await open(d.session, d.db, d));
		const others = honest.filter((h) => h !== d && h.tabs.some(usable));
		const x = others.length > 0 ? pick(others) : d;
		const u = x === d ? page : pick(x.tabs.filter(usable));
		let did = `${x.name} does nothing`;
		if (usable(u)) {
			const listsB = u.newest !== undefined && has(u.newest.version, B.device.id);
			const kind = listsB ? 'remove' : pick<Kind>(['other', 'add', 'code']);
			const restore = stash();
			did = (await act(kind, x, u, false)) ?? did;
			restore();
		}
		as(d.session);
		await page.read();
		await settled([d]);
		return `${did} in ${x === d ? 'another page' : 'its page'}, and another page of ${d.name} reads`;
	}

	async function act(kind: Kind, d: Honest, t: Keychain, lies = true): Promise<string | null> {
		const B = b!;
		const posted = (route: 'list' | 'user') => (lies ? outcome(route) : 'taken');
		const done = () => {
			if (lies) clearOutcome();
		};
		switch (kind) {
			case 'read':
				as(d.session);
				await t.read();
				return `${d.name} reads`;
			case 'remove': {
				as(d.session);
				await t.read();
				if (!t.newest || !has(t.newest.version, B.device.id) || !t.setUp) return `${d.name} reads`;
				const post = posted('list');
				const out = await removeDevices([B.device.id], Promise.resolve(t));
				done();
				return `${d.name} removes B (${post}): ${out.step}`;
			}
			case 'reload': {
				observe();
				t.stop();
				d.tabs = d.tabs.filter((x) => x !== t);
				const late = rand() < 1 / 3;
				const next = await open(d.session, d.db, d, late);
				await next.read();
				return `${d.name} reloads a page${late ? ' that hears the other pages late' : ''}`;
			}
			case 'tab': {
				if (d.tabs.length > 1) return null;
				const late = rand() < 1 / 3;
				const next = await open(d.session, d.db, d, late);
				await next.read();
				return `${d.name} opens a second page${late ? ' that hears the first late' : ''}`;
			}
			case 'both': {
				if (d.tabs.length < 2) return null;
				const lie = pick(LIES);
				liar.lies.push(lie);
				as(d.session);
				await Promise.all(d.tabs.map((x) => x.read()));
				return `${d.name} reads in both pages, and one read gets ${lie}`;
			}
			case 'age': {
				server.time += AGE_SECONDS;
				as(d.session);
				const post = posted('user');
				await t.read();
				done();
				return `30 days pass, and ${d.name} reads (a new key ${post})`;
			}
			case 'lie': {
				const lies = [pick(LIES), pick(LIES)].slice(0, 1 + Math.floor(rand() * 2));
				liar.lies.push(...lies);
				as(d.session);
				await t.read();
				return `${d.name} reads, and the server shows ${lies.join(' then ')}`;
			}
			case 'fork': {
				const removal = server.versions.findLast(
					(v, i) =>
						i > 0 && has(server.versions[i - 1]!.parsed, B.device.id) && !has(v.parsed, B.device.id)
				);
				const at = (removal ?? pick(server.versions.slice(1)))?.version ?? 0;
				if (!(await forked(at))) return null;
				return `the server shows a version ${at} that B signed in place of its own, and nothing after it`;
			}
			case 'sign': {
				const top = server.versions.at(-1)!;
				const listed = withId(B.device.id)!;
				const back = has(top.parsed, B.device.id)
					? top.parsed.recipients
					: [...top.parsed.recipients, listed.parsed.recipients.find((r) => r.id === B.device.id)!];
				server.versions.push(await liar.version(B.device, top, back));
				return `B signs version ${top.version + 1} on top of the newest, with B in it`;
			}
			case 'record': {
				const list = rand() < 0.7 ? withId(B.device.id)! : server.versions.at(-1)!;
				const from = pick([...B.had, ...B.made]);
				const to = rand() < 0.5 ? list.parsed.recipients.map((r) => r.id) : [B.device.id];
				B.made.push(await liar.record(B.device, list, from, to, 'session-B'));
				return `B makes a key with a record of list version ${list.version}`;
			}
			case 'held': {
				const held = liar.hold('PUT /api/keys/wraps/');
				// So that the read sends a wrap for the server to hold.
				liar.lies.push('unstored');
				as(d.session);
				let ended = false;
				const reading = t.read().finally(() => (ended = true));
				await until(() => held.reached() || ended);
				const removed: string[] = [];
				const removals: Promise<unknown>[] = [];
				for (let i = 0; held.reached() && i < 2; i++) {
					const u = pick(d.tabs);
					const x = u.newest?.version.recipients.find(
						(r) => r.kind === 'device' && r.id !== u.device?.id && !removed.includes(r.id)
					);
					if (!x || u.less || !u.setUp) break;
					const count = server.versions.length;
					removals.push(removeDevices([x.id], Promise.resolve(u)));
					await until(() => server.versions.length > count, 500);
					removed.push(x.id);
				}
				held.release();
				await reading;
				await Promise.all(removals);
				const them = removed.map(nameOf).join(' and ') || 'nothing';
				return `${d.name} reads, the server holds its wrap, and meanwhile it removes ${them}`;
			}
			case 'wrap': {
				const id = t.device?.id;
				const to = id && withId(id)?.parsed.recipients.find((r) => r.id === id);
				if (B.made.length === 0 || !to) return null;
				await liar.wrap(B.device, pick(B.made), to, 'session-B');
				return `B wraps a key that it made for ${d.name}`;
			}
			case 'add': {
				if (!usable(t)) return null;
				as(d.session);
				const post = posted('list');
				const out = await addsDevice(t, `N${++added}`);
				done();
				return `${d.name} adds device N${added} (${post}): ${out}`;
			}
			case 'code': {
				if (!usable(t)) return null;
				as(d.session);
				const post = posted('list');
				const out = await (await newRecoveryCode(Promise.resolve(t)))?.save();
				done();
				return `${d.name} makes a new recovery code (${post}): ${out?.step}`;
			}
			case 'passkey': {
				if (!usable(t)) return null;
				as(d.session);
				const listed = t.newest!.version.passkeys.map((p) => p.id);
				const post = posted('list');
				let out: Outcome;
				if (listed.length < 2) {
					const id = [passkey, second].find((p) => !listed.includes(p.id))!.id;
					const finishing = await finishSetup(id, Promise.resolve(t));
					out = 'confirm' in finishing ? await finishing.confirm({ kind: 'passkey' }) : finishing;
				} else {
					out = await removePasskey(pick(listed), Promise.resolve(t));
				}
				done();
				const what = listed.length < 2 ? 'adds a passkey' : 'removes a passkey';
				return `${d.name} ${what} (${post}): ${out.step}`;
			}
			case 'other': {
				if (!usable(t)) return null;
				const own = t.device?.id;
				const xs = t.newest!.version.recipients.filter(
					(r) => r.kind === 'device' && r.id !== own && r.id !== B.device.id
				);
				if (xs.length === 0) return null;
				const x = pick(xs);
				as(d.session);
				const post = posted('list');
				const out = await removeDevices([x.id], Promise.resolve(t));
				done();
				return `${d.name} removes ${nameOf(x.id)} (${post}): ${out.step}`;
			}
			case 'delay': {
				if (!usable(t)) return null;
				const what = pick(DELAYED);
				const nth = 1 + Math.floor(rand() * 5);
				// So that the action's `nonce()` requests one, and the server can hold that request.
				const bare = rand() < 0.5;
				if (bare) liar.lies.unshift('nonces');
				const where = rand();
				const held = where < 0.25 ? prompt() : liar.hold('', nth, d.session, where < 0.5);
				const wait =
					where < 0.25
						? 'the passkey prompt waited'
						: `the server held its request ${nth}${where < 0.5 ? ' before it took it' : ''}`;
				let ended = false;
				as(d.session);
				const doing = act(what, d, t).finally(() => (ended = true));
				await until(() => held.reached() || ended);
				const during = held.reached() ? await meanwhile(d, t) : null;
				as(d.session);
				held.release();
				const did = (await doing) ?? `${d.name} does nothing`;
				const first = bare ? ', its first read with no nonce' : '';
				return during === null ? `${did}${first}` : `${did}${first}; ${wait} while ${during}`;
			}
		}
	}

	try {
		const a = device('A');
		const first = await open(a.session, a.db, a);
		const shown = await turnOn(Promise.resolve(first));
		if ((await shown?.save())?.step !== 'done') throw new Error('turning encryption on failed');
		const theirs = `holds-${crypto.randomUUID()}`;
		names.push(theirs);
		const removed = await open('session-B', theirs);
		if ((await setUpFromCode(shown!.code, Promise.resolve(removed))).step !== 'done') {
			throw new Error('the setup of B failed');
		}
		if (three) {
			const c = device('C');
			const tab = await open(c.session, c.db, c);
			if ((await setUpFromCode(shown!.code, Promise.resolve(tab))).step !== 'done') {
				throw new Error('the setup of C failed');
			}
		}
		for (const d of honest) {
			as(d.session);
			await d.tabs[0]!.read();
		}
		const had: Made[] = [];
		for (const id of removed.userKeys.keys()) {
			const record = server.records.find((r) => r.parsed.key_id === id);
			const bytes = await removed.bytesOf(id);
			if (record && bytes) had.push({ id, bytes, check: record.parsed.check });
		}
		b = { device: removed.device!, had, made: [] };

		const total = KINDS.reduce((n, [, w]) => n + w, 0);
		for (let step = 0; step < STEPS && broken === null; step++) {
			let roll = rand() * total;
			const [kind] = KINDS.find(([, w]) => (roll -= w) < 0) ?? KINDS[0]!;
			const d = pick(honest.filter((h) => h.tabs.length > 0));
			const name = await act(kind, d, pick(d.tabs));
			if (name !== null) trace.push(name);
			await settled(honest);
			observe();
			broken ??= check(true);
		}
	} catch (err) {
		const what = err instanceof Error ? `${err.constructor.name}, ${err.message}` : String(err);
		broken ??= `a move threw: ${what}`;
	} finally {
		for (const c of chains) c.stop();
		for (const u of uninstall.reverse()) u();
		for (const name of names.flatMap((n) => [n, askedDb(n)])) indexedDB.deleteDatabase(name);
	}
	if (import.meta.env.VITE_HOLDS_TRACE) console.log(`seed ${seed}\n  ${trace.join('\n  ')}`);
	return (
		broken && `seed ${seed}, ${three ? 'three' : 'two'} devices: ${broken}\n  ${trace.join('\n  ')}`
	);
}

describe('a malicious server, with a device that was removed and still signs', () => {
	test(
		'cannot make a device that made or verified the removal encrypt under a key that the removed device has, or give it a newer key',
		async () => {
			const failed: string[] = [];
			for (const seed of SEEDS) {
				const broke = await run(seed, seed % 2 === 0);
				if (broke) failed.push(broke);
			}
			if (LONG > 0) {
				const lines = failed.map((f) => f.split('\n')[0]).join('\n');
				console.log(`${failed.length} of ${SEEDS.length} seeds broke the claim\n${lines}`);
			}
			expect(failed).toEqual([]);
		},
		LONG > 0 ? LONG * 3000 : 120_000
	);
});
