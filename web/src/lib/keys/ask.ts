/**
 * One device asks another for the user key. N is the device that asks, and O is
 * the one that answers. Each end proves the six digits to the other with CPace,
 * so the server, which passes every message, can only test a guess by running
 * CPace itself with one of the devices, one guess per run.
 */

import { recordError } from '$lib/report/errors';
import { feedOpen, feedOpens } from '$lib/api/feed';
import { dropRejection } from '$lib/app/errors';
import type { Enrolled } from '$lib/auth/admit';
import { auth } from '$lib/auth/auth';

import {
	askKeys,
	confirmation,
	confirms,
	lvCat,
	openMessage,
	outputId,
	passkeyAnchorKey,
	sealAnchor,
	sealMessage,
	type AskKeys,
	type Confirmed
} from './aead';
import * as api from './api';
import { KeysError, NotOffered } from './api';
import { isk, message, newScalar, type Role, type Shared } from './cpace';
import { askedDb, KeyDb, type RootRecord } from './device';
import {
	b64u,
	cleanLabel,
	concat,
	encodeVersion,
	LABEL,
	parseVersion,
	parts,
	recipientId,
	sha256,
	sign,
	text,
	unb64u,
	type Bytes,
	type Passkey,
	type Recipient,
	type Sealed,
	type Version
} from './encode';
import { LINES } from './lines';
import { rules, type Listed } from './rules';
import {
	approvers,
	byPasskey,
	deviceLabel,
	deviceRecord,
	makePairs,
	Rejected,
	takeList,
	type Made
} from './setup';
import { keys, type Ask, type AskPasskey, type AskSent } from './state.svelte';
import { chain, listedOf, type Keychain } from './sync';

export const ASK_LINES = {
	mismatch: "That code doesn't match. Try again.",
	unfinished: "Setup didn't finish. Try again.",
	limit: 'Too many tries today. Use your passkey or your recovery code.',
	noKey: "Couldn't set up this device. The other device couldn't share your key. Try another way.",
	gone: 'That device is no longer asking to be set up.',
	cannot:
		"This device can't share your key right now. Use another device, or set up that device with your recovery code."
} as const;

const LASTS_MS = 10 * 60 * 1000;
const AGAIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const IN_A_DAY = 5;
const TICK_MS = 5000;
const TRIES = 3;
const NO_DATA = new Uint8Array(0);
const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

const decoder = new TextDecoder();
const unreached = (err: KeysError): boolean => err.status === 0 || err.status >= 500;
const endsInTime = dropRejection('the server ends the ask after ten minutes');
const atNextTick = dropRejection('the other device finds the version at its next tick');
const readFailed = (err: unknown) => recordError('reading the keys failed', err);

/** Everything in the ask but its CPace message. The server can't change any of
    it without making a confirmation fail. */
function channelOf(user: string, sent: AskSent): Bytes {
	const p = sent.passkey;
	const texts = [
		'ashtwin ask v1',
		user,
		sent.x25519,
		sent.ecdsa,
		sent.label,
		sent.sid,
		p?.id ?? '',
		p ? String(p.alg) : '',
		p?.key ?? '',
		p?.recipient?.x25519 ?? '',
		p?.recipient?.ecdsa ?? ''
	];
	return lvCat(texts.map(text));
}

function sharedOf(user: string, sent: AskSent, digits: string): Shared | null {
	const sid = unb64u(sent.sid);
	return sid && { password: text(digits), channel: channelOf(user, sent), sid };
}

interface Agreed {
	keys: AskKeys;
	over: Confirmed;
}

/** `n` and `o` are the CPace messages of the two devices. */
async function agree(
	shared: Shared,
	scalar: Bytes,
	mine: Role,
	n: Bytes,
	o: Bytes
): Promise<Agreed | null> {
	const side = (message: Bytes) => ({ message, data: NO_DATA });
	const secret = await isk(shared.sid, scalar, mine, side(n), side(o));
	if (!secret) return null;
	return { keys: await askKeys(secret), over: { sid: shared.sid, channel: shared.channel, n, o } };
}

/** A remainder of all 2^32 values would make the low codes more likely. */
function newDigits(): string {
	const below = 4_294_000_000;
	const word = new Uint32Array(1);
	do crypto.getRandomValues(word);
	while (word[0]! >= below);
	return String(word[0]! % 1_000_000).padStart(6, '0');
}

let fetches = 0;
/** `feedOpens()` when the last successful read of the asks started. */
let readWith = -1;

/** `seq` orders the reads by their start. A read that started before a request
    of this device was answered can lack what that request did. */
type Read = { asks: Ask[]; seq: number } | { status: number } | null;

const isSetUp = (c: Keychain): boolean => c.device !== null && rules.setUp(rules, c.deviceFacts());

/** A page doesn't show an ask that its device can do nothing with. */
function none(): null {
	if (keys.asks.length > 0) keys.asks = [];
	return null;
}

