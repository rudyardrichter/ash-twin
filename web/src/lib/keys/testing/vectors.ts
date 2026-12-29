/**
 * The server's test reads `docs/keys.vectors.json` too, and must give the same answers.
 */

import { createHash } from 'node:crypto';

import {
	b64u,
	concat,
	encodeAdd,
	encodeRecord,
	encodeVersion,
	hex,
	LINK_BYTES,
	parseAdd,
	parseRecord,
	parseVersion,
	text,
	unb64u,
	unhex,
	WRAP_BYTES,
	type Add,
	type Bytes,
	type KeyRecord,
	type Kind,
	type Passkey,
	type Recipient,
	type Version
} from '../encode';
import {
	rules,
	type AnchorRef,
	type Approval,
	type Candidate,
	type Listed,
	type Placed,
	type RecordIn,
	type Server,
	type Status,
	type VersionIn,
	type WrapRef
} from '../rules';
import { isLowOrder } from '../x25519';

export const USER = '01jd0000000000000000000001';

export function sha256(bytes: Uint8Array): Bytes {
	return new Uint8Array(createHash('sha256').update(bytes).digest());
}

export const hashOf = (s: string) => b64u(sha256(text(s)));

export function fill(name: string, length: number): Bytes {
	const blocks = Array.from({ length: Math.ceil(length / 32) }, (_, i) =>
		sha256(text(`ashtwin vectors ${name} ${i}`))
	);
	return concat(...blocks).subarray(0, length);
}

export function recipient(
	name: string,
	kind: Kind,
	more: { label?: string; passkey?: string; x25519?: Uint8Array } = {}
): Recipient {
	const x25519 = more.x25519 ?? fill(`${name} x25519`, 32);
	const ecdsa = concat(Uint8Array.of(4), fill(`${name} ecdsa`, 64));
	return {
		id: hex(sha256(concat(x25519, ecdsa)).subarray(0, 16)),
		kind,
		x25519: b64u(x25519),
		ecdsa: b64u(ecdsa),
		label: kind === 'device' ? (more.label ?? name) : null,
		passkey: kind === 'passkey' ? (more.passkey ?? null) : null
	};
}

export const passkey = (name: string, alg = -7): Passkey => ({
	id: b64u(fill(`${name} credential`, 16)),
	alg,
	key: b64u(fill(`${name} key`, 91))
});

// A vector has no real signature, since WebCrypto's ECDSA gives other bytes each time.
export const signature = (by: string) => b64u(text(`signed by ${by}`));
export const nonce = (time: number) => `good@${time}`;
export const nonceTime = (n: string) => (/^good@(0|[1-9]\d*)$/.test(n) ? Number(n.slice(5)) : null);

export const keyId = (n: number) => hex(fill(`key ${n}`, 8));
export const check = (n: number) => b64u(fill(`check ${n}`, 32));
export const wrapBytes = (key: string, to: string) => b64u(fill(`wrap ${key} ${to}`, WRAP_BYTES));
export const linkBytes = (newer: string, older: string) =>
	b64u(fill(`link ${newer} ${older}`, LINK_BYTES));
export const anchorHash = (recipientId: string) => b64u(fill(`anchor ${recipientId}`, 32));
export const OUTPUT_ID = hex(fill('output id', 8));

const decoder = new TextDecoder();
export const versionText = (v: Version) => decoder.decode(encodeVersion(v));
export const recordText = (r: KeyRecord) => decoder.decode(encodeRecord(r));
export const addText = (a: Add) => decoder.decode(encodeAdd(a));

function must<T>(value: T | null | undefined): T {
	if (value == null) throw new Error('a vector has bytes that do not parse');
	return value;
}

export const versionOf = (bytes: string) => must(parseVersion(text(bytes)));
export const recordOf = (bytes: string) => must(parseRecord(text(bytes)));

export function listed(versionBytes: string): Listed | null {
	const version = parseVersion(text(versionBytes));
	if (!version) return null;
	const raw = version.recipients.map((r) => ({
		x: must(unb64u(r.x25519)),
		e: must(unb64u(r.ecdsa))
	}));
	return {
		version,
		hash: hashOf(versionBytes),
		ids: raw.map(({ x, e }) => hex(sha256(concat(x, e)).subarray(0, 16))),
		lowOrder: raw.map(({ x }) => isLowOrder(x))
	};
}

export interface By {
	by: string;
}

export interface VersionVector {
	why: string;
	user: string;
	before: string[];
	version: string;
	sig: string;
	approval: By | null;
	answer: Status;
}

const approvalOf = (a: By | null): Approval | null => a && { by: a.by, verified: true };

export function candidateOf(v: VersionVector): Candidate | null {
	const next = listed(v.version);
	const before = v.before.map((b) => must(listed(b)));
	return (
		next && {
			user: v.user,
			before: before.at(-1) ?? null,
			gone: rules.gone(rules, before),
			next,
			signed: v.sig === signature(next.version.by),
			approval: approvalOf(v.approval)
		}
	);
}

export function answerVersion(v: VersionVector): Status {
	const candidate = candidateOf(v);
	const why = candidate && rules.valid(rules, candidate);
	return !candidate ? 422 : why === null ? 200 : why === 'number' ? 409 : 422;
}

