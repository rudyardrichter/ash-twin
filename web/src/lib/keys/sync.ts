/**
 * Rules that don't require network, storage or crypto are in `rules.ts`.
 */

import { recordError } from '$lib/report/errors';
import { dropRejection, surfaceError } from '$lib/app/errors';
import { account } from '$lib/auth/account.svelte';
import { auth } from '$lib/auth/auth';
import { remembered } from '$lib/auth/remembered';

import {
	hasCheck,
	hkdfKey,
	keyCheck,
	keyId,
	link as makeLink,
	openLink,
	openWrap,
	wrap as makeWrap,
	wrapChecks
} from './aead';
import * as api from './api';
import {
	KeysError,
	noAnswer,
	NotOffered,
	type Answer,
	type ApprovalJson,
	type VersionOut
} from './api';
import { verifyAssertion } from './assertion';
import {
	clearKeys,
	KeyDb,
	KEYS_DB,
	type DeviceRecord,
	type FactsRecord,
	type Heard,
	type KeyRecordStored,
	type RootRecord,
	type SentRecord,
	type Snapshot,
	type StoredSeriesRecord,
	type StoredVersion
} from './device';
import {
	b64u,
	ecdsaKey,
	encodeAdd,
	encodeRecord,
	encodeVersion,
	LABEL,
	parseRecord,
	parseVersion,
	parts,
	recipientId,
	same,
	sha256,
	sign,
	signedBytes,
	text,
	unb64u,
	verify,
	type AddKind,
	type Bytes,
	type KeyRecord,
	type Recipient,
	type Version,
	type Why
} from './encode';
import { rules, NONCE_SECONDS, type Approval, type Device, type Listed } from './rules';
import { selftest } from './selftest';
import { keys, NO_LIST, tellKeys, type KeyList, type Problem } from './state.svelte';
import { isLowOrder } from './x25519';

const decoder = new TextDecoder();
const AGAIN_MS = 60 * 1000;
const STALE_MS = 10 * 60 * 1000;
const NONCE_OLD_MS = 4 * 60 * 1000;

function need(value: string): Bytes {
	const bytes = unb64u(value);
	if (!bytes) throw new Error('not base64url');
	return bytes;
}

export interface Verified extends Listed {
	bytes: string;
}

export interface SeriesEntry {
	record: KeyRecord;
	signed: boolean;
	hash: string;
	bytes: string;
	sig: string;
}

export interface Opener {
	id: string;
	x25519: CryptoKey;
}

export interface Pool {
	nonces: string[];
	/** The server's time of the read that gave them, in seconds. */
	time: number;
	at: number;
}

function shared(a: readonly { hash: string }[], b: readonly { hash: string }[]): number {
	let n = 0;
	while (n < a.length && n < b.length && a[n]!.hash === b[n]!.hash) n++;
	return n;
}

const extendsStored = (mine: readonly { hash: string }[], stored: readonly { hash: string }[]) =>
	shared(mine, stored) === stored.length;

const hashes = (chain: readonly { hash: string }[]): string => chain.map((e) => e.hash).join();

/** With `kept`, versions in memory that extend the stored list stay, for their page to
    store or drop. */
function versionsFrom(
	mine: Verified[],
	stored: readonly StoredVersion[],
	kept: boolean
): Verified[] {
	const n = shared(mine, stored);
	if (n === stored.length) return kept || n === mine.length ? mine : mine.slice(0, n);
	const out = mine.slice(0, n);
	for (const { bytes, hash } of stored.slice(n)) {
		const version = parseVersion(text(bytes));
		if (!version) continue;
		const ids = version.recipients.map((r) => r.id);
		out.push({ version, hash, bytes, ids, lowOrder: ids.map(() => false) });
	}
	return out;
}

function placed(chain: readonly { hash: string }[], at: number, hash: string, prev: string | null) {
	const there = chain[at];
	if (there) return there.hash === hash ? 'there' : 'fork';
	return at === chain.length && (chain.at(-1)?.hash ?? null) === prev ? 'next' : 'apart';
}

interface Wrote {
	version: Verified | null;
	record: SeriesEntry | null;
}

function madeIn(sent: SentRecord): { version: string | null; record: api.Signed | null } {
	if (sent.route === 'user') return { version: null, record: sent.body as api.Signed };
	const { version, record } = sent.body as api.ListBody | api.FirstBody;
	return { version, record };
}

function partedVersions(mine: readonly Verified[], stored: readonly StoredVersion[]): boolean {
	const hashOf = new Map(mine.map((v) => [v.version.version, v.hash]));
	return stored.some(({ bytes, hash }) => {
		const n = parseVersion(text(bytes))?.version;
		const had = n === undefined ? undefined : hashOf.get(n);
		return had !== undefined && had !== hash;
	});
}

/** The `stored` of the newest read wins. The server can have lost a wrap since an earlier
    read, and the `to` of an earlier read can list a recipient that can't open the key. */
function storedOf(
	mine: FactsRecord['stored'],
	theirs: FactsRecord['stored'],
	newest: string | undefined
): FactsRecord['stored'] {
	type Stored = NonNullable<FactsRecord['stored']>;
	const fits = (s: Stored | null): s is Stored => newest !== undefined && s?.key === newest;
	if (!fits(theirs)) return mine;
	if (!fits(mine)) return theirs;
	return (theirs.at ?? 0) > (mine.at ?? 0) ? theirs : mine;
}

function sameStored(a: FactsRecord['stored'], b: FactsRecord['stored']): boolean {
	if (a === null || b === null) return a === b;
	const to = a.to.length === b.to.length && a.to.every((id) => b.to.includes(id));
	return a.key === b.key && a.at === b.at && to;
}

export async function listedOf(bytes: Bytes): Promise<Listed | null> {
	const version = parseVersion(bytes);
	if (!version) return null;
	const raw = version.recipients.map((r) => [need(r.x25519), need(r.ecdsa)] as const);
	return {
		version,
		hash: b64u(await sha256(bytes)),
		ids: await Promise.all(raw.map(([x, e]) => recipientId(x, e))),
		lowOrder: raw.map(([x]) => isLowOrder(x))
	};
}

function ecdsaOf(recipient: Recipient): Promise<CryptoKey> {
	return ecdsaKey(need(recipient.ecdsa));
}

function approvalFits(challenge: Bytes, hash: Bytes): boolean {
	const label = signedBytes(LABEL.approve, new Uint8Array(0));
	const rest = challenge.subarray(label.length);
	if (!same(challenge.subarray(0, label.length), label)) return false;
	if (rest.length === 32) return same(rest, hash);
	return rest.length === 64 && (same(rest.subarray(0, 32), hash) || same(rest.subarray(32), hash));
}

async function assertionVerifies(
	json: api.AssertionJson,
	passkeys: Version['passkeys'],
	hash: Bytes
): Promise<boolean> {
	const passkey = passkeys.find((p) => p.id === json.id);
	const clientData = unb64u(json.client_data);
	const authenticatorData = unb64u(json.authenticator_data);
	const signature = unb64u(json.signature);
	const key = passkey && unb64u(passkey.key);
	if (!passkey || !key || !clientData || !authenticatorData || !signature) return false;
	let challenge: Bytes | null;
	try {
		const data = JSON.parse(decoder.decode(clientData)) as { challenge?: unknown };
		challenge = typeof data.challenge === 'string' ? unb64u(data.challenge) : null;
	} catch {
		return false;
	}
	if (!challenge || !approvalFits(challenge, hash)) return false;
	const verdict = await verifyAssertion(
		{ authenticatorData, clientData, signature },
		{ origin: location.origin, rpId: location.hostname, challenge, key, alg: passkey.alg }
	);
	return verdict === 'verified';
}