/** Null on a device that neither asks nor can answer. */
async function fetchAsks(c: Keychain | null): Promise<Read> {
	if (!c || (asking?.c !== c && !isSetUp(c))) return none();
	const seq = ++fetches;
	const opens = feedOpens();
	try {
		const { asks } = await api.readAsks();
		const ended = keys.asks.some((was) => !asks.some((ask) => ask.id === was.id));
		keys.asks = asks;
		readWith = opens;
		// The device of an ask that ended can be set up now, and the list that this
		// page has is from before its session and its anchor. No step of an ask should
		// wait for this read.
		if (ended && asking?.c !== c) void c.read().catch(readFailed);
		return { asks, seq };
	} catch (err) {
		if (err instanceof NotOffered) return none();
		if (!(err instanceof KeysError)) throw err;
		if (err.status === 401) none();
		return { status: err.status };
	}
}

let last: Promise<unknown> = Promise.resolve();

/** One step of an ask at a time; a frame, a tick and a press can each start one. */
function serial<T>(step: () => Promise<T>): Promise<T> {
	const next = last.then(step, step);
	last = next.catch(dropRejection('the caller of this step has it'));
	return next;
}

type Over = 'ended' | 'noKey' | 'limit';

type Stage =
	| { is: 'asks' }
	/** A version of the list has the device since `at`, and no wrap has opened. */
	| { is: 'placed'; at: number }
	/** The device is set up. The anchor of its passkey isn't stored yet. */
	| { is: 'anchors' }
	| { is: 'over'; why: Over };

/** The recipient of the passkey that this device made, until its anchor is
    stored. No field has the output, or a private key that script can read. */
interface KeptRecipient {
	id: string;
	/** Signs the request that stores the anchor. */
	signs: CryptoKey;
	/** Seals `pkcs8` and the anchor. */
	key: CryptoKey;
	output: string;
	/** The PKCS #8 of both private keys under `key`: a nonce, and then the ciphertext. */
	pkcs8: string;
	/** A second try sends the same bytes; the server refuses other bytes for a recipient. */
	anchor: string | null;
}

interface AskRecord {
	/** Null until the server answers the `POST`. */
	id: string | null;
	/** Milliseconds. */
	made: number;
	digits: string;
	scalar: string;
	sent: AskSent;
	/** Null after an ask that failed. */
	device: Made | null;
	recipient: KeptRecipient | null;
	/** What the device had before the ask. A setup that fails puts it back. */
	was: { fresh: boolean; root: RootRecord | null };
	/** The highest count of refused answers that the server gave. */
	failed: number;
	/** Each answer that the device spent one of its `TRIES` on. */
	tried: string[];
	confirmed: { answer: string; confirm: string; seal: CryptoKey } | null;
	sealed: Sealed | null;
	stage: Stage;
}

interface Asking {
	c: Keychain;
	record: AskRecord;
	/** The newest read that started before the server answered this device. */
	since: number;
	/** This page has read the keys since the device was placed. */
	opened: boolean;
}

export type AskShown =
	| { is: 'idle' }
	| { is: 'asking'; digits: string; line: string | null }
	| { is: 'failed'; why: Over; line: string }
	| { is: 'done' };

const OVER_LINES: Record<Over, string> = {
	ended: ASK_LINES.unfinished,
	noKey: ASK_LINES.noKey,
	limit: ASK_LINES.limit
};

let asking: Asking | null = null;
let shown: AskShown = { is: 'idle' };
const watching = new Set<(shown: AskShown) => void>();

function show(next: AskShown): void {
	shown = next;
	for (const watch of watching) watch(next);
}

export function watchAsk(watch: (shown: AskShown) => void): () => void {
	watching.add(watch);
	watch(shown);
	return () => watching.delete(watch);
}

function shownOf(record: AskRecord): AskShown {
	const { stage } = record;
	if (stage.is === 'over') return { is: 'failed', why: stage.why, line: OVER_LINES[stage.why] };
	if (stage.is === 'anchors') return { is: 'done' };
	return { is: 'asking', digits: record.digits, line: null };
}

/** Another tab of this device may have begun a newer ask, or ended this one. The
    record of that tab is the one to keep. */
async function stored(a: Asking): Promise<boolean> {
	const record = (await a.c.db.get('ask')) as AskRecord | null;
	return record?.sent.sid === a.record.sent.sid;
}

const used = (record: AskRecord): number => Math.max(record.tried.length, record.failed);

/** One transaction, so that no write removes a try that another tab took. */
async function save(a: Asking, take?: (record: AskRecord) => void): Promise<void> {
	const { record } = a;
	await a.c.db.change('ask', (was) => {
		const kept = was as AskRecord | null;
		if (kept?.sent.sid !== record.sent.sid) return null;
		record.tried = [...new Set([...kept.tried, ...record.tried])];
		take?.(record);
		return record;
	});
}

/** True when the ask has a try for `answer`. Every tab of the device takes its tries
    from the one stored record, because the server can show each tab another answer. */
async function takes(a: Asking, answer: string): Promise<boolean> {
	let may = false;
	await save(a, (record) => {
		const again = record.tried.includes(answer);
		may = again || used(record) < TRIES;
		if (may && !again) record.tried.push(answer);
	});
	return may;
}

async function forget(a: Asking, next: AskShown): Promise<void> {
	if (await stored(a)) await a.c.db.drop('ask');
	if (asking === a) asking = null;
	show(next);
}