export interface StateJson {
	user: string;
	now: number;
	versions: string[];
	records: string[];
	wraps: Placed[];
	links: Placed[];
	anchors: AnchorRef[];
	passkeys: Passkey[];
	seen: Record<string, number>;
}

export interface Signed {
	bytes: string;
	sig: string;
}

export interface FirstBody {
	version: string;
	sig: string;
	approval: By | null;
	anchors: AnchorRef[];
	record: Signed;
}

export interface ListBody {
	version: string;
	sig: string;
	approval: By | null;
	proof: By | null;
	anchors: AnchorRef[];
	wraps: WrapRef[];
	record: Signed | null;
}

export interface AddBody {
	signed: string;
	sig: string;
}

export type RequestJson =
	| { kind: 'first'; body: FirstBody }
	| { kind: 'list'; body: ListBody }
	| { kind: 'user'; body: Signed }
	| { kind: 'wrap' | 'link'; path: [string, string]; body: AddBody };

export interface RequestVector {
	why?: string;
	state: StateJson;
	request: RequestJson;
	answer: Status;
}

export function server(state: StateJson): Server {
	return {
		...state,
		since: {},
		versions: state.versions.map((v) => must(listed(v))),
		records: state.records.map((r) => ({ record: recordOf(r), hash: hashOf(r) }))
	};
}

function versionIn(body: FirstBody | ListBody, proof: By | null): VersionIn {
	const l = listed(body.version);
	return {
		listed: l,
		signed: l !== null && body.sig === signature(l.version.by),
		approval: approvalOf(body.approval),
		proof: approvalOf(proof),
		nonce: l && nonceTime(l.version.nonce)
	};
}

function recordIn(signed: Signed): RecordIn {
	const record = parseRecord(text(signed.bytes));
	return {
		record,
		hash: hashOf(signed.bytes),
		signed: record !== null && signed.sig === signature(record.by),
		nonce: record && nonceTime(record.nonce)
	};
}

const isBytes = (s: unknown, length: number) =>
	typeof s === 'string' && unb64u(s)?.length === length;
const isHex = (s: unknown, length: number) => typeof s === 'string' && unhex(s)?.length === length;

function anchorsIn(anchors: AnchorRef[]): AnchorRef[] | null {
	const fits = (a: AnchorRef) =>
		isHex(a.recipient, 16) && isBytes(a.sha256, 32) && (a.output === null || isHex(a.output, 8));
	return anchors.every(fits) ? anchors : null;
}

function wrapsIn(wraps: WrapRef[]): WrapRef[] | null {
	const fits = (w: WrapRef) => isHex(w.key, 8) && isHex(w.to, 16) && isBytes(w.bytes, WRAP_BYTES);
	return wraps.every(fits) ? wraps : null;
}

export function answerRequest(state: StateJson, request: RequestJson): Status {
	const s = server(state);
	if (request.kind === 'first') {
		const { body } = request;
		return rules.first(rules, s, {
			version: versionIn(body, null),
			anchors: anchorsIn(body.anchors),
			record: recordIn(body.record)
		});
	}
	if (request.kind === 'list') {
		const { body } = request;
		return rules.list(rules, s, {
			version: versionIn(body, body.proof),
			anchors: anchorsIn(body.anchors),
			wraps: wrapsIn(body.wraps),
			record: body.record && recordIn(body.record)
		});
	}
	if (request.kind === 'user') return rules.user(rules, s, recordIn(request.body));
	const add = parseAdd(text(request.body.signed));
	return rules[request.kind](rules, s, {
		add,
		signed: add !== null && request.body.sig === signature(add.by),
		nonce: add && nonceTime(add.nonce),
		path: request.path
	});
}

export function apply(state: StateJson, request: RequestJson): StateJson {
	const next: StateJson = structuredClone(state);
	const sawSigner = (by: string) => (next.seen[by] = state.now);
	if (request.kind === 'first' || request.kind === 'list') {
		const version = versionOf(request.body.version);
		const before = state.versions.at(-1);
		const old = before ? versionOf(before) : null;
		next.versions.push(request.body.version);
		for (const r of version.recipients) {
			if (r.kind === 'device' && !old?.recipients.some((x) => x.id === r.id)) {
				next.seen[r.id] = state.now;
			}
		}
		for (const id of Object.keys(next.seen)) {
			if (!version.recipients.some((r) => r.id === id)) delete next.seen[id];
		}
		if (version.recipients.some((r) => r.id === version.by && r.kind === 'device')) {
			sawSigner(version.by);
		}
		if (request.kind === 'list') {
			next.wraps.push(...request.body.wraps.map((w) => ({ ...w, by: version.by })));
		}
		if (request.body.record) next.records.push(request.body.record.bytes);
	} else if (request.kind === 'user') {
		next.records.push(request.body.bytes);
		sawSigner(recordOf(request.body.bytes).by);
	} else {
		const add = must(parseAdd(text(request.body.signed)));
		const place = { key: add.key, to: add.to, by: add.by, bytes: add.bytes };
		(request.kind === 'wrap' ? next.wraps : next.links).push(place);
		sawSigner(add.by);
	}
	return next;
}
