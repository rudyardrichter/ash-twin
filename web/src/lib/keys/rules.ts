/**
 * Nothing here reads the network, storage or a clock, hashes or verifies; the
 * results of those come in as data. A rule that uses another rule calls it
 * through `r`, so a test that replaces one rule replaces each use of it.
 */

import type { Add, KeyRecord, Kind, Passkey, Version } from './encode';

export const MAX_RECIPIENTS = 64;
export const MAX_PASSKEYS = 32;
export const MAX_LABEL_BYTES = 64;
/** How long a nonce is good, and how far a record's time may be from its nonce's. */
export const NONCE_SECONDS = 300;
export const AGE_SECONDS = 30 * 24 * 60 * 60;
export const UNUSED_SECONDS = 90 * 24 * 60 * 60;
export const PLACE_LIMIT = 4;

/** `hash`, `ids` and `lowOrder` are what the verifier computed from the bytes. */
export interface Listed {
	version: Version;
	hash: string;
	ids: readonly string[];
	lowOrder: readonly boolean[];
}

/** `by` is a credential id for an assertion, and a recipient id for an anchor's key. */
export interface Approval {
	by: string;
	verified: boolean;
}

export type Invalid =
	| 'user'
	| 'number'
	| 'prev'
	| 'signer'
	| 'signature'
	| 'id'
	| 'twice'
	| 'low order'
	| 'back'
	| 'code'
	| 'changed'
	| 'device'
	| 'label'
	| 'recipients'
	| 'passkeys'
	| 'no passkey'
	| 'approval'
	| 'unapproved';

export interface Candidate {
	user: string;
	before: Listed | null;
	/** Each id that an earlier version had and a later one removed. */
	gone: readonly string[];
	next: Listed;
	signed: boolean;
	approval: Approval | null;
}

export type Status = 200 | 403 | 409 | 422;

export interface StoredRecord {
	record: KeyRecord;
	hash: string;
}

/** A wrap or a link that the server has outside a record: one that a device
    added, or a wrap that came with a version. */
export interface Placed {
	key: string;
	to: string;
	by: string;
	bytes: string;
}

export interface Server {
	user: string;
	now: number;
	versions: readonly Listed[];
	records: readonly StoredRecord[];
	wraps: readonly Placed[];
	links: readonly Placed[];
	/** Each anchor in the store, under its recipient's path or stored before
	    the version that adds its recipient. */
	anchors: readonly AnchorRef[];
	/** The passkeys of the account. */
	passkeys: readonly Passkey[];
	/** When the server last saw each device, if it has. */
	seen: Readonly<Record<string, number>>;
	/** When the version that added each device was applied. */
	since: Readonly<Record<string, number>>;
}

/** `nonce` is the nonce's time, or null when the nonce fails. */
export interface VersionIn {
	listed: Listed | null;
	signed: boolean;
	approval: Approval | null;
	proof: Approval | null;
	nonce: number | null;
}

export interface RecordIn {
	record: KeyRecord | null;
	hash: string;
	signed: boolean;
	nonce: number | null;
}

export interface AnchorRef {
	recipient: string;
	sha256: string;
	output: string | null;
}

export interface WrapRef {
	key: string;
	to: string;
	bytes: string;
}

/** `anchors` is null when any anchor doesn't parse. */
export interface FirstRequest {
	version: VersionIn;
	anchors: readonly AnchorRef[] | null;
	record: RecordIn;
}

/** `anchors` and `wraps` are each null when any item in it doesn't parse. */
export interface ListRequest {
	version: VersionIn;
	anchors: readonly AnchorRef[] | null;
	wraps: readonly WrapRef[] | null;
	record: RecordIn | null;
}

export interface AddRequest {
	add: Add | null;
	signed: boolean;
	nonce: number | null;
	/** The two ids of the route's path. */
	path: readonly [key: string, to: string];
}