async function fail(a: Asking, why: Over, line = OVER_LINES[why]): Promise<void> {
	const { id } = a.record;
	a.record.device = null;
	a.record.stage = { is: 'over', why };
	await save(a);
	show({ is: 'failed', why, line });
	if (id !== null) await api.endAsk(id).catch(endsInTime);
}

async function finish(a: Asking): Promise<void> {
	const { id } = a.record;
	if (id !== null) await api.endAsk(id).catch(endsInTime);
	await forget(a, { is: 'done' });
}

async function keepRecipient(made: Made, output: Bytes): Promise<KeptRecipient> {
	const key = await passkeyAnchorKey(output);
	const x25519 = await crypto.subtle.exportKey('pkcs8', made.x25519.privateKey);
	const ecdsa = await crypto.subtle.exportKey('pkcs8', made.ecdsa.privateKey);
	const both = { x25519: b64u(new Uint8Array(x25519)), ecdsa: b64u(new Uint8Array(ecdsa)) };
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const params = { name: 'AES-GCM', iv };
	const sealed = await crypto.subtle.encrypt(params, key, text(JSON.stringify(both)));
	return {
		id: made.id,
		signs: await crypto.subtle.importKey('pkcs8', ecdsa, P256, false, ['sign']),
		key,
		output: await outputId(output),
		pkcs8: b64u(concat(iv, new Uint8Array(sealed))),
		anchor: null
	};
}

interface PasskeyPart {
	sent: AskPasskey;
	recipient: KeptRecipient | null;
}

/** The key is never the one that the server lists, which could belong to the server. Null
    when the account doesn't list the passkey with the device's key, because the other
    device doesn't answer an ask with such a passkey. */
async function passkeyPart(
	enrolled: Enrolled | null,
	old: AskRecord | null
): Promise<PasskeyPart | null> {
	const was = old?.sent.passkey ?? null;
	const id = enrolled ? enrolled.id : (was?.id ?? null);
	const key = enrolled ? (enrolled.made ?? null) : was && { alg: was.alg, publicKey: was.key };
	if (id === null || !key) return null;
	const rows = await auth.passkeys.list().catch(() => []);
	const lists = rows.some((p) => p.id === id && p.alg === key.alg && p.publicKey === key.publicKey);
	if (!lists) return null;
	if (!enrolled) return was && { sent: was, recipient: old?.recipient ?? null };
	const entry = { id, alg: key.alg, key: key.publicKey };
	if (!enrolled.output) return { sent: { ...entry, recipient: null }, recipient: null };
	const made = await makePairs(true);
	const recipient = { x25519: made.publicX25519, ecdsa: made.publicEcdsa };
	return {
		sent: { ...entry, recipient },
		recipient: await keepRecipient(made, new Uint8Array(enrolled.output))
	};
}

/** The digits show once the server has the ask, so a refused ask shows none. */
async function post(a: Asking, line: string | null = null): Promise<void> {
	try {
		a.record.id = (await api.postAsk(a.record.sent)).id;
		a.since = fetches;
		await save(a);
		show({ is: 'asking', digits: a.record.digits, line });
	} catch (err) {
		if (!(err instanceof KeysError)) throw err;
		if (err.status === 429) return fail(a, 'limit');
		return fail(a, 'ended', unreached(err) ? LINES.reach : LINES.failed);
	}
}

/** `IN_A_DAY` bounds the guesses of a malicious server, so the device counts each
    ask that it makes, whatever the server answers. */
async function counted(c: Keychain, now: number): Promise<boolean> {
	const db = await KeyDb.open(askedDb(c.db.name));
	try {
		return await db.change('asked', (was) => {
			const day = (was ?? []).filter((at) => now - at < DAY_MS);
			return day.length < IN_A_DAY ? [...day, now] : null;
		});
	} finally {
		db.close();
	}
}

/** Everything is in the `ask` record before the ask is sent, so a reload resumes
    from it. */
async function begin(c: Keychain, enrolled: Enrolled | null, line: string | null): Promise<void> {
	const old = asking?.c === c ? asking.record : ((await c.db.get('ask')) as AskRecord | null);
	const passkey = await passkeyPart(enrolled, old);
	const device = await makePairs(false);
	const digits = newDigits();
	const scalar = newScalar();
	const sent: AskSent = {
		x25519: device.publicX25519,
		ecdsa: device.publicEcdsa,
		label: await deviceLabel(),
		sid: b64u(crypto.getRandomValues(new Uint8Array(16))),
		message: '',
		passkey: passkey?.sent ?? null
	};
	const shared = sharedOf(c.user, sent, digits);
	if (!shared) throw new Error('the ask has no session id');
	sent.message = b64u(await message(shared, scalar));
	const record: AskRecord = {
		id: null,
		made: Date.now(),
		digits,
		scalar: b64u(scalar),
		sent,
		device,
		recipient: passkey?.recipient ?? null,
		was: { fresh: c.versions.length === 0, root: c.root },
		failed: 0,
		tried: [],
		confirmed: null,
		sealed: null,
		stage: { is: 'asks' }
	};
	// An ask past `IN_A_DAY` is stored as over, or a reload would send it.
	if (!(await counted(c, record.made))) record.stage = { is: 'over', why: 'limit' };
	await c.db.put('ask', record);
	asking = { c, record, since: fetches, opened: false };
	if (record.stage.is === 'over') return fail(asking, 'limit');
	await post(asking, line);
}