/** The key of a passkey that approves is the one in `passkeys` of the version
    before; the account can have deleted that passkey since. */
async function approvalOf(
	given: ApprovalJson | null,
	before: Version | null,
	next: Listed
): Promise<Approval | null> {
	if (!given) return null;
	const hash = need(next.hash);
	if ('assertion' in given) {
		const passkeys = (before ?? next.version).passkeys;
		return {
			by: given.assertion.id,
			verified: await assertionVerifies(given.assertion, passkeys, hash)
		};
	}
	const recipient = before?.recipients.find((r) => r.id === given.by);
	const sig = unb64u(given.sig);
	const verified =
		recipient !== undefined &&
		sig !== null &&
		(await verify(await ecdsaOf(recipient), LABEL.approve, hash, sig));
	return { by: given.by, verified };
}

let tested: Promise<boolean> | null = null;

export function passes(): Promise<boolean> {
	tested ??= selftest().catch(() => false);
	return tested;
}

/** Thrown by an action that the device refuses while `Keychain.less` is true. */
export class ShowsLess extends Error {}

export class Keychain {
	device: DeviceRecord | null = null;
	formerIds: string[] = [];
	versions: Verified[] = [];
	records: SeriesEntry[] = [];
	userKeys = new Map<string, KeyRecordStored>();
	root: RootRecord | null = null;
	links: [string, string][] = [];
	stored: FactsRecord['stored'] = null;
	on = false;
	pool: Pool = { nonces: [], time: 0, at: 0 };
	/** When true, this device doesn't make a key or sign a record. */
	broken = false;
	/** True when the last read that the server answered showed less than this device
	    verified, or when the list is parted. While true, this device doesn't encrypt,
	    make a key or sign a version. */
	less = false;
	#cannotSince: number | null = null;
	#sending = 0;
	#reading: Promise<void> | null = null;
	#extra: readonly Opener[] = [];
	reached = false;
	#lastRead = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#wraps = new Map<string, { bytes: Bytes; hash: string }>();
	/** What the last `publish` told, so that the next one only tells a change. */
	#knew = new Set<string>();
	#sent = false;
	/** Another page of the device stored what this page hasn't loaded yet. While
	    true, this page doesn't give a key to a sender. */
	#behind = false;
	#owed = false;
	#refreshing: Promise<void> | null = null;
	/** Counts each time the list or the series in memory took what another page
	    stored, or what the server took from this page. */
	#loads = 0;
	/** The hashes of the stored list when this page last loaded or stored it. */
	#listSeen = '';
	/** The id of the stored device record when this page last loaded or stored it. */
	#deviceSeen: string | null = null;
	/** As `ListRecord.parted`. */
	#parted = false;
	#stopped = false;

	private constructor(
		readonly db: KeyDb,
		readonly user: string
	) {}

	/** `user` is the person for a device that has no record. Records that the device has
	    stay their owner's, whatever user the server returns; only a sign-in deletes them. */
	static async open(user: string, name = KEYS_DB, test = passes): Promise<Keychain> {
		const db = await KeyDb.open(name);
		const chain = new Keychain(db, (await db.owner()) ?? user);
		// Before the load, so that no write of another page falls between the two.
		db.onOther((heard) => chain.#heard(heard));
		// Every action of a chain comes after `open`, so the test finishes before any key is made.
		chain.broken = !(await test());
		await chain.#load();
		return chain;
	}

	async #load(): Promise<void> {
		while (!(await this.#takeStored()));
		for (const key of [...this.userKeys.values()]) {
			const kept = await this.#recheck(key);
			if (kept) this.userKeys.set(kept.id, kept);
			else this.userKeys.delete(key.id);
		}
		if (!(await this.db.get('sent'))) await this.dropOrphans();
		this.#knew = new Set(this.#have());
		this.#sent = this.#keyNow() !== null;
	}

	#heard(heard: Heard): void {
		if (heard === 'cleared') return this.stop();
		void this.refresh().catch((err: unknown) => {
			if (this.db.closed) return;
			readFailed(err);
			// Until a load ends, this page doesn't give a key.
			setTimeout(() => this.#heard('stored'), AGAIN_MS);
		});
	}

	#takeStored(): Promise<boolean> {
		const writes = this.db.writes;
		return this.db.snapshot().then((s) => this.#take(s, writes));
	}

	/** Takes what another page of the device stored, and nothing older than what this
	    page has. */
	async #take(s: Snapshot, writes: number): Promise<boolean> {
		const { versions, records } = this;
		const storedList = s.list?.versions ?? [];
		const storedSeries = s.series?.records ?? [];
		// A list that this page changed since it last saw the stored one isn't dropped
		// with it; a setup that failed only drops the list of its own page.
		const changed = hashes(versions) !== this.#listSeen;
		const listed = versionsFrom(versions, storedList, changed);
		const series = await this.#recordsFrom(records, storedSeries, listed);
		const moved = this.versions !== versions || this.records !== records;
		if (moved || this.db.writes !== writes) return false;
		const n = shared(records, storedSeries);
		const parted =
			s.list?.parted === true ||
			partedVersions(versions, storedList) ||
			(n < records.length && n < storedSeries.length);
		if (parted && !this.#parted) {
			this.#parted = this.less = true;
			if (!s.list?.parted) void this.#markParted();
		}
		if (listed !== versions || series !== records) this.#loads++;
		this.versions = listed;
		this.records = series;
		this.#listSeen = hashes(storedList);
		const mine = (r: { user: string } | null) => r !== null && r.user === this.user;
		// This page shouldn't act on a device record that another page removed or
		// replaced; a read would find it removed and delete the stored one.
		if ((this.device?.id ?? null) === this.#deviceSeen) {
			this.device = mine(s.device) ? s.device : null;
		}
		this.#deviceSeen = s.device?.id ?? null;
		if (s.former && mine(s.former)) {
			this.formerIds = [...new Set([...this.formerIds, ...s.former.ids])];
		}
		this.on ||= s.on === this.user;
		this.root ??= s.root;
		for (const key of s.keys) if (!this.userKeys.has(key.id)) this.userKeys.set(key.id, key);
		this.#takeFacts(s.facts);
		return true;
	}

	#takeFacts(facts: FactsRecord | null): void {
		for (const [newer, older] of facts?.links ?? []) {
			if (!this.links.some(([n, o]) => n === newer && o === older)) this.links.push([newer, older]);
		}
		const newest = this.records.at(-1)?.record.key_id;
		this.stored = storedOf(this.stored, facts?.stored ?? null, newest);
	}