export type Way = 'made' | 'root' | 'wrap' | 'link';

export interface Member {
	id: string;
	kind: Kind;
	label: string | null;
}

/** What a device's rules read of a version that it verified. */
export interface Seen {
	version: {
		version: number;
		recipients: readonly Member[];
		passkeys: readonly { id: string }[];
	};
	hash: string;
}

export type RecordFacts = Pick<
	KeyRecord,
	'key_id' | 'check' | 'from' | 'list' | 'list_hash' | 'time' | 'why' | 'by'
>;

export interface SeriesRecord {
	record: RecordFacts;
	signed: boolean;
}

export interface Device {
	id: string;
	/** Every recipient id that this device has had, `id` among them. */
	ids: readonly string[];
	/** The number of its first version. */
	first: number;
	/** The versions that it verified, from its first to its newest. */
	versions: readonly Seen[];
	/** `list` is the number of the version that came with the root. */
	root: { key: string; list: number } | null;
	/** The series, in order. A rule that takes a record must get the `record` of one of
	    these, the same object. */
	records: readonly SeriesRecord[];
	made: readonly string[];
	/** Each wrap that opened to bytes that pass the `check` of the key's record. */
	wraps: readonly { key: string; to: string }[];
	/** The recipients whose anchor it has open. */
	anchors: readonly string[];
	/** Each link that opened to bytes that pass the `check` of the older key's record. */
	links: readonly (readonly [newer: string, older: string])[];
	/** The recipients for which the server has a wrap of the newest key with
	    the bytes that this device makes, or refused that wrap for the limit. */
	stored: readonly string[];
	/** The server's time, in seconds. */
	now: number;
}

export type Next =
	{ make: 'age' | 'cannot'; from: string } | { wait: string; label: string | null } | null;

export interface ComesWith {
	wraps: { key: string; to: string }[];
	record: { why: 'removal'; from: string } | null;
}

export interface Answer {
	/** The links that the device sends before anything else. */
	links: [newer: string, older: string][];
	wraps: { key: string; to: string }[];
}

export type SetupCase = 'root' | 'no root' | 'refuse';

type Lists = Pick<Seen['version'], 'recipients' | 'passkeys'>;

const last = <T>(items: readonly T[]): T | undefined => items[items.length - 1];
const twice = (items: readonly string[]) => new Set(items).size !== items.length;

export function utf8Length(s: string): number {
	let n = 0;
	for (const c of s) {
		const point = c.codePointAt(0) ?? 0;
		n += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
	}
	return n;
}

function removes(_r: Rules, before: Lists, next: Lists): boolean {
	return (
		before.recipients.some((x) => !next.recipients.some((y) => y.id === x.id)) ||
		before.passkeys.some((p) => !next.passkeys.some((q) => q.id === p.id))
	);
}

function added<T extends { id: string }>(
	_r: Rules,
	before: { recipients: readonly { id: string }[] } | null,
	next: { recipients: readonly T[] }
): T[] {
	return next.recipients.filter((x) => !before?.recipients.some((y) => y.id === x.id));
}

function gone(_r: Rules, versions: readonly Listed[]): string[] {
	return versions.flatMap((v, i) => {
		const after = versions[i + 1];
		if (!after) return [];
		return v.version.recipients
			.filter((x) => !after.version.recipients.some((y) => y.id === x.id))
			.map((x) => x.id);
	});
}

function needsApproval(r: Rules, before: Version | null, next: Version): boolean {
	if (!before) return true;
	return (
		r.added(r, before, next).length > 0 ||
		next.passkeys.some((p) => !before.passkeys.some((q) => q.id === p.id)) ||
		before.passkeys.some((p) => !next.passkeys.some((q) => q.id === p.id)) ||
		before.recipients.some(
			(x) => x.kind !== 'device' && !next.recipients.some((y) => y.id === x.id)
		)
	);
}