/** Starts an ask on a device that is signed in and not set up. `enrolled` is the
    passkey that the device just made. The ask only includes it when the account
    lists it with the device's key. */
export async function startAsk(enrolled: Enrolled | null = null, from = chain()): Promise<void> {
	try {
		await serial(async () => {
			const c = await from;
			if (c) await begin(c, enrolled, null);
		});
	} finally {
		pulse();
	}
}

export async function resumeAsk(from = chain()): Promise<boolean> {
	const c = await serial(async () => {
		const c = await from;
		if (!c || asking?.c === c) return c;
		const record = (await c.db.get('ask')) as AskRecord | null;
		if (!record) return null;
		asking = { c, record, since: fetches, opened: false };
		show(shownOf(record));
		return c;
	});
	if (c && asking?.c === c) await readAsks(Promise.resolve(c));
	return c !== null && asking?.c === c;
}

/** For a press of another way to set the device up. */
export async function stopAsk(): Promise<void> {
	await serial(async () => {
		const a = asking;
		// A version of the list has the device. In `placed` a wrap for it can still
		// come; in `anchors` the device is set up.
		if (!a || a.record.stage.is === 'placed' || a.record.stage.is === 'anchors') return;
		const { id, stage } = a.record;
		if (id !== null && stage.is === 'asks') await api.endAsk(id).catch(endsInTime);
		await forget(a, { is: 'idle' });
	});
	pulse();
}

async function answered(a: Asking, id: string, answer: string): Promise<void> {
	const { c, record } = a;
	if (!(await takes(a, answer))) return;
	const bytes = unb64u(answer);
	const shared = sharedOf(c.user, record.sent, record.digits);
	const n = unb64u(record.sent.message);
	const scalar = unb64u(record.scalar);
	let agreed: Agreed | null = null;
	if (bytes?.length === 64 && shared && n && scalar) {
		agreed = await agree(shared, scalar, 'initiator', n, bytes.subarray(0, 32));
		const tag = bytes.subarray(32);
		if (agreed && !(await confirms(agreed.keys.confirmO, tag, agreed.over))) agreed = null;
	}
	if (agreed) {
		const confirm = b64u(await confirmation(agreed.keys.confirmN, agreed.over));
		record.confirmed = { answer, confirm, seal: agreed.keys.seal };
		await save(a);
		await api.putAskStep(id, 'confirm', confirm);
		a.since = fetches;
		return;
	}
	const over = used(record) >= TRIES;
	// Show the line before the request; its response can be lost, and no later read
	// then shows it.
	if (!over) show({ is: 'asking', digits: record.digits, line: ASK_LINES.mismatch });
	try {
		await api.putAskStep(id, 'failed');
	} catch (err) {
		// A 409 means an earlier try of this request refused the answer.
		if (!(err instanceof KeysError && err.status === 409)) throw err;
	}
	a.since = fetches;
	if (over) await begin(c, null, ASK_LINES.mismatch);
}

/** `theirs` is the server's count of refused answers. */
async function refused(a: Asking, theirs: number): Promise<void> {
	const { record } = a;
	record.failed = Math.max(record.failed, theirs);
	if (used(record) >= TRIES) return begin(a.c, null, ASK_LINES.mismatch);
	await save(a);
	show({ is: 'asking', digits: record.digits, line: ASK_LINES.mismatch });
}

/** A device only keeps the sealed message with the highest count, because after a
    version that the list didn't take, the other device seals again for its next one. */
async function unseal(a: Asking, sealed: string): Promise<void> {
	const { record } = a;
	const bytes = unb64u(sealed);
	const opened = record.confirmed && bytes && (await openMessage(record.confirmed.seal, bytes));
	if (!opened || opened.count <= (record.sealed?.count ?? 0)) return;
	record.sealed = opened;
	await save(a);
}

async function listHas(answer: api.Answer, sealed: Sealed): Promise<boolean> {
	const given = answer.versions.find((v) => v.version === sealed.list);
	const bytes = given && unb64u(given.bytes);
	return bytes ? b64u(await sha256(bytes)) === sealed.list_hash : false;
}

async function place(a: Asking, sealed: Sealed, device: Made): Promise<void> {
	const { c, record } = a;
	// The answer has the version of the sealed message, and each version that
	// this device hasn't verified.
	const verified = c.newest?.version.version ?? sealed.list;
	const answer = await api.readState(Math.min(verified, sealed.list - 1), c.records.length);
	c.take(answer);
	if (!(await listHas(answer, sealed))) return;
	const { fresh } = record.was;
	const which = await takeList(c, answer, sealed, fresh);
	if (which === null || which === 'refuse') {
		if (fresh) await c.dropList();
		return fail(a, 'noKey');
	}
	c.root = which === 'root' ? { key: sealed.key_id, list: sealed.list } : null;
	if (c.root) await c.db.put('root', c.root);
	else await c.db.drop('root');
	if (fresh) await c.saveList();
	// The device is stored last, so a page that closes before then places it again.
	c.device = deviceRecord(c, device);
	await c.saveDevice();
	await placed(a, sealed);
}