	async #recordsFrom(
		mine: SeriesEntry[],
		stored: readonly StoredSeriesRecord[],
		versions: readonly Verified[]
	): Promise<SeriesEntry[]> {
		const n = shared(mine, stored);
		if (n === stored.length) return mine;
		const out = mine.slice(0, n);
		for (const entry of stored.slice(n)) {
			const record = parseRecord(text(entry.bytes));
			if (!record) break;
			const signed = await this.#recordSigned(record, text(entry.bytes), entry.sig, versions);
			out.push({ record, signed, ...entry });
		}
		return out;
	}

	async #markParted(): Promise<void> {
		await this.db.change('list', (was) =>
			was && !was.parted ? { ...was, parted: true as const } : null
		);
	}

	/** Loads what another page of the device stored. Until the load ends, `currentKey`
	    returns null rather than waiting. */
	refresh(): Promise<void> {
		this.#behind = true;
		this.#owed = true;
		this.#refreshing ??= (async () => {
			while (this.#owed) {
				this.#owed = false;
				if (await this.#takeStored()) await this.resign();
				else this.#owed = true;
			}
			this.#behind = false;
			this.publish(null, this.less ? { kind: 'less' } : keys.problem);
		})().finally(() => (this.#refreshing = null));
		return this.#refreshing;
	}

	#have(): string[] {
		return [...this.userKeys.keys()].filter((id) => this.recordOf(id));
	}

	get setUp(): boolean {
		return this.device !== null && rules.setUp(rules, this.deviceFacts());
	}

	/** A made key whose record the server never took opens nothing. */
	async dropOrphans(): Promise<void> {
		for (const key of [...this.userKeys.values()]) {
			if (key.made && !this.recordOf(key.id)) await this.forget(key.id);
		}
	}

	async #recheck(stored: KeyRecordStored): Promise<KeyRecordStored | null> {
		const record = this.recordOf(stored.id);
		if (!record) return stored;
		const listHash = need(record.list_hash);
		const fits =
			(await keyId(stored.key)) === stored.id &&
			same(await keyCheck(stored.key, listHash), need(record.check));
		if (fits) return stored;
		const bytes = await this.#unwrap(stored);
		if (bytes && (await hasCheck(bytes, listHash, need(record.check)))) {
			const again = { ...stored, key: await hkdfKey(bytes) };
			await this.db.putKey(again);
			return again;
		}
		surfaceError('A stored encryption key was damaged and could not be read again.')(stored.id);
		await this.db.dropKey(stored.id);
		return null;
	}

	recordOf(key: string): KeyRecord | undefined {
		return this.records.find((r) => r.record.key_id === key)?.record;
	}

	get newest(): Verified | undefined {
		return this.versions[this.versions.length - 1];
	}

	get ids(): string[] {
		return this.device?.ids ?? this.formerIds;
	}

	async #unwrap(stored: KeyRecordStored): Promise<Bytes | null> {
		const { device } = this;
		if (stored.to !== device?.id) return null;
		return openWrap(need(stored.wrap), device.x25519, this.user, device.id, stored.id);
	}

	/** The caller drops the bytes after use. */
	async bytesOf(key: string): Promise<Bytes | null> {
		const stored = this.userKeys.get(key);
		return stored ? this.#unwrap(stored) : null;
	}

	deviceFacts(anchors: readonly string[] = [], opened: readonly string[] = []): Device {
		const mine = [...this.userKeys.values()];
		return {
			id: this.device?.id ?? '',
			ids: this.ids,
			first: this.versions[0]?.version.version ?? 0,
			versions: this.versions,
			root: this.root,
			records: this.records,
			made: mine.filter((k) => k.made).map((k) => k.id),
			wraps: [
				...mine.filter((k) => k.opened).map((k) => ({ key: k.id, to: k.to })),
				...opened.flatMap((key) => anchors.map((to) => ({ key, to })))
			],
			anchors,
			links: this.links,
			stored:
				this.stored && this.stored.key === this.records.at(-1)?.record.key_id ? this.stored.to : [],
			now: this.pool.time
		};
	}

	async #recordSigned(
		record: KeyRecord,
		bytes: Bytes,
		sig: string,
		versions: readonly Verified[] = this.versions
	): Promise<boolean> {
		const version = versions.find((v) => v.version.version === record.list);
		const signer = version?.version.recipients.find((r) => r.id === record.by);
		const signature = unb64u(sig);
		if (!signer || !signature) return false;
		return verify(await ecdsaOf(signer), LABEL.record, bytes, signature);
	}

	take(answer: Answer): void {
		this.pool = { nonces: [...answer.nonces], time: answer.time, at: Date.now() };
	}

	state(): Promise<Answer> {
		return api.readState(this.newest?.version.version ?? 0, this.records.length);
	}

	async nonce(): Promise<string> {
		if (this.pool.nonces.length === 0 || Date.now() - this.pool.at > NONCE_OLD_MS) {
			this.take(await this.state());
		}
		const nonce = this.pool.nonces.shift();
		if (nonce === undefined) throw new KeysError(0);
		return nonce;
	}

	#showsLess(answer: Answer): boolean {
		const { newest } = this;
		const last = this.records.at(-1);
		if (!newest && !last) return this.on && answer.head === null;
		const head = answer.head;
		if (!head) return true;
		const versionBehind =
			newest !== undefined &&
			(head.version < newest.version.version ||
				(head.version === newest.version.version && head.version_hash !== newest.hash));
		const recordBehind =
			last !== undefined &&
			(head.n < last.record.n || (head.n === last.record.n && head.record_hash !== last.hash));
		return versionBehind || recordBehind;
	}

	/** `save` is false for a setup that hasn't stored its first version yet. A
	    version that verifies is kept and stored also when a later one doesn't. */
	async verifyVersions(given: readonly VersionOut[], save = true): Promise<boolean> {
		const base = this.versions;
		const taken: Verified[] = [];
		let good = true;
		for (const out of [...given].sort((a, b) => a.version - b.version)) {
			const before = taken.at(-1) ?? base.at(-1);
			if (!before || out.version <= before.version.version) continue;
			const bytes = unb64u(out.bytes);
			const next = bytes && (await listedOf(bytes));
			const sig = unb64u(out.sig);
			if (!bytes || !next || !sig) {
				good = false;
				break;
			}
			const signer = before.version.recipients.find((r) => r.id === next.version.by);
			const signed =
				signer !== undefined && (await verify(await ecdsaOf(signer), LABEL.list, bytes, sig));
			const broken = rules.valid(rules, {
				user: this.user,
				before,
				gone: rules.gone(rules, [...base, ...taken]),
				next,
				signed,
				approval: await approvalOf(out.approval, before.version, next)
			});
			if (broken !== null) {
				good = false;
				break;
			}
			taken.push({ ...next, bytes: decoder.decode(bytes) });
		}
		// Another page's versions came in during the awaits.
		if (this.versions !== base) return this.verifyVersions(given, save);
		if (taken.length > 0) this.versions = [...base, ...taken];
		if (save) await this.saveList();
		return good;
	}

	async saveList(): Promise<void> {
		const mine = this.versions;
		let extended = true;
		await this.db.change('list', (was) => {
			const stored = was?.versions ?? [];
			extended = extendsStored(mine, stored);
			if (!extended || mine.length === stored.length) return null;
			const versions = mine.map(({ bytes, hash }) => ({ bytes, hash }));
			return { versions, ...(was?.parted && { parted: was.parted }) };
		});
		if (!extended) await this.refresh();
		else this.#listSeen = hashes(mine);
	}

	/** Only a setup that failed drops a list, and only one that it adopted itself. */
	async dropList(): Promise<void> {
		const mine = this.versions;
		this.versions = [];
		let theirs = false;
		await this.db.dropIf('list', (was) => {
			theirs = !extendsStored(mine, was?.versions ?? []);
			return was !== null && !theirs;
		});
		if (theirs) await this.refresh();
		else this.#listSeen = '';
	}

	/** The user keys stay; a device that was removed still reads with them. */
	async dropDevice(): Promise<void> {
		this.device = null;
		await this.saveDevice();
	}

	async saveDevice(): Promise<void> {
		const { device } = this;
		if (device) await this.db.put('device', device);
		else await this.db.drop('device');
		this.#deviceSeen = device?.id ?? null;
	}

	/** `had` are the keys from before the setup, and `made` is the setup's device. A page
	    that closed has no `had`; then a device with no list had no key, and one with a list
	    keeps what it has. */
	async undoSetup(
		was: NonNullable<SentRecord['setup']>,
		had?: ReadonlyMap<string, KeyRecordStored>,
		made = this.device?.id ?? null
	): Promise<void> {
		const kept = had ?? (was.fresh ? new Map<string, KeyRecordStored>() : null);
		for (const key of kept ? [...this.userKeys.values()] : []) {
			const before = kept?.get(key.id);
			if (key.to !== made) continue;
			if (!before) await this.forget(key.id);
			else if (before !== key) {
				this.userKeys.set(key.id, before);
				await this.db.putKey(before);
			}
		}
		if (this.device?.id === made) this.device = null;
		const ours = await this.db.dropIf('device', (d) => d === null || d.id === made);
		// This page doesn't keep a device of its own, so the next load takes what storage has.
		this.#deviceSeen = this.device?.id ?? null;
		if (!ours) return this.refresh();
		this.root = was.root;
		if (was.root) await this.db.put('root', was.root);
		else await this.db.drop('root');
		if (was.fresh) await this.dropList();
	}

	/** An action that showed the person its outcome doesn't leave a request for a
	    later read to send again. */
	async abandon(): Promise<void> {
		if (this.#sending > 0 || !(await this.db.get('sent'))) return;
		await this.db.drop('sent');
		await this.dropOrphans();
	}

	/** A record that verifies is kept and stored also when a later one doesn't. */
	async verifyRecords(given: readonly api.RecordOut[]): Promise<boolean> {
		const base = this.records;
		const taken: SeriesEntry[] = [];
		let good = true;
		for (const out of [...given].sort((a, b) => a.n - b.n)) {
			const last = taken.at(-1) ?? base.at(-1);
			if (out.n <= (last?.record.n ?? 0)) continue;
			const bytes = unb64u(out.bytes);
			const record = bytes && parseRecord(bytes);
			const follows =
				record?.n === (last?.record.n ?? 0) + 1 && record.prev === (last?.hash ?? null);
			if (!bytes || !record || !follows) {
				good = false;
				break;
			}
			const signed = await this.#recordSigned(record, bytes, out.sig);
			// An honest server has one record for a key. For a key that this device made, it's
			// the record that this device signed.
			const again = [...base, ...taken].some(
				(r) => r.record.key_id === record.key_id || r.record.check === record.check
			);
			const made = this.userKeys.get(record.key_id)?.made === true;
			if (again || (made && !(signed && this.ids.includes(record.by)))) {
				good = false;
				break;
			}
			taken.push({
				record,
				signed,
				hash: b64u(await sha256(bytes)),
				bytes: decoder.decode(bytes),
				sig: out.sig
			});
		}
		// Another page's records came in during the awaits.
		if (this.records !== base) return this.verifyRecords(given);
		if (taken.length > 0) this.records = [...base, ...taken];
		await this.#saveSeries();
		return good;
	}

	async #saveSeries(): Promise<void> {
		const mine = this.records;
		let extended = true;
		await this.db.change('series', (was) => {
			const stored = was?.records ?? [];
			extended = extendsStored(mine, stored);
			if (!extended || mine.length === stored.length) return null;
			return { records: mine.map(({ bytes, sig, hash }) => ({ bytes, sig, hash })) };
		});
		if (!extended) await this.refresh();
	}

	/** Signatures are checked against a version, so a record that came before its
	    version is checked again once the list has moved. */
	async resign(): Promise<void> {
		for (const entry of this.records) {
			if (!entry.signed) {
				entry.signed = await this.#recordSigned(entry.record, text(entry.bytes), entry.sig);
			}
		}
	}

	/** `openers` are the recipients whose private key the device can use: itself, and an
	    anchor during a setup. */
	async gather(answer: Answer, openers: readonly Opener[]): Promise<void> {
		const found = new Map<string, Bytes>();
		const opened = new Map<string, string>();
		const firstOf = new Map<string, KeyRecord>();
		for (const { record } of this.records)
			if (!firstOf.has(record.key_id)) firstOf.set(record.key_id, record);

		const good = async (record: KeyRecord, bytes: Bytes | null) =>
			bytes !== null && (await hasCheck(bytes, need(record.list_hash), need(record.check)));

		for (const record of firstOf.values()) {
			const kept = this.userKeys.get(record.key_id);
			// A key under the wrap of a former id of this device is opened and kept again.
			if (kept?.opened && kept.to === this.device?.id) continue;
			for (const opener of openers) {
				const candidates = [
					...record.wraps.filter(([id]) => id === opener.id).map(([, w]) => w),
					...answer.wraps
						.filter((w) => w.key === record.key_id && w.to === opener.id)
						.map((w) => w.bytes)
				];
				for (const candidate of candidates) {
					const wrapBytes = unb64u(candidate);
					const bytes =
						wrapBytes &&
						(await openWrap(wrapBytes, opener.x25519, this.user, opener.id, record.key_id));
					if (bytes && (await good(record, bytes))) {
						found.set(record.key_id, bytes);
						opened.set(record.key_id, opener.id);
						break;
					}
				}
				if (found.has(record.key_id)) break;
			}
		}

		const candidates = [
			...answer.links.map((l) => [l.key, l.to, l.bytes] as const),
			...[...firstOf.values()].flatMap((r) =>
				r.from !== null && r.link !== null ? [[r.key_id, r.from, r.link] as const] : []
			)
		];
		const isGood = (newer: string, older: string) =>
			this.links.some(([n, o]) => n === newer && o === older);
		// A key under the wrap of a former id of this device is opened again.
		const here = (key: string) => found.has(key) || this.userKeys.get(key)?.to === this.device?.id;
		for (let grew = true; grew;) {
			grew = false;
			for (const [newer, older, linkBytes] of candidates) {
				const to = firstOf.get(older);
				const raw = unb64u(linkBytes);
				if (!to || !raw || (isGood(newer, older) && here(older))) continue;
				const from = found.get(newer);
				const key = from ? await hkdfKey(from) : this.userKeys.get(newer)?.key;
				if (!key) continue;
				const bytes = await openLink(key, raw, need(to.check));
				if (bytes && (await good(to, bytes))) {
					if (!isGood(newer, older)) this.links.push([newer, older]);
					if (!found.has(older)) found.set(older, bytes);
					grew = true;
				}
			}
		}

		const anchors = openers.map((o) => o.id).filter((id) => id !== this.device?.id);
		const viaAnchor = [...opened].filter(([, to]) => anchors.includes(to)).map(([key]) => key);
		// A wrap that this device's key opened counts before the key is stored.
		const before = this.deviceFacts(anchors, viaAnchor);
		const own = [...opened].filter(([, to]) => to === this.device?.id);
		const facts: Device = {
			...before,
			wraps: [...before.wraps, ...own.map(([key, to]) => ({ key, to }))]
		};
		const has = rules.keys(rules, facts);
		for (const [id, bytes] of found) {
			if (!has.has(id)) continue;
			await this.keep(id, bytes, { opened: opened.has(id), made: false });
		}
		await this.#saveFacts();
	}

	async keep(id: string, bytes: Bytes, how: { opened: boolean; made: boolean }): Promise<void> {
		const { device } = this;
		if (!device) return;
		const was = this.userKeys.get(id);
		const to = { id: device.id, x25519: need(device.publicX25519) };
		const stored: KeyRecordStored = {
			id,
			key: await hkdfKey(bytes),
			wrap: b64u(await makeWrap(bytes, this.user, to)),
			to: device.id,
			made: how.made || (was?.made ?? false),
			opened: how.opened || (was?.opened ?? false),
			shared: was?.shared ?? false
		};
		this.userKeys.set(id, stored);
		await this.db.putKey(stored);
	}

	async #saveFacts(): Promise<void> {
		await this.db.change('facts', (was) => {
			this.#takeFacts(was);
			const same =
				was !== null &&
				was.links.length === this.links.length &&
				sameStored(was.stored, this.stored);
			return same ? null : { links: [...this.links], stored: this.stored };
		});
	}

	async #wrapFor(key: string, bytes: Bytes, to: Recipient) {
		const at = `${key} ${to.id}`;
		const cached = this.#wraps.get(at);
		if (cached) return cached;
		const made = await makeWrap(bytes, this.user, { id: to.id, x25519: need(to.x25519) });
		const out = { bytes: made, hash: b64u(await sha256(made)) };
		this.#wraps.set(at, out);
		return out;
	}

	async #add(kind: AddKind, key: string, to: string, bytes: Bytes): Promise<boolean> {
		const { device } = this;
		if (!device) return false;
		const signed = encodeAdd({
			user: this.user,
			kind,
			key,
			to,
			nonce: await this.nonce(),
			by: device.id,
			bytes: b64u(bytes)
		});
		const body = {
			signed: decoder.decode(signed),
			sig: b64u(await sign(device.ecdsa, LABEL.add, signed))
		};
		// A removal during the awaits above makes `key` one that the removed device has.
		if (rules.encrypts(rules, this.deviceFacts()) !== key) return false;
		try {
			await (kind === 'wrap' ? api.putWrap : api.putLink)(key, to, body);
			return true;
		} catch (err) {
			// The limit never stops a first entry.
			if (err instanceof KeysError && err.full) return true;
			if (err instanceof KeysError) return false;
			throw err;
		}
	}

	async #adds(answer: Answer): Promise<void> {
		const key = rules.encrypts(rules, this.deviceFacts());
		const recipients = this.newest?.version.recipients ?? [];
		if (key === null) return;
		const bytes = await this.bytesOf(key);
		if (!bytes) return;
		const stored: string[] = [];
		for (const to of recipients) {
			const made = await this.#wrapFor(key, bytes, to);
			const has = answer.newest.some((n) => n.to === to.id && n.sha256 === made.hash);
			if (has || (await this.#add('wrap', key, to.id, made.bytes))) stored.push(to.id);
		}
		this.stored = { key, to: stored, at: answer.time };
		await this.#saveFacts();
		// Memory can have moved during the awaits above, so `key` can be from before a removal.
		for (const [newer, older] of rules.linksToAdd(rules, this.deviceFacts())) {
			const from = this.userKeys.get(newer)?.key;
			const olderBytes = await this.bytesOf(older);
			const record = this.recordOf(older);
			if (!from || !olderBytes || !record) continue;
			const made = await makeLink(from, olderBytes, need(record.check));
			if (await this.#add('link', newer, older, made)) this.links.push([newer, older]);
		}
		await this.#saveFacts();
	}

	/** `remembered.ts` and the sign-out read `shared` with no network. */
	async #markShared(): Promise<void> {
		const facts = this.deviceFacts();
		const encrypts = rules.encrypts(rules, facts);
		const newest = this.records.at(-1)?.record.key_id;
		const unshared = new Set<string>();
		if (encrypts !== null) {
			for (const key of rules.unreached(rules, facts)) unshared.add(key);
			if (!rules.canSend(rules, facts)) unshared.add(encrypts);
		} else if (newest !== undefined) {
			const reach = rules.reached(rules, facts, newest);
			for (const k of this.userKeys.values()) if (k.made && !reach.has(k.id)) unshared.add(k.id);
		}
		for (const stored of this.userKeys.values()) {
			// A key whose record the server doesn't have encrypted nothing.
			const shared = !unshared.has(stored.id) || !this.recordOf(stored.id);
			if (stored.shared === shared) continue;
			stored.shared = shared;
			await this.db.putKey(stored);
		}
	}

	/** The key is stored before the record is sent, so a lost answer loses no key. */
	async makeRecord(
		why: Why,
		from: string | null,
		version: Listed,
		nonce: string
	): Promise<{ id: string; check: string; bytes: string; sig: string; hash: string }> {
		const { device } = this;
		if (this.less) throw new ShowsLess();
		if (!device || this.broken) throw new Error("this device doesn't make a key");
		const key = crypto.getRandomValues(new Uint8Array(32));
		const hkdf = await hkdfKey(key);
		const id = await keyId(hkdf);
		const listHash = need(version.hash);
		const older = from === null ? null : this.recordOf(from);
		const olderBytes = from === null ? null : await this.bytesOf(from);
		if (from !== null && (!older || !olderBytes)) throw new Error('no bytes of the key before');
		const wraps: [string, string][] = [];
		for (const r of version.version.recipients) {
			const to = { id: r.id, x25519: need(r.x25519) };
			const made = await makeWrap(key, this.user, to);
			if (!(await wrapChecks(made, key, this.user, to))) throw new Error('a wrap does not open');
			wraps.push([r.id, b64u(made)]);
		}
		const check = b64u(await keyCheck(hkdf, listHash));
		const record: KeyRecord = {
			user: this.user,
			n: this.records.length + 1,
			key_id: id,
			check,
			from,
			list: version.version.version,
			list_hash: version.hash,
			prev: this.records.at(-1)?.hash ?? null,
			nonce,
			time: this.pool.time,
			why,
			by: device.id,
			link: older && olderBytes ? b64u(await makeLink(hkdf, olderBytes, need(older.check))) : null,
			wraps
		};
		const bytes = encodeRecord(record);
		await this.keep(id, key, { opened: true, made: true });
		return {
			id,
			check,
			bytes: decoder.decode(bytes),
			sig: b64u(await sign(device.ecdsa, LABEL.record, bytes)),
			hash: b64u(await sha256(bytes))
		};
	}

	async forget(key: string): Promise<void> {
		this.userKeys.delete(key);
		await this.db.dropKey(key);
	}

	/** Another device can have sent a later version or record since, so the head alone
	    doesn't say. */
	async #has(answer: Answer, hash: string): Promise<boolean> {
		if (answer.head?.version_hash === hash || answer.head?.record_hash === hash) return true;
		if (this.versions.some((v) => v.hash === hash) || this.records.some((r) => r.hash === hash)) {
			return true;
		}
		for (const out of [...answer.versions, ...answer.records]) {
			const bytes = unb64u(out.bytes);
			if (bytes && b64u(await sha256(bytes)) === hash) return true;
		}
		return false;
	}

	async #post(sent: SentRecord): Promise<void> {
		if (sent.route === 'first') await api.postFirst(sent.body as api.FirstBody);
		else if (sent.route === 'list') await api.postList(sent.body as api.ListBody);
		else await api.postUser(sent.body as api.Signed);
	}

	/** Every request that changes the list or the series goes through here. Returns
	    `taken` also when a 409 or a lost answer was for a request that the server has. */
	async send(
		route: SentRecord['route'],
		body: unknown,
		hash: string,
		setup?: SentRecord['setup']
	): Promise<'taken' | 'conflict'> {
		const sent: SentRecord = { route, body, hash, time: this.pool.time, ...(setup && { setup }) };
		const wrote = await this.#wrote(sent);
		this.#sending++;
		await this.db.put('sent', sent);
		let answered = true;
		try {
			const out = await this.#deliver(sent, wrote);
			if (out === 'taken') await this.#took(wrote);
			return out;
		} catch (err) {
			answered = !noAnswer(err);
			throw err;
		} finally {
			if (answered) await this.db.drop('sent');
			this.#sending--;
		}
	}

	async #wrote(sent: SentRecord): Promise<Wrote> {
		const made = madeIn(sent);
		const listed = made.version === null ? null : await listedOf(text(made.version));
		const version = listed && made.version !== null ? { ...listed, bytes: made.version } : null;
		const bytes = made.record && text(made.record.bytes);
		const record = bytes && parseRecord(bytes);
		if (!made.record || !bytes || !record) return { version, record: null };
		const versions = version ? [...this.versions, version] : this.versions;
		const { bytes: json, sig } = made.record;
		const signed = await this.#recordSigned(record, bytes, sig, versions);
		const hash = b64u(await sha256(bytes));
		return { version, record: { record, signed, hash, bytes: json, sig } };
	}

	/** A later answer must have what the server took. Nothing is awaited before memory
	    has it; until then a sender still gets the key from before a removal. */
	async #took({ version, record }: Wrote): Promise<void> {
		const first = this.versions[0]?.version.version ?? 1;
		const v =
			version &&
			placed(this.versions, version.version.version - first, version.hash, version.version.prev);
		const r = record && placed(this.records, record.record.n - 1, record.hash, record.record.prev);
		if (v === 'fork' || r === 'fork') {
			this.#parted = this.less = true;
			return this.#markParted();
		}
		if (version && v === 'next') this.versions = [...this.versions, version];
		if (record && r === 'next') this.records = [...this.records, record];
		if (v === 'next' || r === 'next') this.#loads++;
		if (v === 'next') await this.saveList();
		if (r === 'next') await this.#saveSeries();
	}

	#at({ version, record }: Wrote): 'there' | 'next' | 'moved' {
		const first = this.versions[0]?.version.version ?? 1;
		const v =
			version &&
			placed(this.versions, version.version.version - first, version.hash, version.version.prev);
		const r = record && placed(this.records, record.record.n - 1, record.hash, record.record.prev);
		if (v === 'there' || r === 'there') return 'there';
		const under = !record || record.record.list_hash === (version ?? this.newest)?.hash;
		const next = (v === null || v === 'next') && (r === null || r === 'next');
		return next && under ? 'next' : 'moved';
	}

	async #behindStored(): Promise<boolean> {
		const { list, series } = await this.db.heads();
		return (
			!extendsStored(this.versions, list?.versions ?? []) ||
			!extendsStored(this.records, series?.records ?? [])
		);
	}

	/** Rejects with a `KeysError` of status 0 whenever it can't say whether the
	    server has the request. A request only leaves on top of what the device has
	    then; what it wraps was decided on that base. */
	async #deliver(sent: SentRecord, wrote: Wrote): Promise<'taken' | 'conflict'> {
		for (let again = false; ; again = true) {
			try {
				const behind = await this.#behindStored();
				const at = behind ? 'moved' : this.#at(wrote);
				if (at !== 'next') return at === 'there' ? 'taken' : 'conflict';
				await this.#post(sent);
				return 'taken';
			} catch (err) {
				if (!(err instanceof KeysError) || (err.status !== 409 && err.status !== 0)) throw err;
				// A read that fails after a request with no answer, or after a 409, says nothing.
				const answer = await this.state().catch((failed: unknown) => {
					throw failed instanceof KeysError ? new KeysError(0) : failed;
				});
				this.take(answer);
				if (await this.#has(answer, sent.hash)) return 'taken';
				if (err.status === 409) return 'conflict';
				if (again || answer.time - sent.time >= NONCE_SECONDS) throw err;
			}
		}
	}

	/** A request that the server didn't take is undone, not made again; the person presses
	    again. True when the caller must read again. */
	async #resolveSent(answer: Answer): Promise<boolean> {
		// A request of this page is on its way.
		const sent = this.#sending > 0 ? null : await this.db.get('sent');
		if (!sent) return false;
		const wrote = await this.#wrote(sent);
		let taken = await this.#has(answer, sent.hash);
		let again = false;
		if (!taken && answer.time - sent.time < NONCE_SECONDS) {
			try {
				taken = (await this.#deliver(sent, wrote)) === 'taken';
				again = taken;
			} catch (err) {
				if (!(err instanceof KeysError)) throw err;
				// When this try also doesn't get an answer, `sent` stays for the next read.
				if (noAnswer(err)) return false;
			}
		}
		const first = taken && sent.route === 'first' && this.versions.length === 0;
		if (taken) await this.#took(wrote);
		await this.db.drop('sent');
		if (!taken) {
			await this.#undo(sent);
			return false;
		}
		return again || first;
	}

	async #undo(sent: SentRecord): Promise<void> {
		const { device, newest } = this;
		const listed = device && newest?.version.recipients.some((r) => r.id === device.id);
		if (sent.setup && !listed) await this.undoSetup(sent.setup);
		else if (sent.route === 'first' && !listed) await this.dropDevice();
		await this.dropOrphans();
	}

	async #sessionId(): Promise<string | null> {
		const rows = await auth.sessions.list().catch(() => null);
		return rows?.find((s) => s.current)?.id ?? null;
	}

	async word(label: typeof LABEL.session | typeof LABEL.signout): Promise<api.DeviceBody | null> {
		const { device } = this;
		const session = device && (await this.#sessionId());
		if (!device || !session) return null;
		const nonce = await this.nonce();
		const sig = await sign(device.ecdsa, label, parts(text(session), text(nonce)));
		return { recipient: device.id, nonce, sig: b64u(sig) };
	}

	/** The only sign that a device was removed is a version that it verified without its id. */
	async #removedCheck(): Promise<void> {
		const { device, newest } = this;
		if (!device || !newest) return;
		const was = this.versions.some((v) => v.version.recipients.some((r) => r.id === device.id));
		const is = newest.version.recipients.some((r) => r.id === device.id);
		if (!was || is) return;
		this.formerIds = device.ids;
		await this.db.put('former', { user: this.user, ids: device.ids });
		await this.dropDevice();
	}

	async change(
		edit: (base: Version) => Pick<Version, 'passkeys' | 'recipients'>,
		with_: {
			nonce?: string;
			anchors?: api.AnchorRef[];
			/** The hash of the version that the change must go on: the one that its anchors
			    trust, or its proof approved. */
			on?: string;
			proof?: api.AssertionJson | null;
			approval: (version: Bytes, key: string | null) => Promise<ApprovalJson | null>;
		}
	): Promise<'taken' | 'conflict' | 'cancelled'> {
		const nonce = with_.nonce ?? (await this.nonce());
		const { device, newest } = this;
		if (this.less) throw new ShowsLess();
		if (!device || !newest) throw new Error('this device is not set up');
		if (with_.on !== undefined && with_.on !== newest.hash) return 'conflict';
		const version: Version = {
			...newest.version,
			...edit(newest.version),
			version: newest.version.version + 1,
			prev: newest.hash,
			nonce,
			by: device.id
		};
		const bytes = encodeVersion(version);
		const next = await listedOf(bytes);
		if (this.newest?.hash !== newest.hash) return 'conflict';
		const comes = rules.comesWith(rules, this.deviceFacts(), version);
		if (!next || !comes) throw new Error('this device cannot sign that version now');
		const needsApproval = rules.needsApproval(rules, newest.version, version);
		const wrapped = comes.wraps[0]?.key ?? null;
		const approved = needsApproval ? await with_.approval(bytes, wrapped) : null;
		if (needsApproval && !approved) return 'cancelled';
		const record = comes.record
			? await this.makeRecord('removal', comes.record.from, next, nonce)
			: null;
		const wraps: api.ListBody['wraps'] = [];
		for (const { key, to } of comes.record ? [] : comes.wraps) {
			const keyBytes = await this.bytesOf(key);
			const recipient = version.recipients.find((r) => r.id === to);
			if (!keyBytes || !recipient) throw new Error('no bytes of the newest key');
			wraps.push({ key, to, bytes: b64u((await this.#wrapFor(key, keyBytes, recipient)).bytes) });
		}
		const body: api.ListBody = {
			version: decoder.decode(bytes),
			sig: b64u(await sign(device.ecdsa, LABEL.list, bytes)),
			approval: approved,
			proof: with_.proof ?? null,
			anchors: with_.anchors ?? [],
			wraps,
			record: record && { bytes: record.bytes, sig: record.sig }
		};
		try {
			const out = await this.send('list', body, next.hash);
			if (out === 'conflict' && record) await this.forget(record.id);
			return out;
		} catch (err) {
			// With no answer the key stays, for the read that finds its record.
			if (record && !noAnswer(err)) await this.forget(record.id);
			throw err;
		}
	}

	removal(
		gone: readonly string[],
		passkeys: readonly string[],
		approval: (version: Bytes) => Promise<ApprovalJson | null>
	): Promise<'taken' | 'conflict' | 'cancelled'> {
		return this.change(
			(base) => ({
				passkeys: base.passkeys.filter((p) => !passkeys.includes(p.id)),
				recipients: base.recipients.filter(
					(r) => !gone.includes(r.id) && !(r.passkey !== null && passkeys.includes(r.passkey))
				)
			}),
			{ approval }
		);
	}

	adopt(listed: Listed, bytes: Bytes): void {
		this.versions = [{ ...listed, bytes: decoder.decode(bytes) }];
	}

	async #signRemovals(answer: Answer): Promise<boolean> {
		const { device, newest } = this;
		if (!device || !newest || this.broken) return false;
		const waiting = answer.removals
			.map((r) => r.recipient)
			.filter((id) => id !== device.id && rules.isDevice(rules, this.deviceFacts(), id));
		if (waiting.length === 0) return false;
		await this.removal(waiting, [], () => Promise.resolve(null));
		return true;
	}

	async #nextKey(): Promise<boolean> {
		const wants = rules.next(rules, this.deviceFacts());
		if (!wants || this.broken || !('make' in wants)) {
			this.#cannotSince = null;
			return false;
		}
		if (wants.make === 'cannot') {
			this.#cannotSince ??= this.pool.time;
			if (this.pool.time - this.#cannotSince < AGAIN_MS / 1000) {
				this.later();
				return false;
			}
		}
		const nonce = await this.nonce();
		const { newest } = this;
		const next = rules.next(rules, this.deviceFacts());
		const same = next !== null && 'make' in next && next.make === wants.make;
		// The read that called this reads again when the list or the series moved.
		if (!same || !newest || next.from !== wants.from) return true;
		const record = await this.makeRecord(next.make, next.from, newest, nonce);
		this.#cannotSince = null;
		try {
			const out = await this.send('user', { bytes: record.bytes, sig: record.sig }, record.hash);
			if (out === 'conflict') await this.forget(record.id);
			return true;
		} catch (err) {
			// With no answer the key stays, for the read that finds its record.
			if (!noAnswer(err)) await this.forget(record.id);
			if (!(err instanceof KeysError)) throw err;
			this.later();
			return false;
		}
	}

	later(ms = AGAIN_MS): void {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.read().catch(readFailed), ms);
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.db.close();
	}

	/** `extra` are recipients whose wraps this one read also opens: the anchor of
	    a setup, for a record that came after the setup read the series. */
	async read(extra: readonly Opener[] = []): Promise<void> {
		if (extra.length > 0) {
			await this.#reading?.catch(dropRejection('the read that was on its way'));
			this.#extra = extra;
		}
		this.#reading ??= this.#read().finally(() => {
			this.#reading = null;
			this.#extra = [];
			this.#lastRead = Date.now();
		});
		return this.#reading;
	}

	get stale(): boolean {
		return Date.now() - this.#lastRead > STALE_MS;
	}

	async #read(): Promise<void> {
		let answer: Answer;
		try {
			for (let round = 1; ; round++) {
				const loads = this.#loads;
				answer = await this.state();
				this.reached = true;
				keys.offered = true;
				if (!(await this.#apply(answer, loads))) return;
				if (round === 3) break;
			}
		} catch (err) {
			if (err instanceof NotOffered) {
				// For a device that has `on`, a server that doesn't offer encryption shows less.
				this.reached = true;
				if (this.on) return this.#showedLess(null, 'none');
				keys.offered = false;
				return this.publish(null, null);
			}
			this.reached = false;
			if (!(err instanceof KeysError)) throw err;
			return this.publish(null, keys.problem, 'failed');
		}
		// `#apply` can return true without publishing.
		const facts = this.deviceFacts();
		this.publish(answer, rules.setUp(rules, facts) ? this.#problem(answer, facts) : null);
	}

	/** True when the state moved under this read, so the caller reads again. `loads` is
	    `#loads` from before the state was read. */
	async #apply(answer: Answer, loads: number): Promise<boolean> {
		this.take(answer);
		if (answer.head && !this.on) {
			this.on = true;
			await this.db.put('on', this.user);
		}
		// An answer from before another page stored more shows less than this page
		// has, and isn't a sign of a malicious server. Another version or record with
		// the same number is.
		const behind = () =>
			this.#loads !== loads &&
			(answer.head === null ||
				answer.head.version < (this.newest?.version.version ?? 0) ||
				answer.head.n < (this.records.at(-1)?.record.n ?? 0));
		if (this.#showsLess(answer)) {
			if (behind()) return true;
			this.#showedLess(answer);
			return false;
		}
		// The record of user key 1 is checked against version 1, which the device only
		// adopts when it has the server's response to the request that stores it.
		const listless = !this.newest;
		if (listless && this.#sending > 0) return false;
		if (listless && (await this.#resolveSent(answer))) return true;
		const listed = (await this.verifyVersions(answer.versions)) && this.#chainReaches(answer);
		const verified = listed && (await this.verifyRecords(answer.records));
		if (behind()) return true;
		if (!verified) {
			this.#showedLess(answer);
			return false;
		}
		this.less = this.#parted;
		await this.resign();
		await this.#removedCheck();
		const facts = this.deviceFacts();
		if (!this.device || !rules.setUp(rules, facts)) {
			if (!listless && (await this.#resolveSent(answer))) return true;
			this.publish(answer, null);
			return false;
		}
		// The server only gives a device's wraps to a session that is bound to it.
		if (answer.device !== this.device.id) {
			const word = await this.word(LABEL.session);
			if (word) {
				await api.bind(word).catch((err: unknown) => {
					if (!(err instanceof KeysError)) throw err;
					if (!noAnswer(err)) recordError('the server did not bind this session', err);
				});
				return true;
			}
		}
		const own = { id: this.device.id, x25519: this.device.x25519 };
		await this.gather(answer, [own, ...this.#extra]);
		if (await this.#resolveSent(answer)) return true;
		let moved = false;
		try {
			moved = await this.#signRemovals(answer);
			if (!moved) {
				await this.#adds(answer);
				moved = await this.#nextKey();
			}
		} catch (err) {
			// Another page can mark the device parted during the awaits above.
			if (!(err instanceof KeysError || err instanceof ShowsLess)) throw err;
		}
		await this.#markShared();
		const now = this.deviceFacts();
		if (!rules.canSend(rules, now) && !moved) this.later();
		this.publish(answer, this.#problem(answer, now));
		return moved;
	}

	#showedLess(answer: Answer | null, read?: KeyList['read']): void {
		this.less = true;
		this.publish(answer, { kind: 'less' }, read);
	}

	/** A version that the server has and this device doesn't must come in the
	    answer. A head past what the device could verify means the server shows less. */
	#chainReaches(answer: Answer): boolean {
		const { newest } = this;
		return !newest || !answer.head || newest.version.version === answer.head.version;
	}

	#problem(answer: Answer, facts: Device): Problem {
		if (this.less) return { kind: 'less' };
		const next = rules.next(rules, facts);
		if (next && 'wait' in next) return { kind: 'waits', device: next.wait, label: next.label };
		const code = this.newest?.version.recipients.find((r) => r.kind === 'code');
		if (code && !answer.anchors.some((a) => a.recipient === code.id)) return { kind: 'code' };
		return null;
	}

	/** Null when the list got its recovery code before this device's first version. */
	#codeMade(): number | null {
		const code = this.newest?.version.recipients.find((r) => r.kind === 'code');
		const first = this.versions.findIndex((v) =>
			v.version.recipients.some((r) => r.id === code?.id)
		);
		const added = this.versions[first];
		if (!code || !added || (first === 0 && added.version.version !== 1)) return null;
		const made = this.records.find((r) => r.record.list === added.version.version);
		return made?.record.time ?? null;
	}

	/** A device with no list of its own draws the server's newest version, which
	    it hasn't verified. It acts on none of it; a setup verifies. */
	#shown(answer: Answer): Version | null {
		if (this.newest) return this.newest.version;
		const last = [...answer.versions].sort((a, b) => a.version - b.version).at(-1);
		const bytes = last && unb64u(last.bytes);
		return bytes ? parseVersion(bytes) : null;
	}

	#list(answer: Answer | null, read: KeyList['read']): KeyList {
		const version = answer && this.#shown(answer);
		if (!answer || !version) return { ...NO_LIST, read };
		const newest = { version };
		const has = rules.keys(rules, this.deviceFacts());
		const devices = newest.version.recipients.filter((r) => r.kind === 'device');
		return {
			read,
			device: this.device?.id ?? null,
			devices: devices.map((r) => {
				const out = answer.devices.find((d) => d.recipient === r.id);
				return {
					recipient: r.id,
					label: r.label ?? '',
					seen: out?.seen ?? null,
					sessions: out?.sessions ?? [],
					unshared: this.records.some((e) => e.record.by === r.id && !has.has(e.record.key_id))
				};
			}),
			passkeys: [
				...newest.version.passkeys.map((p) => p.id),
				...answer.passkeys
					.map((p) => p.id)
					.filter((id) => !newest.version.passkeys.some((p) => p.id === id))
			].map((id) => {
				const recipient = newest.version.recipients.find((r) => r.passkey === id);
				return {
					id,
					approves: newest.version.passkeys.some((p) => p.id === id),
					supported:
						recipient !== undefined && answer.anchors.some((a) => a.recipient === recipient.id),
					deleted: !answer.passkeys.some((p) => p.id === id)
				};
			}),
			codeMade: this.#codeMade()
		};
	}

	publish(answer: Answer | null, problem: Problem, read?: KeyList['read']): void {
		const { setUp } = this;
		const have = this.#have();
		// eslint-disable-next-line no-restricted-syntax -- the publish compares the record with the mirror that it sets
		const recorded = this.on && !keys.on;
		keys.on = this.on;
		keys.setUp = setUp;
		keys.needsSetup = this.on && !setUp;
		keys.problem = problem;
		keys.have = have.length;
		if (answer || read) keys.list = this.#list(answer, read ?? 'answered');
		const fresh = have.some((id) => !this.#knew.has(id));
		const sends = !this.#behind && this.#keyNow() !== null;
		const again = sends && !this.#sent;
		this.#knew = new Set(have);
		this.#sent = sends;
		if (recorded) tellKeys('on');
		if (fresh) tellKeys('key');
		if (again) tellKeys('send');
	}

	/** Only returns a key once the device's wraps of it are stored or refused for the limit. */
	currentKey(): { id: string; key: CryptoKey } | null {
		if (!this.#behind && !this.#stopped && !this.db.closed) return this.#keyNow();
		// The next `publish` tells the senders that they can send.
		this.#sent = false;
		return null;
	}

	#keyNow(): { id: string; key: CryptoKey } | null {
		const facts = this.deviceFacts();
		const id = !this.less && rules.canSend(rules, facts) ? rules.encrypts(rules, facts) : null;
		const key = id === null ? undefined : this.userKeys.get(id)?.key;
		return id !== null && key ? { id, key } : null;
	}

	keyFor(id: string): CryptoKey | null {
		return this.userKeys.get(id)?.key ?? null;
	}
}

let opened: { user: string | undefined; chain: Promise<Keychain | null> } | null = null;

/** The chain that was open stops before `first` runs, and the next one opens after it. A
    chain that was open across a clear would store its records again. */
function reopen(user: string | undefined, first?: () => Promise<void>): Promise<Keychain | null> {
	const was = opened;
	const next = (async () => {
		(await was?.chain.catch(() => null))?.stop();
		await first?.();
		return user === undefined ? null : Keychain.open(user);
	})();
	opened = { user, chain: next };
	next.catch(() => {
		if (opened?.chain === next) opened = null;
	});
	return next;
}

export function chain(): Promise<Keychain | null> {
	// A sign-in remembers its user before the page's account has it.
	const user = remembered()?.id ?? account.user?.id;
	return opened !== null && opened.user === user ? opened.chain : reopen(user);
}

export async function forgetOwner(): Promise<void> {
	await reopen(undefined, clearKeys);
}

/** A read or a load rejects for a fault of this code or of storage, such as a database
    that closed during it. */
function readFailed(err: unknown): void {
	recordError('reading the keys failed', err);
	keys.list = { ...keys.list, read: 'failed' };
}

/** Never rejects. */
export async function readKeys(): Promise<void> {
	try {
		await (await chain())?.read();
	} catch (err) {
		readFailed(err);
	}
}

export async function currentKey(): Promise<{ id: string; key: CryptoKey } | null> {
	return (await chain())?.currentKey() ?? null;
}

export async function keyFor(id: string): Promise<CryptoKey | null> {
	return (await chain())?.keyFor(id) ?? null;
}

let started = false;

export function start(): void {
	if (started) return;
	started = true;
	const again = () => {
		if (document.visibilityState === 'hidden') return;
		void chain().then((c) => {
			if (c?.stale) void readKeys();
		});
	};
	document.addEventListener('visibilitychange', again);
	window.addEventListener('pageshow', (e) => {
		// A page in the back-forward cache hears no write of another page.
		if (e.persisted && opened?.user !== undefined) {
			// A transport that the closed chain refused waits for this.
			void reopen(opened.user)
				.then(() => tellKeys('send'))
				.catch(dropRejection('the next action opens the keys again'));
		}
		again();
	});
	void (async () => {
		const c = await chain().catch(() => null);
		if (!c) return;
		c.publish(null, null);
		if (c.broken) {
			surfaceError("This device failed its encryption self-test, and doesn't make a key.")(null);
		}
		await readKeys();
	})();
}