function approves(_r: Rules, before: Version | null, next: Version, by: string): boolean {
	if (!before) return next.passkeys.some((p) => p.id === by);
	const listed = (credential: string | null) => before.passkeys.some((p) => p.id === credential);
	return (
		listed(by) ||
		before.recipients.some(
			(x) => x.id === by && (x.kind === 'code' || (x.kind === 'passkey' && listed(x.passkey)))
		)
	);
}

/** `number` stays first, so that `valid` returns it whenever it's broken. */
function broken(r: Rules, c: Candidate): Invalid[] {
	const v = c.next.version;
	const old = c.before?.version ?? null;
	const signers = old ? old.recipients : v.recipients.filter((x) => x.kind === 'device');
	const repeated =
		twice(v.recipients.map((x) => x.id)) ||
		twice(v.recipients.map((x) => x.x25519)) ||
		twice(v.recipients.map((x) => x.ecdsa)) ||
		twice(v.passkeys.map((p) => p.id));
	const keptAsItWas =
		!old ||
		(v.recipients.every((x) => {
			const was = old.recipients.find((y) => y.id === x.id);
			return (
				!was ||
				(was.kind === x.kind &&
					was.x25519 === x.x25519 &&
					was.ecdsa === x.ecdsa &&
					was.label === x.label &&
					was.passkey === x.passkey)
			);
		}) &&
			v.passkeys.every((p) => {
				const was = old.passkeys.find((q) => q.id === p.id);
				return !was || (was.alg === p.alg && was.key === p.key);
			}));
	const longLabel = (x: Member) => x.label !== null && utf8Length(x.label) > MAX_LABEL_BYTES;
	const approved = c.approval?.verified && r.approves(r, old, v, c.approval.by);
	const each: [Invalid, boolean][] = [
		['number', v.version !== (old ? old.version + 1 : 1)],
		['user', v.user !== c.user],
		['prev', v.prev !== (c.before?.hash ?? null)],
		['signer', !signers.some((x) => x.id === v.by)],
		['signature', !c.signed],
		['id', v.recipients.some((x, i) => x.id !== c.next.ids[i])],
		['twice', repeated],
		['low order', c.next.lowOrder.some(Boolean)],
		['back', v.recipients.some((x) => c.gone.includes(x.id))],
		['code', v.recipients.filter((x) => x.kind === 'code').length !== 1],
		['changed', !keptAsItWas],
		['device', !v.recipients.some((x) => x.kind === 'device')],
		['label', v.recipients.some(longLabel)],
		['recipients', v.recipients.length > MAX_RECIPIENTS],
		['passkeys', v.passkeys.length > MAX_PASSKEYS],
		['no passkey', v.passkeys.length === 0],
		['approval', c.approval !== null && !approved],
		['unapproved', c.approval === null && r.needsApproval(r, old, v)]
	];
	return each.filter(([, isBroken]) => isBroken).map(([rule]) => rule);
}

function valid(r: Rules, c: Candidate): Invalid | null {
	return r.broken(r, c)[0] ?? null;
}

// When a request breaks more than one rule, its status is that of the lowest
// rank here, so a device with an old state gets the 409 that makes it read again.
const NOT_NEXT = 0;
const FORBIDDEN = 1;
const CONFLICT = 2;
const REFUSED = 3;
const STATUS: readonly Status[] = [409, 403, 409, 422, 200];

class Found {
	private worst = STATUS.length - 1;
	hit(rank: number, broken: boolean): void {
		if (broken && rank < this.worst) this.worst = rank;
	}
	get status(): Status {
		return STATUS[this.worst] ?? 422;
	}
}

function fresh(_r: Rules, now: number, nonce: number | null): boolean {
	return nonce !== null && nonce <= now && now - nonce <= NONCE_SECONDS;
}

/** A record that comes by itself with another list version is from a device with an old list,
    so it gets a 409. */