async function placed(a: Asking, sealed: Sealed): Promise<void> {
	a.record.stage = { is: 'placed', at: Date.now() };
	await save(a);
	await readKey(a, sealed, false);
}

/** `late` is true `AGAIN_MS` after the device was placed. Another device has had time
    to add a wrap for it by then. */
async function readKey(a: Asking, sealed: Sealed, late: boolean): Promise<void> {
	const { c, record } = a;
	const has = () => isSetUp(c) && rules.keys(rules, c.deviceFacts()).has(sealed.key_id);
	await c.read();
	// The first read can be one that started before the device was placed.
	if (!a.opened && !has()) await c.read();
	a.opened = true;
	if (has()) return anchor(a, sealed);
	if (!late) return;
	await c.undoSetup(record.was, undefined, record.device?.id ?? null);
	c.publish(null, null);
	await fail(a, 'noKey');
}

async function makeAnchor(kept: KeptRecipient, sealed: Sealed): Promise<string | null> {
	const stored = unb64u(kept.pkcs8);
	if (!stored) return null;
	const params = { name: 'AES-GCM', iv: stored.subarray(0, 12) };
	const opened = await crypto.subtle.decrypt(params, kept.key, stored.subarray(12));
	const both = JSON.parse(decoder.decode(opened)) as { x25519: string; ecdsa: string };
	const { list, list_hash, key_id, check } = sealed;
	const plain = { ...both, list, list_hash, key_id, check };
	return b64u(await sealAnchor(kept.key, plain, crypto.getRandomValues(new Uint8Array(12))));
}

/** A passkey is supported when its recipient has an anchor, and only this device
    has the recipient's private keys. */
async function anchor(a: Asking, sealed: Sealed): Promise<void> {
	const { c, record } = a;
	const kept = record.recipient;
	const pubs = record.sent.passkey?.recipient;
	const listed = c.newest?.version.recipients.some((r) => r.id === kept?.id) ?? false;
	if (!kept || !pubs || !listed) return finish(a);
	record.stage = { is: 'anchors' };
	kept.anchor ??= await makeAnchor(kept, sealed).catch(() => null);
	await save(a);
	const bytes = kept.anchor === null ? null : unb64u(kept.anchor);
	if (kept.anchor === null || !bytes) return finish(a);
	try {
		const nonce = await c.nonce();
		const signed = parts(text(nonce), text(kept.output), await sha256(bytes));
		await api.putAnchor(kept.id, {
			bytes: kept.anchor,
			x25519: pubs.x25519,
			ecdsa: pubs.ecdsa,
			output: kept.output,
			nonce,
			sig: b64u(await sign(kept.signs, LABEL.anchor, signed))
		});
	} catch (err) {
		if (!(err instanceof KeysError)) throw err;
		// The next tick tries again. The device is set up either way, so its ask ends
		// here; the other devices show an ask until it ends.
		if (unreached(err)) {
			if (record.id !== null) await api.endAsk(record.id).catch(endsInTime);
			return show({ is: 'done' });
		}
	}
	// The ask ends after the request that stores the anchor, because the other
	// devices read the list again when it ends.
	await finish(a);
	// The list of the settings page says which passkeys are supported.
	await c.read();
}

async function heard(a: Asking, id: string, mine: Ask): Promise<void> {
	const { record } = a;
	// A count that isn't a number would make `used` NaN, so the ask would never take a try or end.
	const theirs = Number.isFinite(mine.failed) ? mine.failed : 0;
	const over = !record.confirmed && used(record) >= TRIES;
	if (over || theirs > used(record)) await refused(a, theirs);
	else if (!record.confirmed && mine.answer !== undefined) await answered(a, id, mine.answer);
	else if (record.confirmed && mine.answer !== undefined && mine.confirm === undefined) {
		await api.putAskStep(id, 'confirm', record.confirmed.confirm);
	}
	if (asking === a && mine.sealed !== undefined) await unseal(a, mine.sealed);
}

/** `read` is null when this step didn't read any asks. */
async function advance(read: Read): Promise<void> {
	const a = asking;
	if (!a) return;
	const { c, record } = a;
	const { stage } = record;
	if (stage.is === 'over') {
		if (isSetUp(c)) await forget(a, { is: 'idle' });
		return;
	}
	if (stage.is === 'anchors') return record.sealed ? anchor(a, record.sealed) : finish(a);
	if (stage.is === 'placed') {
		const late = Date.now() - stage.at >= AGAIN_MS;
		if (record.sealed && (!a.opened || late)) await readKey(a, record.sealed, late);
		return;
	}
	if (isSetUp(c)) {
		// A setup from a passkey can finish after the ask started. A page can also
		// close after the device was placed and before its record said so.
		const took = c.device?.id === record.device?.id ? record.sealed : null;
		return took ? placed(a, took) : finish(a);
	}
	const expired = Date.now() - record.made >= LASTS_MS;
	const { id } = record;
	if (id === null) return expired ? fail(a, 'ended') : post(a);
	let gone = false;
	if (read && 'asks' in read && read.seq > a.since) {
		const mine = read.asks.find((x) => x.id === id);
		gone = mine === undefined;
		if (mine) await heard(a, id, mine);
	}
	if (asking !== a) return;
	// The list can have the version of a sealed message after the ask has ended.
	const { sealed, device } = record;
	if (sealed && device) await place(a, sealed, device);
	if (asking === a && record.stage.is === 'asks' && (gone || expired)) await fail(a, 'ended');
}

let timer: ReturnType<typeof setInterval> | undefined;

function pulse(): void {
	const asks = asking !== null && asking.record.stage.is !== 'over';
	const waits = asks || answering !== null || keys.asks.length > 0;
	if (waits && timer === undefined) timer = setInterval(() => void tick(), TICK_MS);
	if (!waits && timer !== undefined) {
		clearInterval(timer);
		timer = undefined;
	}
}

/** With no feed, or with one that opened after the last read, a frame may not
    have reached this page. */
async function tick(): Promise<void> {
	if (feedOpen() && feedOpens() === readWith) await step(null);
	else await readAsks();
}

/** Never rejects. */
async function step(read: Read): Promise<void> {
	// After a request that failed, the next frame or tick runs the step again.
	const failed = (err: unknown) => {
		if (!(err instanceof KeysError)) recordError('a step of an ask failed', err);
	};
	await serial(() => advance(read)).catch(failed);
	await answerChanged(read).catch(failed);
	pulse();
}

/** Never rejects. */
export async function readAsks(from = chain()): Promise<void> {
	let read: Read;
	try {
		read = await fetchAsks(await from);
	} catch (err) {
		recordError('reading the asks failed', err);
		return;
	}
	if (read && 'status' in read && read.status === 401) await serial(() => signedOut());
	await step(read);
}

async function signedOut(): Promise<void> {
	const a = asking;
	if (!a || a.record.stage.is === 'placed' || a.record.stage.is === 'anchors') return;
	await forget(a, { is: 'idle' });
}

/** What the device that answers shows. In `verified`, "Share key" can be pressed. */
export type AnswerShown =
	| { is: 'typing'; line: string | null }
	| { is: 'waits' }
	| { is: 'verified'; line: string | null }
	| { is: 'sharing' }
	| { is: 'sent' };

interface Try {
	c: Keychain;
	id: string;
	/** The ask as the digits confirm it. A later read can give other keys under
	    the same id, and the key doesn't go to any of those. */
	sent: AskSent;
	/** The count of refused tries that the ask had when this one was sent. */
	failed: number;
	answer: string;
	agreed: Agreed;
	/** The newest read that started before the server took the answer. */
	since: number;
	verified: boolean;
	/** The count of the last sealed message that this device sent for the ask. */
	count: number;
}

let answering: Try | null = null;
let answer: AnswerShown = { is: 'typing', line: null };
let busy = false;
/** Counts the closes, so an answer that the server takes after one is ended. */
let closes = 0;
const watchingAnswer = new Set<(shown: AnswerShown) => void>();

function say(next: AnswerShown): void {
	answer = next;
	for (const watch of watchingAnswer) watch(next);
}

export function watchAnswer(watch: (shown: AnswerShown) => void): () => void {
	watchingAnswer.add(watch);
	watch(answer);
	return () => watchingAnswer.delete(watch);
}

function typing(line: string | null): void {
	answering = null;
	say({ is: 'typing', line });
}

interface Adds {
	device: Recipient;
	passkey: Passkey | null;
	opener: Recipient | null;
}

/** A passkey or its recipient that the list has isn't added again; an ask after
    one whose version the list took has them both. */
function added(base: Version, adds: Adds): Pick<Version, 'passkeys' | 'recipients'> {
	const { device, passkey, opener } = adds;
	const listed = passkey !== null && base.passkeys.some((p) => p.id === passkey.id);
	const has = opener !== null && base.recipients.some((r) => r.id === opener.id);
	return {
		passkeys: passkey && !listed ? [...base.passkeys, passkey] : base.passkeys,
		recipients: [...base.recipients, device, ...(opener && !has ? [opener] : [])]
	};
}

async function draft(c: Keychain, adds: Adds): Promise<Listed | null> {
	const { newest, device } = c;
	if (!newest || !device) return null;
	const version: Version = {
		...newest.version,
		...added(newest.version, adds),
		version: newest.version.version + 1,
		prev: newest.hash,
		by: device.id
	};
	try {
		return await listedOf(encodeVersion(version));
	} catch {
		return null;
	}
}

/** What the version of an ask adds, or null for an ask that this device doesn't
    answer: a malformed one, one whose passkey the account doesn't have, or one
    whose version would break a rule other than `unapproved`. */