function recordRules(
	r: Rules,
	f: Found,
	s: Server,
	input: RecordIn,
	list: Listed | null,
	alone: boolean
): void {
	const x = input.record;
	if (!x) return f.hit(REFUSED, true);
	const newest = last(s.records);
	const signer = list?.version.recipients.find((q) => q.id === x.by);
	f.hit(NOT_NEXT, x.n !== s.records.length + 1);
	f.hit(FORBIDDEN, !input.signed || signer?.kind !== 'device');
	f.hit(alone ? CONFLICT : REFUSED, x.list !== list?.version.version);
	f.hit(REFUSED, x.user !== s.user);
	f.hit(REFUSED, x.list_hash !== list?.hash);
	f.hit(REFUSED, x.prev !== (newest?.hash ?? null));
	f.hit(REFUSED, (x.n === 1) !== (x.why === 'first'));
	f.hit(REFUSED, (x.n === 1) !== (x.from === null) || (x.from === null) !== (x.link === null));
	f.hit(REFUSED, x.from !== null && !s.records.some((o) => o.record.key_id === x.from));
	f.hit(
		REFUSED,
		s.records.some((o) => o.record.key_id === x.key_id || o.record.check === x.check)
	);
	f.hit(REFUSED, !r.fresh(r, s.now, input.nonce));
	f.hit(
		REFUSED,
		input.nonce !== null && (Math.abs(x.time - input.nonce) > NONCE_SECONDS || x.time > s.now)
	);
	const ids = list?.version.recipients.map((q) => q.id) ?? [];
	f.hit(REFUSED, x.wraps.length !== ids.length || x.wraps.some(([id], i) => id !== ids[i]));
}

function anchorRules(
	r: Rules,
	f: Found,
	s: Server,
	anchors: readonly AnchorRef[],
	before: Version | null,
	next: Version,
	byDevice: boolean
): void {
	const adds = r.added(r, before, next);
	const ask = before !== null && byDevice && adds.some((x) => x.kind === 'device');
	for (const x of adds) {
		const needs = x.kind === 'code' || (x.kind === 'passkey' && !ask);
		f.hit(REFUSED, needs && !anchors.some((a) => a.recipient === x.id));
	}
	f.hit(REFUSED, twice(anchors.map((a) => a.recipient)));
	for (const a of anchors) {
		const of = adds.find((x) => x.id === a.recipient);
		f.hit(REFUSED, !of || of.kind === 'device' || (of.kind === 'passkey') !== (a.output !== null));
		const stored = s.anchors.find((o) => o.recipient === a.recipient && o.sha256 === a.sha256);
		f.hit(CONFLICT, !stored);
		f.hit(REFUSED, stored !== undefined && stored.output !== a.output);
	}
}

/** A proof counts toward nothing; the server only refuses one that fails. */
function proofRules(f: Found, before: Version | null, next: Version, proof: Approval | null): void {
	const adds = (id: string) =>
		next.passkeys.some((p) => p.id === id) && !before?.passkeys.some((p) => p.id === id);
	f.hit(REFUSED, proof !== null && !(proof.verified && adds(proof.by)));
}

function passkeyRules(
	_r: Rules,
	f: Found,
	s: Server,
	before: Version | null,
	next: Version,
	approval: Approval | null
): void {
	const account = (p: Passkey) =>
		s.passkeys.some((q) => q.id === p.id && q.alg === p.alg && q.key === p.key);
	for (const p of next.passkeys) {
		f.hit(REFUSED, !before?.passkeys.some((q) => q.id === p.id) && !account(p));
	}
	if (!approval) return;
	const approver = (before ?? next).passkeys.find((p) => p.id === approval.by);
	if (approver) return f.hit(REFUSED, !account(approver));
	const recipient = before?.recipients.find((x) => x.id === approval.by);
	f.hit(
		REFUSED,
		recipient?.kind === 'passkey' && !s.passkeys.some((q) => q.id === recipient.passkey)
	);
}