async function checked(
	c: Keychain,
	ask: AskSent,
	account: readonly Passkey[]
): Promise<Adds | null> {
	const [x, e] = [unb64u(ask.x25519), unb64u(ask.ecdsa)];
	if (!c.newest || !x || !e || cleanLabel(ask.label) !== ask.label) return null;
	const device: Recipient = {
		id: await recipientId(x, e),
		kind: 'device',
		x25519: ask.x25519,
		ecdsa: ask.ecdsa,
		label: ask.label,
		passkey: null
	};
	const p = ask.passkey;
	if (p && !account.some((q) => q.id === p.id && q.alg === p.alg && q.key === p.key)) return null;
	const [rx, re] = [unb64u(p?.recipient?.x25519 ?? ''), unb64u(p?.recipient?.ecdsa ?? '')];
	if (p?.recipient && (!rx || !re)) return null;
	const opener: Recipient | null =
		p?.recipient && rx && re
			? {
					id: await recipientId(rx, re),
					kind: 'passkey',
					x25519: p.recipient.x25519,
					ecdsa: p.recipient.ecdsa,
					label: null,
					passkey: p.id
				}
			: null;
	const adds = { device, passkey: p && { id: p.id, alg: p.alg, key: p.key }, opener };
	const next = await draft(c, adds);
	if (!next) return null;
	const gone = rules.gone(rules, c.versions);
	const candidate = { user: c.user, before: c.newest, gone, next, signed: true, approval: null };
	return rules.broken(rules, candidate).every((rule) => rule === 'unapproved') ? adds : null;
}

/** The line for a device that can't answer now, or null. The read makes the next
    key when the rules say so, and sends each link that the newest key lacks. */
async function cannotShare(c: Keychain): Promise<string | null> {
	await c.read();
	if (!c.reached) return LINES.reach;
	return c.less || rules.answer(rules, c.deviceFacts(), []) === null ? ASK_LINES.cannot : null;
}

function sentOf(ask: AskSent): AskSent {
	const p = ask.passkey;
	const recipient = p?.recipient ? { x25519: p.recipient.x25519, ecdsa: p.recipient.ecdsa } : null;
	const { x25519, ecdsa, label, sid, message } = ask;
	const passkey = p ? { id: p.id, alg: p.alg, key: p.key, recipient } : null;
	return { x25519, ecdsa, label, sid, message, passkey };
}

async function tryAnswer(c: Keychain, ask: Ask, digits: string): Promise<void> {
	const cannot = await cannotShare(c);
	if (cannot !== null) return typing(cannot);
	const state = await c.state();
	c.take(state);
	const sent = sentOf(ask);
	const shared = sharedOf(c.user, sent, digits);
	const n = unb64u(sent.message);
	const adds = await checked(c, sent, state.passkeys);
	if (!shared || !n || !adds) return typing(ASK_LINES.gone);
	const scalar = newScalar();
	const o = await message(shared, scalar);
	const agreed = await agree(shared, scalar, 'responder', n, o);
	if (!agreed) return typing(ASK_LINES.gone);
	const reply = b64u(concat(o, await confirmation(agreed.keys.confirmO, agreed.over)));
	try {
		await api.putAskStep(ask.id, 'answer', reply);
	} catch (err) {
		if (!(err instanceof KeysError)) throw err;
		// The answer that the ask has can be from a page of this session that closed.
		// Nobody shares from it, and the server only lets its session end the ask.
		if (err.status === 409) void api.endAsk(ask.id).catch(endsInTime);
		// A 403 is for a session that isn't bound to this device, and the ask is still there.
		const refused = err.status === 403 ? LINES.failed : ASK_LINES.gone;
		return typing(unreached(err) ? LINES.reach : refused);
	}
	const { id, failed } = ask;
	const since = fetches;
	answering = { c, id, sent, failed, answer: reply, agreed, since, verified: false, count: 0 };
	say({ is: 'waits' });
}

/** Call when the field has six digits, and again when they change. `ask` is null
    when the device that should ask has no ask. A change of the digits sends
    nothing until the other device refuses the answer, the ask ends or the key is
    sent. */
export async function answerAsk(ask: Ask | null, digits: string, from = chain()): Promise<void> {
	if (busy || answering !== null || !/^\d{6}$/.test(digits)) return;
	busy = true;
	const opened = closes;
	try {
		const c = await from;
		if (!c || !ask) typing(ASK_LINES.gone);
		else await tryAnswer(c, ask, digits);
	} catch (err) {
		if (!(err instanceof KeysError)) recordError('answering an ask failed', err);
		typing(LINES.reach);
	} finally {
		settle(opened);
	}
}

/** The end of a step that a press started. `opened` is the count of closes at its start. */
function settle(opened: number): void {
	busy = false;
	if (answer.is === 'sent') answering = null;
	if (opened !== closes) leave();
	pulse();
}

/** For when no popup or frame shows the answer. After this device sent an answer
    and before the list has its version, this ends the ask, so that the ask
    doesn't wait for a device that went away. */
function leave(): void {
	const t = answering;
	if (t) void api.endAsk(t.id).catch(endsInTime);
	answering = null;
	say({ is: 'typing', line: null });
	pulse();
}