/** Whether the server takes version 1 with its record. */
function first(r: Rules, s: Server, req: FirstRequest): Status {
	if (s.versions.length > 0) return 409;
	const listed = req.version.listed;
	if (!listed || !req.record.record || !req.anchors) return 422;
	const f = new Found();
	const { signed, approval } = req.version;
	const why = r.valid(r, { user: s.user, before: null, gone: [], next: listed, signed, approval });
	f.hit(why === 'number' ? NOT_NEXT : REFUSED, why !== null);
	f.hit(REFUSED, !r.fresh(r, s.now, req.version.nonce));
	f.hit(REFUSED, req.record.record.nonce !== listed.version.nonce);
	f.hit(REFUSED, req.record.record.by !== listed.version.by);
	recordRules(r, f, s, req.record, listed, false);
	anchorRules(r, f, s, req.anchors, null, listed.version, true);
	passkeyRules(r, f, s, null, listed.version, approval);
	proofRules(f, null, listed.version, req.version.proof);
	return f.status;
}

/** Only a version that a code or passkey recipient signs can come with wraps of keys other
    than the newest. */
function wrapRules(
	r: Rules,
	f: Found,
	s: Server,
	wraps: readonly WrapRef[],
	before: Version,
	next: Version,
	byDevice: boolean
): void {
	const adds = r.added(r, before, next);
	const newest = last(s.records)?.record.key_id;
	f.hit(REFUSED, twice(wraps.map((w) => `${w.key} ${w.to}`)));
	for (const w of wraps) {
		f.hit(REFUSED, !adds.some((x) => x.id === w.to));
		f.hit(REFUSED, !s.records.some((o) => o.record.key_id === w.key));
		f.hit(REFUSED, byDevice && w.key !== newest);
	}
	for (const x of adds) {
		const has = wraps.some((w) => w.to === x.id && (!byDevice || w.key === newest));
		f.hit(byDevice ? CONFLICT : REFUSED, !has);
	}
}

/** Whether the server takes a version after the first. */
function list(r: Rules, s: Server, req: ListRequest): Status {
	const listed = req.version.listed;
	const before = last(s.versions);
	if (!listed || (req.record && !req.record.record) || !req.anchors || !req.wraps) return 422;
	if (!before) return 409;
	const f = new Found();
	const v = listed.version;
	const { signed, approval, proof } = req.version;
	const why = r.valid(r, {
		user: s.user,
		before,
		gone: r.gone(r, s.versions),
		next: listed,
		signed,
		approval
	});
	f.hit(why === 'number' ? NOT_NEXT : REFUSED, why !== null);
	f.hit(REFUSED, !r.fresh(r, s.now, req.version.nonce));
	const byDevice = before.version.recipients.find((x) => x.id === v.by)?.kind === 'device';
	const removal = r.removes(r, before.version, v);
	f.hit(REFUSED, removal !== (req.record !== null));
	f.hit(REFUSED, removal && !byDevice);
	const record = req.record?.record;
	if (req.record && record) {
		f.hit(REFUSED, record.nonce !== v.nonce || record.by !== v.by || record.why !== 'removal');
		f.hit(REFUSED, req.wraps.length > 0);
		recordRules(r, f, s, req.record, listed, false);
	} else {
		wrapRules(r, f, s, req.wraps, before.version, v, byDevice);
	}
	anchorRules(r, f, s, req.anchors, before.version, v, byDevice);
	passkeyRules(r, f, s, before.version, v, approval);
	proofRules(f, before.version, v, proof);
	return f.status;
}

/** Whether the server takes a record by itself. */
function user(r: Rules, s: Server, req: RecordIn): Status {
	const f = new Found();
	f.hit(REFUSED, req.record?.why === 'removal');
	recordRules(r, f, s, req, last(s.versions) ?? null, true);
	return f.status;
}

/** Returns 200 for bytes that the server has, before any other rule. */
function adds(r: Rules, s: Server, req: AddRequest, kind: Add['kind']): Status {
	const x = req.add;
	if (x?.kind !== kind) return 422;
	const f = new Found();
	const fits = x.key === req.path[0] && x.to === req.path[1];
	const of = (id: string) => s.records.find((o) => o.record.key_id === id)?.record;
	const place = (kind === 'wrap' ? s.wraps : s.links).filter(
		(p) => p.key === x.key && p.to === x.to
	);
	const key = of(x.key);
	const inRecord =
		kind === 'wrap'
			? key?.wraps.find(([id]) => id === x.to)?.[1]
			: key?.from === x.to
				? key.link
				: undefined;
	if (fits && (inRecord === x.bytes || place.some((p) => p.bytes === x.bytes))) return 200;
	const newest = last(s.versions)?.version;
	const signer = newest?.recipients.find((q) => q.id === x.by);
	f.hit(FORBIDDEN, !req.signed || signer?.kind !== 'device');
	f.hit(CONFLICT, place.filter((p) => p.by === x.by).length >= PLACE_LIMIT);
	f.hit(REFUSED, !fits || x.user !== s.user || !r.fresh(r, s.now, req.nonce));
	if (kind === 'wrap') {
		f.hit(REFUSED, !key || !newest?.recipients.some((q) => q.id === x.to));
	} else {
		const older = of(x.to);
		f.hit(REFUSED, !key || !older || older.n >= key.n || older.list > key.list);
	}
	return f.status;
}

function wrap(r: Rules, s: Server, req: AddRequest): Status {
	return adds(r, s, req, 'wrap');
}

function link(r: Rules, s: Server, req: AddRequest): Status {
	return adds(r, s, req, 'link');
}

function unused(_r: Rules, s: Server): string[] {
	const devices = (last(s.versions)?.version.recipients ?? []).filter((x) => x.kind === 'device');
	const seen = devices.flatMap((x) => s.seen[x.id] ?? []);
	const at = (id: string) => s.seen[id] ?? s.since[id] ?? 0;
	return devices
		.filter((x) => s.now - at(x.id) >= UNUSED_SECONDS && seen.some((other) => other > at(x.id)))
		.map((x) => x.id);
}

function recipients(_r: Rules, d: Device): readonly Member[] {
	return last(d.versions)?.version.recipients ?? [];
}

function isDevice(r: Rules, d: Device, id: string): boolean {
	return r.recipients(r, d).some((x) => x.id === id && x.kind === 'device');
}

function setUp(r: Rules, d: Device): boolean {
	return r.isDevice(r, d, d.id);
}

/** Leaves out a record whose key id or check an earlier record has; with it, a malicious
    server could give an older key a newer list version. */
function records(_r: Rules, d: Device): Map<string, RecordFacts> {
	const of = new Map<string, RecordFacts>();
	const ids = new Set<string>();
	const checks = new Set<string>();
	for (const { record } of d.records) {
		if (!ids.has(record.key_id) && !checks.has(record.check)) of.set(record.key_id, record);
		ids.add(record.key_id);
		checks.add(record.check);
	}
	return of;
}

function newest(r: Rules, d: Device): RecordFacts | undefined {
	const top = last(d.records)?.record;
	return top && r.records(r, d).get(top.key_id) === top ? top : undefined;
}

function signedByDevice(r: Rules, d: Device, record: RecordFacts): boolean {
	const version = d.versions.find((v) => v.version.version === record.list);
	return (
		(d.records.find((s) => s.record === record)?.signed ?? false) &&
		record.list >= d.first &&
		version?.hash === record.list_hash &&
		version.version.recipients.some((x) => x.id === record.by && x.kind === 'device') &&
		r.records(r, d).get(record.key_id) === record
	);
}