async function answerChanged(read: Read): Promise<void> {
	const t = answering;
	if (!t || busy || !read || !('asks' in read) || read.seq <= t.since) return;
	const now = read.asks.find((a) => a.id === t.id);
	if (!now) {
		// The other device ends its ask when it's set up, also from a version whose
		// answer this device didn't get.
		if (t.verified) await t.c.read();
		if (answering !== t) return;
		if (t.verified && listed(t)) {
			answering = null;
			return say({ is: 'sent' });
		}
		// The refusal of the last of `TRIES` ends the ask.
		return typing(t.failed + 1 >= TRIES ? ASK_LINES.mismatch : ASK_LINES.gone);
	}
	if (now.answer !== t.answer) return typing(ASK_LINES.mismatch);
	if (t.verified || now.confirm === undefined) return;
	const tag = unb64u(now.confirm);
	const confirmed = tag !== null && (await confirms(t.agreed.keys.confirmN, tag, t.agreed.over));
	// A popup that closed in the meantime shows nothing of this answer.
	if (answering !== t) return;
	if (confirmed) {
		t.verified = true;
		return say({ is: 'verified', line: null });
	}
	// The other device took the answer, and this confirmation isn't its own.
	void api.endAsk(t.id).catch(endsInTime);
	typing(ASK_LINES.mismatch);
}

/** The ask ended, or another device answers it. */
class Gone extends Error {}
/** A link from the newest key isn't stored. */
class Unlinked extends Error {}

async function seal(
	t: Try,
	version: Bytes,
	key: string,
	check: string,
	still = () => true
): Promise<boolean> {
	const list = parseVersion(version)?.version;
	if (list === undefined) throw new Error('the version does not parse');
	const list_hash = b64u(await sha256(version));
	const sealed = { count: t.count + 1, list, list_hash, key_id: key, check };
	const bytes = b64u(await sealMessage(t.agreed.keys.seal, sealed));
	if (!still()) return false;
	t.count = sealed.count;
	try {
		await api.putAskStep(t.id, 'sealed', bytes);
	} catch (err) {
		throw err instanceof KeysError && [403, 404].includes(err.status) ? new Gone() : err;
	}
	return true;
}

function listed(t: Try): boolean {
	const has = (r: Recipient) => r.x25519 === t.sent.x25519 && r.ecdsa === t.sent.ecdsa;
	return t.c.newest?.version.recipients.some(has) ?? false;
}

async function share(t: Try): Promise<AnswerShown> {
	const { c } = t;
	const cannot = await cannotShare(c);
	if (cannot !== null) return { is: 'verified', line: cannot };
	const plan = rules.answer(rules, c.deviceFacts(), []);
	if (!plan || plan.links.length > 0) throw new Unlinked();
	// A press after an answer that was lost finds the version in the list.
	if (listed(t)) return { is: 'sent' };
	const state = await c.state();
	c.take(state);
	const adds = await checked(c, t.sent, state.passkeys);
	if (!adds) throw new Gone();
	const approve = byPasskey(c, approvers(c, state));
	let named = null as { version: Bytes; key: string; check: string } | null;
	const out = await c.change((base) => added(base, adds), {
		// The sealed message goes after the approval and before the version; the asking
		// device only takes a version that a sealed message gives, with the key whose
		// wraps go with it. This device can take a newer list or key during the prompt.
		approval: async (version, key) => {
			const record = key === null ? undefined : c.recordOf(key);
			if (!record) return null;
			const approved = await approve(version);
			const on = parseVersion(version)?.prev;
			const still = () => c.newest?.hash === on && rules.encrypts(rules, c.deviceFacts()) === key;
			if (!approved || !(await seal(t, version, record.key_id, record.check, still))) return null;
			named = { version, key: record.key_id, check: record.check };
			return approved;
		}
	});
	if (out === 'cancelled') return { is: 'verified', line: null };
	// The other device looks for the version at a frame of its ask, and no frame
	// says that the list took one. A second sealed message is that frame.
	if (out === 'taken' && named) {
		await seal(t, named.version, named.key, named.check).catch(atNextTick);
	}
	await c.read();
	// A conflict is a version that the list doesn't have, so "Share key" shows again.
	return out === 'taken' ? { is: 'sent' } : { is: 'verified', line: null };
}

/** For "Share key". A passkey of the list approves the version that adds the
    device that asks. A closed prompt leaves "Share key" as it was. */
export async function shareKey(): Promise<void> {
	const t = answering;
	if (!t?.verified || busy) return;
	busy = true;
	const opened = closes;
	say({ is: 'sharing' });
	try {
		say(await share(t));
	} catch (err) {
		if (err instanceof Gone) typing(ASK_LINES.gone);
		else if (err instanceof Rejected) say({ is: 'verified', line: LINES.rejected });
		else {
			const known = err instanceof KeysError || err instanceof Unlinked;
			if (!known) recordError('sharing the key failed', err);
			const reach = err instanceof Unlinked || (err instanceof KeysError && unreached(err));
			say({ is: 'verified', line: reach ? LINES.reach : LINES.failed });
		}
	} finally {
		settle(opened);
	}
}

/** For "Cancel", and for a popup or a frame that closes. A step that a press
    started runs to its end first. */
export function closeAnswer(): void {
	closes++;
	if (!busy) leave();
}