function keys(r: Rules, d: Device): Map<string, Set<Way>> {
	const records = r.records(r, d);
	const has = new Map<string, Set<Way>>();
	const take = (key: string, way: Way): boolean => {
		const ways = has.get(key) ?? new Set<Way>();
		if (ways.has(way)) return false;
		has.set(key, ways.add(way));
		return true;
	};
	const opened = (key: string) =>
		d.wraps.some((w) => w.key === key && (d.ids.includes(w.to) || d.anchors.includes(w.to)));

	for (const key of d.made) {
		const record = records.get(key);
		// Another record under the key id of a key that this device made could have a later
		// list version.
		const own = record && d.ids.includes(record.by) && r.signedByDevice(r, d, record);
		if (own) take(key, 'made');
	}
	const root = d.root && records.get(d.root.key);
	if (d.root && root && root.list <= d.root.list && opened(d.root.key)) take(d.root.key, 'root');
	for (const [key, record] of records) {
		if (opened(key) && r.signedByDevice(r, d, record)) take(key, 'wrap');
	}
	for (let grew = true; grew;) {
		grew = false;
		for (const [newer, older] of d.links) {
			const from = records.get(newer);
			const to = records.get(older);
			if (has.has(newer) && from && to && to.list <= from.list) grew = take(older, 'link') || grew;
		}
	}
	return has;
}

function current(r: Rules, d: Device, record: RecordFacts): boolean {
	return d.versions.every((v, i) => {
		const before = d.versions[i - 1];
		const removed = before !== undefined && r.removes(r, before.version, v.version);
		return !removed || record.list >= v.version.version;
	});
}

/** A key that a device has from a link alone only decrypts. */
function encrypts(r: Rules, d: Device): string | null {
	const newest = r.newest(r, d);
	if (!newest || !r.setUp(r, d)) return null;
	const ways = r.keys(r, d).get(newest.key_id);
	const taken = ways !== undefined && (ways.has('made') || ways.has('root') || ways.has('wrap'));
	return taken && r.current(r, d, newest) ? newest.key_id : null;
}

function canSend(r: Rules, d: Device): boolean {
	return r.encrypts(r, d) !== null && r.recipients(r, d).every((x) => d.stored.includes(x.id));
}

/** The key that the next key is made from. */
function from(r: Rules, d: Device): string | null {
	const has = r.keys(r, d);
	return [...r.records(r, d).keys()].findLast((key) => has.has(key)) ?? null;
}

function skips(_r: Rules, d: Device, record: RecordFacts): SeriesRecord[] {
	const at = d.records.findIndex((s) => s.record === record);
	const start = d.records.findIndex((s) => s.record.key_id === record.from) + 1;
	return d.records.slice(start, Math.max(at, start));
}

function bars(r: Rules, d: Device, record: RecordFacts): boolean {
	const signed = d.records.find((s) => s.record === record)?.signed ?? false;
	return (
		record.why === 'cannot' &&
		signed &&
		!d.ids.includes(record.by) &&
		r.isDevice(r, d, record.by) &&
		r
			.skips(r, d, record)
			.some((s) => (s.signed && d.ids.includes(s.record.by)) || s.record.why === 'cannot')
	);
}

function waits(r: Rules, d: Device, key: string): RecordFacts | null {
	const start = d.records.findIndex((s) => s.record.key_id === key) + 1;
	return d.records.slice(start).findLast((s) => r.bars(r, d, s.record))?.record ?? null;
}

function next(r: Rules, d: Device): Next {
	const newest = last(d.records)?.record;
	if (!newest || !r.setUp(r, d)) return null;
	const key = r.encrypts(r, d);
	if (key !== null) {
		return d.now - newest.time >= AGE_SECONDS ? { make: 'age', from: key } : null;
	}
	const l = r.from(r, d);
	if (l === null) return null;
	const barring = r.waits(r, d, l);
	if (!barring) return { make: 'cannot', from: l };
	const label = r.recipients(r, d).find((x) => x.id === barring.by)?.label ?? null;
	return { wait: barring.by, label };
}

function wrapsToAdd(r: Rules, d: Device): { key: string; to: string }[] {
	const key = r.encrypts(r, d);
	if (key === null) return [];
	const lacking = r.recipients(r, d).filter((x) => !d.stored.includes(x.id));
	return lacking.map((x) => ({ key, to: x.id }));
}

function reached(_r: Rules, d: Device, key: string): Set<string> {
	const reach = new Set([key]);
	for (let grew = true; grew;) {
		grew = false;
		for (const [newer, older] of d.links) {
			if (reach.has(newer) && !reach.has(older)) grew = Boolean(reach.add(older));
		}
	}
	return reach;
}

/** Leaves out a key with a later list version than the newest; the server refuses a link to it. */
function unreached(r: Rules, d: Device): string[] {
	const key = r.encrypts(r, d);
	const newest = r.newest(r, d);
	if (key === null || !newest) return [];
	const reach = r.reached(r, d, key);
	const records = r.records(r, d);
	return [...r.keys(r, d).keys()].filter(
		(k) => !reach.has(k) && (records.get(k)?.list ?? Infinity) <= newest.list
	);
}

function linksToAdd(r: Rules, d: Device): [newer: string, older: string][] {
	const key = r.encrypts(r, d);
	return key === null ? [] : r.unreached(r, d).map((k) => [key, k]);
}

/** A device can't sign a version on another base than its newest; against the newest, a
    recipient that the newest removed counts as added. */
function comesWith(
	r: Rules,
	d: Device,
	version: Lists & { prev: string | null }
): ComesWith | null {
	const before = last(d.versions);
	if (before?.hash !== version.prev || d.records.length === 0) return null;
	if (r.removes(r, before.version, version)) {
		const l = r.from(r, d);
		return l === null ? null : { wraps: [], record: { why: 'removal', from: l } };
	}
	const to = r.added(r, before.version, version);
	if (to.length === 0) return { wraps: [], record: null };
	const key = r.encrypts(r, d);
	return key === null ? null : { wraps: to.map((x) => ({ key, to: x.id })), record: null };
}

/** What goes with the version of an ask. */
function answer(r: Rules, d: Device, recipients: readonly string[]): Answer | null {
	const key = r.encrypts(r, d);
	if (key === null) return null;
	const links = r.unreached(r, d).map((k): [string, string] => [key, k]);
	return { links, wraps: recipients.map((to) => ({ key, to })) };
}

/** The keys that a device wraps for itself in the version that sets it up from an anchor. */
function setupWraps(r: Rules, d: Device): string[] {
	const l = r.from(r, d);
	if (l === null) return [];
	const reach = r.reached(r, d, l);
	return [l, ...[...r.keys(r, d).keys()].filter((k) => !reach.has(k))];
}

/** Call after the device has verified its list forward. */
function setupCase(_r: Rules, d: Device, trusted: { list: number; list_hash: string }): SetupCase {
	if (d.versions.length === 0) return 'root';
	if (trusted.list < d.first) return 'no root';
	const version = d.versions.find((v) => v.version.version === trusted.list);
	return version?.hash === trusted.list_hash ? 'root' : 'refuse';
}

export const rules = {
	added,
	answer,
	approves,
	bars,
	broken,
	canSend,
	comesWith,
	current,
	encrypts,
	first,
	fresh,
	from,
	gone,
	isDevice,
	keys,
	link,
	linksToAdd,
	list,
	needsApproval,
	newest,
	next,
	reached,
	recipients,
	records,
	removes,
	setUp,
	setupCase,
	setupWraps,
	signedByDevice,
	skips,
	unreached,
	unused,
	user,
	valid,
	waits,
	wrap,
	wrapsToAdd
};

export type Rules = typeof rules;
