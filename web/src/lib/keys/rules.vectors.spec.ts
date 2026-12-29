// Writes docs/keys.vectors.json, which the server's test also reads.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import {
	b64u,
	hex,
	parseAdd,
	parseRecord,
	parseVersion,
	text,
	unb64u,
	type Add,
	type AddKind,
	type KeyRecord,
	type Passkey,
	type Recipient,
	type Version,
	type Why
} from './encode';
import {
	AGE_SECONDS,
	NONCE_SECONDS,
	rules,
	type AnchorRef,
	type Status,
	type VersionIn,
	type WrapRef
} from './rules';
import { keyOf, run, type State, type Step } from './testing/search';
import {
	addText,
	anchorHash,
	answerRequest,
	answerVersion,
	apply,
	candidateOf,
	check,
	hashOf,
	keyId,
	linkBytes,
	listed,
	nonce,
	OUTPUT_ID,
	passkey,
	recipient,
	recordOf,
	recordText,
	server,
	signature,
	USER,
	versionOf,
	versionText,
	wrapBytes,
	type By,
	type RequestJson,
	type RequestVector,
	type StateJson,
	type VersionVector
} from './testing/vectors';
import { LOW_ORDER, toLittleEndian } from './x25519';

const FILE = resolve(import.meta.dirname, '../../../../docs/keys.vectors.json');

const ABOUT = [
	'Vectors for the rules of the key list and the series of user keys. web/src/lib/keys/rules.vectors.spec.ts writes this file, and the browser and the server must each give every answer.',
	'A signature is the base64url of the text `signed by ` and the id of the recipient that signs. Any other signature fails.',
	'An approval and a proof are each {"by": "<id>"} in place of the whole field, or null. The id is a credential id when `passkeys` of the version before has it, and otherwise a recipient id. For version 1 it is a credential id of the version itself.',
	'A nonce is the text `good@` and its time in seconds. Any other text is a nonce that fails.',
	'The public keys are constants, and each recipient id is the real hash of its keys.',
	'A wrap, a link, a check, a key id and the hash of an anchor are any bytes of the right length: the server opens none of them.',
	'`encoding` has text that parses, with what it encodes to, and text that is refused, with null. `of` says what the text is: `base64url` encodes to the hex of its bytes, and a `version`, a `record` and an `add` encode to the same text.',
	'`versions` has the answer of the rule for a valid version alone: 200, 409 for a `version` that is not the next number, or 422. `before` is the bytes of each version up to the one before, as text.',
	'`requests` has what the server has in `state`, a request, and the status that the server answers. A `wrap` and a `link` also have `path`, the two ids of the route.',
	'In `state`, `wraps` and `links` have those that a device added by itself or that came with a version, each with the device that sent it: the wraps and the link of a record are in the record. `anchors` has each anchor of the store with its recipient and its output id. `seen` has when the server last saw each device.',
	'`why` says what a vector is for. It is no part of the vector.'
];

type Stored = Omit<StateJson, 'now'>;
const same = <T>(v: T): T => v;
const none = () => ({});

const D1 = recipient('device 1', 'device', { label: 'Firefox on Linux' });
const D2 = recipient('device 2', 'device', { label: 'Chrome on Android' });
const D3 = recipient('device 3', 'device', { label: 'Safari on iPhone' });
const PK = passkey('passkey 1');
const PK2 = passkey('passkey 2', -257);
const P = recipient('passkey 1', 'passkey', { passkey: PK.id });
const P2 = recipient('passkey 2', 'passkey', { passkey: PK2.id });
const C = recipient('code 1', 'code');
const C2 = recipient('code 2', 'code');
const CAST: Readonly<Record<string, Recipient>> = { D1, D2, D3, P, C };
const cast = (name: string) => CAST[name]!;

const anchorOf = (r: Recipient): AnchorRef => ({
	recipient: r.id,
	sha256: anchorHash(r.id),
	output: r.kind === 'passkey' ? OUTPUT_ID : null
});
const wrapOf = (key: string, to: Recipient): WrapRef => ({
	key,
	to: to.id,
	bytes: wrapBytes(key, to.id)
});

const newestVersion = (s: Stored) => versionOf(s.versions.at(-1)!);
const recordsOf = (s: Stored) => s.records.map(recordOf);
const newestKey = (s: Stored) => recordsOf(s).at(-1)!.key_id;

function clock(s: Stored, age: boolean): number {
	const stored = s.versions.length + s.records.length + s.wraps.length + s.links.length;
	const ages = recordsOf(s).filter((r) => r.why === 'age').length + (age ? 1 : 0);
	return 60 * stored + AGE_SECONDS * ages;
}

const at = (s: Stored, age = false): StateJson => ({ ...s, now: clock(s, age) });
function stored(s: StateJson): Stored {
	const { now, ...rest } = s;
	void now;
	return rest;
}

function versionFor(
	s: StateJson,
	by: Recipient,
	recipients: Recipient[],
	passkeys: Passkey[]
): Version {
	const before = s.versions.at(-1);
	return {
		user: s.user,
		version: s.versions.length + 1,
		prev: before === undefined ? null : hashOf(before),
		nonce: nonce(s.now),
		by: by.id,
		passkeys,
		recipients
	};
}

function recordFor(
	s: StateJson,
	by: Recipient,
	why: Why,
	from: string | null,
	list: Version
): KeyRecord {
	const n = s.records.length + 1;
	const before = s.records.at(-1);
	return {
		user: s.user,
		n,
		key_id: keyId(n),
		check: check(n),
		from,
		list: list.version,
		list_hash: hashOf(versionText(list)),
		prev: before === undefined ? null : hashOf(before),
		nonce: nonce(s.now),
		time: s.now,
		why,
		by: by.id,
		link: from === null ? null : linkBytes(keyId(n), from),
		wraps: list.recipients.map((r) => [r.id, wrapBytes(keyId(n), r.id)])
	};
}

interface ListParts {
	version: Version;
	sig?: string;
	approval: By | null;
	proof?: By | null;
	anchors?: AnchorRef[];
	wraps?: WrapRef[];
	record?: KeyRecord | null;
	recordSig?: string;
}

interface FirstParts extends ListParts {
	record: KeyRecord;
}

const signedRecord = (record: KeyRecord, sig?: string) => ({
	bytes: recordText(record),
	sig: sig ?? signature(record.by)
});

function listRequest(p: ListParts): RequestJson & { kind: 'list' } {
	return {
		kind: 'list',
		body: {
			version: versionText(p.version),
			sig: p.sig ?? signature(p.version.by),
			approval: p.approval,
			proof: p.proof ?? null,
			anchors: p.anchors ?? [],
			wraps: p.wraps ?? [],
			record: p.record ? signedRecord(p.record, p.recordSig) : null
		}
	};
}

function firstRequest(p: FirstParts): RequestJson & { kind: 'first' } {
	return {
		kind: 'first',
		body: {
			version: versionText(p.version),
			sig: p.sig ?? signature(p.version.by),
			approval: p.approval,
			anchors: p.anchors ?? [],
			record: signedRecord(p.record, p.recordSig)
		}
	};
}

const userRequest = (record: KeyRecord, sig?: string): RequestJson & { kind: 'user' } => ({
	kind: 'user',
	body: signedRecord(record, sig)
});

function addFor(s: StateJson, by: Recipient, kind: AddKind, key: string, to: string): Add {
	const bytes = kind === 'wrap' ? wrapBytes(key, to) : linkBytes(key, to);
	return { user: s.user, kind, key, to, nonce: nonce(s.now), by: by.id, bytes };
}

function addRequest(add: Add, more: { sig?: string; path?: [string, string] } = {}) {
	const request: RequestJson = {
		kind: add.kind,
		path: more.path ?? [add.key, add.to],
		body: { signed: addText(add), sig: more.sig ?? signature(add.by) }
	};
	return request;
}

function firstParts(s: StateJson, edit: (v: Version) => Version = same): FirstParts {
	const version = edit(versionFor(s, D1, [D1, P, C], [PK]));
	return {
		version,
		approval: { by: PK.id },
		anchors: [anchorOf(P), anchorOf(C)],
		record: recordFor(s, D1, 'first', null, version)
	};
}

function addParts(s: StateJson, by: Recipient, x: Recipient, keys = [newestKey(s)]): ListParts {
	const old = newestVersion(s);
	return {
		version: versionFor(s, by, [...old.recipients, x], old.passkeys),
		approval: { by: by.kind === 'device' ? PK.id : by.id },
		wraps: keys.map((key) => wrapOf(key, x))
	};
}

function removeParts(
	s: StateJson,
	by: Recipient,
	gone: Recipient,
	from = newestKey(s),
	edit: (v: Version) => Version = same
): ListParts & { record: KeyRecord } {
	const old = newestVersion(s);
	const left = old.recipients.filter((r) => r.id !== gone.id);
	const version = edit(versionFor(s, by, left, old.passkeys));
	return {
		version,
		approval: gone.kind === 'device' ? null : { by: PK.id },
		record: recordFor(s, by, 'removal', from, version)
	};
}

const keyRequest = (s: StateJson, by: Recipient, why: Why, from = newestKey(s)) =>
	userRequest(recordFor(s, by, why, from, newestVersion(s)));

const NOTHING: Stored = {
	user: USER,
	versions: [],
	records: [],
	wraps: [],
	links: [],
	anchors: [anchorOf(P), anchorOf(C)],
	passkeys: [PK],
	seen: {}
};

function searched(): { vectors: RequestVector[]; refused: string[] } {
	const vectors = new Map<string, RequestVector>();
	const refused: string[] = [];
	const servers = new Map<string, Stored>();

	function send(c: Stored, name: string, build: (s: StateJson) => RequestJson, age = false) {
		const state = at(c, age);
		const request = build(state);
		const answer = answerRequest(state, request);
		if (answer !== 200) refused.push(`${name}: ${answer}`);
		vectors.set(JSON.stringify(state) + JSON.stringify(request), { state, request, answer: 200 });
		return stored(apply(state, request));
	}

	function taken(c: Stored, step: Step): Stored {
		const sends = (build: (s: StateJson) => RequestJson, age = false) =>
			send(c, step.name, build, age);
		switch (step.kind) {
			case 'turn_on':
				return sends((s) => firstRequest(firstParts(s)));
			case 'make_key':
				return sends(
					(s) => keyRequest(s, cast(step.d), step.why, keyId(step.from)),
					step.why === 'age'
				);
			case 'add_wraps':
				return step.to.reduce(
					(now, to) =>
						send(now, step.name, (s) =>
							addRequest(addFor(s, cast(step.d), 'wrap', keyId(step.key), cast(to).id))
						),
					c
				);
			case 'add_link':
				return sends((s) =>
					addRequest(addFor(s, cast(step.d), 'link', keyId(step.from), keyId(step.to)))
				);
			case 'remove':
				return sends((s) =>
					listRequest(removeParts(s, cast(step.d), cast(step.r), keyId(step.from)))
				);
			case 'ask':
				return sends((s) =>
					listRequest(addParts(s, cast(step.d), cast(step.x), step.keys.map(keyId)))
				);
			case 'setup_from':
				return sends((s) =>
					listRequest(addParts(s, cast(step.r), cast(step.x), step.keys.map(keyId)))
				);
			case 'add_passkey':
				throw new Error('the search of the vectors has one passkey');
			case 'fetch':
			case 'write':
			case 'send_again':
			case 'fault':
				return c;
		}
	}

	const result = run({
		fault: 'none',
		sizes: { devices: 2, records: 4, listVersions: 3 },
		rules,
		visit(s: State, steps: readonly Step[]) {
			const c = servers.get(keyOf(s)) ?? NOTHING;
			for (const step of steps) {
				const next = taken(c, step);
				const key = keyOf(step.next);
				if (!servers.has(key)) servers.set(key, next);
			}
		}
	});
	if (result.violation) refused.push(result.violation);
	return { vectors: [...vectors.values()], refused };
}

type AddVector = (
	why: string,
	s: Stored,
	build: (state: StateJson) => RequestJson,
	answer: Status,
	now?: number
) => void;

function after(s: Stored, build: (state: StateJson) => RequestJson, age = false): Stored {
	const state = at(s, age);
	const request = build(state);
	if (answerRequest(state, request) !== 200) throw new Error('a state of the vectors is refused');
	return stored(apply(state, request));
}

function states() {
	const one = after(NOTHING, (s) => firstRequest(firstParts(s)));
	const two = after(one, (s) => listRequest(addParts(s, D1, D2)));
	const twoKeys = after(two, (s) => keyRequest(s, D2, 'age'), true);
	const removed = after(twoKeys, (s) => listRequest(removeParts(s, D1, D2)));
	const finished: Stored = {
		...one,
		anchors: [...one.anchors, anchorOf(P2), anchorOf(C2)],
		passkeys: [PK, PK2]
	};
	return { one, two, twoKeys, removed, finished };
}

type States = ReturnType<typeof states>;

const badText = (t: string) => t.replace('"user":', '"user": ');
const old = (s: StateJson) => nonce(s.now - NONCE_SECONDS - 1);

const other = (bytes: string, n = 1) => b64u(unb64u(bytes)!.map((b, i) => (i === 0 ? b ^ n : b)));
const placed = (s: Stored, kind: AddKind, k: string, to: string, by: Recipient, count: number) => {
	const made = kind === 'wrap' ? wrapBytes(k, to) : linkBytes(k, to);
	const places = Array.from({ length: count }, (_, i) => ({
		key: k,
		to,
		by: by.id,
		bytes: other(made, i + 2)
	}));
	return kind === 'wrap'
		? { ...s, wraps: [...s.wraps, ...places] }
		: { ...s, links: [...s.links, ...places] };
};

function firstVectors(vector: AddVector, { one }: States): void {
	const first = (edit: (p: FirstParts, s: StateJson) => FirstParts) => (s: StateJson) =>
		firstRequest(edit(firstParts(s), s));
	const firstRecord = (edit: (r: KeyRecord, s: StateJson) => Partial<KeyRecord>) =>
		first((p, s) => ({ ...p, record: { ...p.record, ...edit(p.record, s) } }));
	const firstVersion = (edit: (v: Version) => Version) => (s: StateJson) =>
		firstRequest(firstParts(s, edit));
	vector(
		'first: the person has a list',
		one,
		(s) => firstRequest(firstParts({ ...NOTHING, now: s.now })),
		409
	);
	vector(
		'first: the version is not number 1',
		NOTHING,
		firstVersion((v) => ({ ...v, version: 2 })),
		409
	);
	vector(
		'first: the record is not number 1',
		NOTHING,
		firstRecord(() => ({ n: 2 })),
		409
	);
	vector(
		'first: the record is signed by the code',
		NOTHING,
		firstRecord(() => ({ by: C.id })),
		403
	);
	vector(
		'first: the signature of the record fails',
		NOTHING,
		first((p) => ({ ...p, recordSig: signature(C.id) })),
		403
	);
	vector(
		'first: the store does not have the anchor of the code',
		{ ...NOTHING, anchors: [anchorOf(P)] },
		first(same),
		409
	);
	vector(
		'first: the code has no hash of an anchor',
		NOTHING,
		first((p) => ({ ...p, anchors: [anchorOf(P)] })),
		422
	);
	vector(
		'first: the passkey recipient has no hash of an anchor',
		NOTHING,
		first((p) => ({ ...p, anchors: [anchorOf(C)] })),
		422
	);
	vector(
		'first: the store has the anchor of the code for another recipient',
		{ ...NOTHING, anchors: [anchorOf(P), { ...anchorOf(C), recipient: C2.id }] },
		first(same),
		409
	);
	vector(
		'first: the account has another key for the passkey',
		{ ...NOTHING, passkeys: [{ ...PK, key: PK2.key }] },
		first(same),
		422
	);
	vector(
		'first: the account does not have the passkey',
		{ ...NOTHING, passkeys: [] },
		first(same),
		422
	);
	vector(
		'first: the version has no approval',
		NOTHING,
		first((p) => ({ ...p, approval: null })),
		422
	);
	vector(
		'first: the signature of the version fails',
		NOTHING,
		first((p) => ({ ...p, sig: signature(C.id) })),
		422
	);
	vector(
		'first: the nonce fails',
		NOTHING,
		(s) => {
			const p = firstParts(s, (v) => ({ ...v, nonce: 'not a nonce' }));
			return firstRequest({ ...p, record: { ...p.record, nonce: 'not a nonce' } });
		},
		422
	);
	vector(
		'first: the nonce is older than five minutes',
		NOTHING,
		(s) => {
			const p = firstParts(s, (v) => ({ ...v, nonce: old(s) }));
			return firstRequest({ ...p, record: { ...p.record, nonce: old(s), time: s.now - 1 } });
		},
		422,
		1000
	);
	vector(
		'first: the time of the record is more than five minutes before the time of the nonce',
		NOTHING,
		firstRecord((r) => ({ time: r.time - NONCE_SECONDS - 1 })),
		422,
		1000
	);
	vector(
		'first: the record has another nonce than the version',
		NOTHING,
		firstRecord((_, s) => ({ nonce: nonce(s.now - 1), time: s.now - 1 })),
		422,
		1000
	);
	vector(
		'first: the time of the record is after the clock of the server',
		NOTHING,
		firstRecord((r) => ({ time: r.time + 1 })),
		422
	);
	vector(
		'first: a recipient has no wrap in the record',
		NOTHING,
		firstRecord((r) => ({ wraps: r.wraps.slice(0, 2) })),
		422
	);
	vector(
		'first: the record names another hash of the list',
		NOTHING,
		firstRecord((r) => ({ list_hash: r.check })),
		422
	);
	vector(
		'first: the record names another version of the list',
		NOTHING,
		firstRecord(() => ({ list: 2 })),
		422
	);
	vector(
		'first: the record does not say `first`',
		NOTHING,
		firstRecord(() => ({ why: 'age' })),
		422
	);
	vector(
		'first: the record has a `from`',
		NOTHING,
		firstRecord((r) => ({ from: keyId(9), link: linkBytes(r.key_id, keyId(9)) })),
		422
	);
	vector(
		'first: the version does not parse',
		NOTHING,
		(s) => {
			const request = firstRequest(firstParts(s));
			return { ...request, body: { ...request.body, version: badText(request.body.version) } };
		},
		422
	);
	vector(
		'first: the record does not parse',
		NOTHING,
		(s) => {
			const request = firstRequest(firstParts(s));
			const record = { ...request.body.record, bytes: badText(request.body.record.bytes) };
			return { ...request, body: { ...request.body, record } };
		},
		422
	);
	vector(
		'first: an anchor does not parse',
		NOTHING,
		first((p) => ({ ...p, anchors: [anchorOf(P), { ...anchorOf(C), sha256: 'AAAA' }] })),
		422
	);
	vector(
		'first: not number 1 and a record that the code signed: the 409 is first',
		NOTHING,
		(s) => {
			const p = firstParts(s, (v) => ({ ...v, version: 2 }));
			return firstRequest({ ...p, record: { ...p.record, by: C.id } });
		},
		409
	);
	vector(
		'first: a record that the code signed and no anchor for the code: the 403 is first',
		{ ...NOTHING, anchors: [anchorOf(P)] },
		firstRecord(() => ({ by: C.id })),
		403
	);
	vector(
		'first: an anchor that the store lacks and no approval: the 409 is first',
		{ ...NOTHING, anchors: [anchorOf(P)] },
		first((p) => ({ ...p, approval: null })),
		409
	);
}

function listVectors(vector: AddVector, { one, two, twoKeys, finished }: States): void {
	const list = (parts: (s: StateJson) => ListParts, edit: (p: ListParts) => ListParts = same) => {
		return (s: StateJson) => listRequest(edit(parts(s)));
	};
	const ask = (s: StateJson) => addParts(s, D1, D2);
	const removal = (s: StateJson) => removeParts(s, D1, D2);
	const withRecord =
		(edit: (r: KeyRecord, s: StateJson) => Partial<KeyRecord>) => (s: StateJson) => {
			const p = removal(s);
			return listRequest({ ...p, record: { ...p.record, ...edit(p.record, s) } });
		};
	const finish = (s: StateJson): ListParts => {
		const before = newestVersion(s);
		return {
			version: versionFor(s, D1, [...before.recipients, P2], [...before.passkeys, PK2]),
			approval: { by: PK.id },
			proof: { by: PK2.id },
			anchors: [anchorOf(P2)],
			wraps: [wrapOf(newestKey(s), P2)]
		};
	};
	const newCode = (s: StateJson): ListParts => {
		const before = newestVersion(s);
		const recipients = [...before.recipients.filter((r) => r.kind !== 'code'), C2];
		const version = versionFor(s, D1, recipients, before.passkeys);
		return {
			version,
			approval: { by: PK.id },
			anchors: [anchorOf(C2)],
			record: recordFor(s, D1, 'removal', newestKey(s), version)
		};
	};

	vector('list: a device adds a device, as an ask does', one, list(ask), 200);
	vector(
		'list: a device removes a device, with the record of the next key',
		twoKeys,
		list(removal),
		200
	);
	vector(
		'list: the code sets a device up',
		one,
		list((s) => addParts(s, C, D2)),
		200
	);
	vector(
		'list: a passkey sets a device up',
		one,
		list((s) => addParts(s, P, D2)),
		200
	);
	vector(
		'list: a setup comes with wraps of two keys',
		twoKeys,
		list((s) => addParts(s, C, D3, [keyId(2), keyId(1)])),
		200
	);
	vector(
		'list: a device adds a passkey and its recipient, with a proof',
		finished,
		list(finish),
		200
	);
	vector('list: a new recovery code replaces the old one', finished, list(newCode), 200);
	vector(
		'list: an ask adds a device, a passkey and its recipient with no hash of an anchor',
		finished,
		list((s) => {
			const before = newestVersion(s);
			return {
				version: versionFor(s, D1, [...before.recipients, D2, P2], [...before.passkeys, PK2]),
				approval: { by: PK.id },
				wraps: [wrapOf(newestKey(s), D2), wrapOf(newestKey(s), P2)]
			};
		}),
		200
	);

	vector(
		'list: the person has no list',
		NOTHING,
		(s) => listRequest(addParts({ ...one, now: s.now }, D1, D2)),
		409
	);
	vector(
		'list: the version is not the next',
		two,
		(s) => listRequest(addParts({ ...one, now: s.now }, D1, D3)),
		409
	);
	vector(
		'list: the record is not the next',
		twoKeys,
		withRecord((r) => ({ n: r.n + 1 })),
		409
	);
	vector(
		'list: a device adds a device with no wrap for it',
		one,
		list(ask, (p) => ({ ...p, wraps: [] })),
		409
	);
	vector(
		'list: a device adds a device with a wrap of an older key and none of the newest',
		twoKeys,
		list((s) => addParts(s, D1, D3, [keyId(1)])),
		409
	);
	vector(
		'list: the store does not have the anchor of the new passkey recipient',
		{ ...finished, anchors: one.anchors },
		list(finish),
		409
	);
	vector(
		'list: the record is signed by the code',
		twoKeys,
		withRecord(() => ({ by: C.id })),
		403
	);
	vector(
		'list: the signature of the record fails',
		twoKeys,
		list(removal, (p) => ({ ...p, recordSig: signature(D2.id) })),
		403
	);
	vector(
		'list: a device removes itself, so no device of the list signed the record',
		twoKeys,
		list((s) => removeParts(s, D2, D2)),
		403
	);
	vector(
		'list: something is added with no approval',
		one,
		list(ask, (p) => ({ ...p, approval: null })),
		422
	);
	vector(
		'list: the signature of the version fails',
		one,
		list(ask, (p) => ({ ...p, sig: signature(D2.id) })),
		422
	);
	vector(
		'list: the version removes a device and has no record',
		twoKeys,
		list(removal, (p) => ({ ...p, record: null })),
		422
	);
	vector(
		'list: the version removes nothing and has a record',
		one,
		list((s) => {
			const p = ask(s);
			return { ...p, wraps: [], record: recordFor(s, D1, 'removal', newestKey(s), p.version) };
		}),
		422
	);
	vector(
		'list: the key of the code signs a version that removes',
		twoKeys,
		list((s) => {
			const p = removeParts(s, C, D2);
			return { ...p, approval: { by: C.id }, record: { ...p.record, by: D1.id } };
		}),
		422
	);
	vector(
		'list: the new code has no hash of an anchor',
		finished,
		list(newCode, (p) => ({ ...p, anchors: [] })),
		422
	);
	vector(
		'list: a passkey recipient has no hash of an anchor, and the version adds no device',
		finished,
		list(finish, (p) => ({ ...p, anchors: [] })),
		422
	);
	vector(
		'list: an anchor is of a recipient that the version does not add',
		finished,
		list(finish, (p) => ({ ...p, anchors: [anchorOf(P2), anchorOf(C)] })),
		422
	);
	vector(
		'list: the anchor of a passkey has no output id',
		finished,
		list(finish, (p) => ({ ...p, anchors: [{ ...anchorOf(P2), output: null }] })),
		422
	);
	vector(
		'list: the anchor has another output id than the store has for it',
		finished,
		list(finish, (p) => ({ ...p, anchors: [{ ...anchorOf(P2), output: keyId(9) }] })),
		422
	);
	vector(
		'list: the store has the anchor that the new code gives for another recipient',
		finished,
		list(newCode, (p) => ({ ...p, anchors: [{ ...anchorOf(C2), sha256: anchorHash(P2.id) }] })),
		409
	);
	vector(
		'list: the account has another key for the passkey that the version adds',
		{ ...finished, passkeys: [PK, { ...PK2, key: PK.key }] },
		list(finish),
		422
	);
	vector(
		'list: the account does not have the passkey that the version adds',
		{ ...finished, passkeys: [PK] },
		list(finish),
		422
	);
	vector(
		'list: the account has another key for the passkey that approves',
		{ ...one, passkeys: [{ ...PK, key: PK2.key }] },
		list(ask),
		422
	);
	vector(
		'list: the account no longer has the passkey that approves',
		{ ...one, passkeys: [] },
		list(ask),
		422
	);
	vector(
		'list: the account no longer has the passkey whose recipient key approves',
		{ ...one, passkeys: [] },
		list((s) => addParts(s, P, D2)),
		422
	);
	vector(
		'list: the proof is by a passkey that the version does not add',
		finished,
		list(finish, (p) => ({ ...p, proof: { by: PK.id } })),
		422
	);
	vector(
		'list: the nonce fails',
		one,
		list((s) => {
			const p = ask(s);
			return { ...p, version: { ...p.version, nonce: 'not a nonce' } };
		}),
		422
	);
	vector(
		'list: the nonce is older than five minutes',
		twoKeys,
		list((s) => {
			const p = addParts(s, D1, D3);
			return { ...p, version: { ...p.version, nonce: old(s) } };
		}),
		422
	);
	vector(
		'list: a wrap is for a recipient that the version does not add',
		one,
		list(ask, (p) => ({ ...p, wraps: [...(p.wraps ?? []), wrapOf(keyId(1), C)] })),
		422
	);
	vector(
		'list: a wrap is of a key that has no record',
		one,
		list((s) => addParts(s, C, D2, [keyId(1), keyId(7)])),
		422
	);
	vector(
		'list: a device sends a wrap of an older key beside the wrap of the newest',
		twoKeys,
		list((s) => addParts(s, D1, D3, [keyId(2), keyId(1)])),
		422
	);
	vector(
		'list: the same wrap is there twice',
		one,
		list(ask, (p) => ({ ...p, wraps: [...(p.wraps ?? []), ...(p.wraps ?? [])] })),
		422
	);
	vector(
		'list: a setup adds a device with no wrap for it',
		one,
		list((s) => addParts(s, C, D2, [])),
		422
	);
	vector(
		'list: a wrap does not parse',
		one,
		list(ask, (p) => ({ ...p, wraps: [{ ...wrapOf(keyId(1), D2), bytes: 'AAAA' }] })),
		422
	);
	vector(
		'list: a version with a record also has wraps',
		twoKeys,
		list(removal, (p) => ({ ...p, wraps: [wrapOf(keyId(2), D1)] })),
		422
	);
	vector(
		'list: the record has another nonce than the version',
		twoKeys,
		withRecord((_, s) => ({ nonce: nonce(s.now - 1), time: s.now - 1 })),
		422
	);
	vector(
		'list: the record does not say `removal`',
		twoKeys,
		withRecord(() => ({ why: 'age' })),
		422
	);
	vector(
		'list: another device of the list signed the record',
		after(twoKeys, (s) => listRequest(addParts(s, D1, D3))),
		(s) => {
			const p = removeParts(s, D1, D3);
			return listRequest({ ...p, record: { ...p.record, by: D2.id } });
		},
		422
	);
	vector(
		'list: the record names the version before',
		twoKeys,
		withRecord((r, s) => ({ list: r.list - 1, list_hash: hashOf(s.versions.at(-1)!) })),
		422
	);
	vector(
		'list: the record has a wrap for the recipient that the version removes',
		twoKeys,
		withRecord((r) => ({ wraps: [...r.wraps, [D2.id, wrapBytes(r.key_id, D2.id)]] })),
		422
	);
	vector(
		'list: a recipient has no wrap in the record',
		twoKeys,
		withRecord((r) => ({ wraps: r.wraps.slice(1) })),
		422
	);
	vector(
		'list: the record has another `prev`',
		twoKeys,
		withRecord((r) => ({ prev: r.check })),
		422
	);
	vector(
		'list: the version does not parse',
		one,
		(s) => {
			const request = listRequest(ask(s));
			return { ...request, body: { ...request.body, version: badText(request.body.version) } };
		},
		422
	);
	vector(
		'list: not the next and nothing approved: the 409 is first',
		two,
		(s) => listRequest({ ...addParts({ ...one, now: s.now }, D1, D3), approval: null }),
		409
	);
	vector(
		'list: not the next and of another person: the 409 is first',
		two,
		(s) => {
			const p = addParts({ ...one, now: s.now }, D1, D3);
			return listRequest({ ...p, version: { ...p.version, user: 'another' } });
		},
		409
	);
	vector(
		'list: a record that the code signed and a record that is not `removal`: the 403 is first',
		twoKeys,
		withRecord(() => ({ by: C.id, why: 'age' })),
		403
	);
	vector(
		'list: no wrap for the new device and a nonce that fails: the 409 is first',
		one,
		list((s) => {
			const p = ask(s);
			return { ...p, wraps: [], version: { ...p.version, nonce: 'not a nonce' } };
		}),
		409
	);
}

function userVectors(vector: AddVector, { one, two, twoKeys, removed }: States): void {
	const key = (edit: (r: KeyRecord, s: StateJson) => Partial<KeyRecord>, by = D1) => {
		return (s: StateJson) => {
			const record = recordFor(s, by, 'cannot', newestKey(s), newestVersion(s));
			return userRequest({ ...record, ...edit(record, s) });
		};
	};
	vector('user: a device makes the next key for `cannot`', two, key(none, D2), 200);
	vector(
		'user: the record is not the next',
		two,
		key((r) => ({ n: r.n + 1 })),
		409
	);
	vector(
		'user: the record is the first again',
		one,
		(s) => userRequest(recordFor({ ...s, records: [] }, D1, 'first', null, newestVersion(s))),
		409
	);
	vector(
		'user: the list version of the record is not the newest',
		two,
		key((_, s) => ({ list: 1, list_hash: hashOf(s.versions[0]!) })),
		409
	);
	vector('user: the code signed the record', two, key(none, C), 403);
	vector('user: a device that was removed signed the record', removed, key(none, D2), 403);
	vector(
		'user: the signature fails',
		two,
		(s) => userRequest(recordFor(s, D1, 'age', newestKey(s), newestVersion(s)), signature(D2.id)),
		403
	);
	vector('user: the person has no list', NOTHING, (s) => userRequest(firstParts(s).record), 403);
	vector(
		'user: another hash of the list',
		two,
		key((r) => ({ list_hash: r.check })),
		422
	);
	vector(
		'user: another `prev`',
		two,
		key((r) => ({ prev: r.check })),
		422
	);
	vector(
		'user: `from` is the key id of no record',
		two,
		key((r) => ({ from: keyId(7), link: linkBytes(r.key_id, keyId(7)) })),
		422
	);
	vector(
		'user: no `from` in a record after the first',
		two,
		key(() => ({ from: null, link: null })),
		422
	);
	vector(
		'user: a `from` and no link',
		two,
		key(() => ({ link: null })),
		422
	);
	vector(
		'user: the key id of a record that the server has',
		two,
		key(() => ({ key_id: keyId(1) })),
		422
	);
	vector(
		'user: the check of a record that the server has',
		two,
		key(() => ({ check: check(1) })),
		422
	);
	vector(
		'user: the nonce fails',
		two,
		key(() => ({ nonce: 'not a nonce' })),
		422
	);
	vector(
		'user: the nonce is older than five minutes',
		twoKeys,
		key((_, s) => ({ nonce: old(s) })),
		422
	);
	vector(
		'user: the time is more than five minutes before the time of the nonce',
		twoKeys,
		key((r) => ({ time: r.time - NONCE_SECONDS - 1 })),
		422
	);
	vector(
		'user: the time is after the clock of the server',
		two,
		key((r) => ({ time: r.time + 1 })),
		422
	);
	vector(
		'user: a recipient has no wrap',
		two,
		key((r) => ({ wraps: r.wraps.slice(0, -1) })),
		422
	);
	vector(
		'user: a wrap for a recipient that the list does not have',
		two,
		key((r) => ({ wraps: [...r.wraps, [D3.id, wrapBytes(r.key_id, D3.id)]] })),
		422
	);
	vector(
		'user: the wraps are not in the order of the list',
		two,
		key((r) => ({ wraps: [...r.wraps].reverse() })),
		422
	);
	vector(
		'user: a `removal` record with no version',
		two,
		key(() => ({ why: 'removal' })),
		422
	);
	vector(
		'user: the record says `first`',
		two,
		key(() => ({ why: 'first' })),
		422
	);
	vector(
		'user: the record is of another person',
		two,
		key(() => ({ user: 'another' })),
		422
	);
	vector(
		'user: the record does not parse',
		two,
		(s) => {
			const request = keyRequest(s, D1, 'age');
			return { ...request, body: { ...request.body, bytes: badText(request.body.bytes) } };
		},
		422
	);
	vector(
		'user: not the next and signed by the code: the 409 is first',
		two,
		key((r) => ({ n: r.n + 1 }), C),
		409
	);
	vector(
		'user: signed by the code and an old list version: the 403 is first',
		two,
		key((_, s) => ({ list: 1, list_hash: hashOf(s.versions[0]!) }), C),
		403
	);
	vector(
		'user: an old list version and another `prev`: the 409 is first',
		two,
		key((r, s) => ({ list: 1, list_hash: hashOf(s.versions[0]!), prev: r.check })),
		409
	);
}

function wrapVectors(vector: AddVector, { two, twoKeys, removed }: States): void {
	const wrap = (edit: (a: Add, s: StateJson) => Partial<Add>, by = D2, to = P) => {
		return (s: StateJson) => {
			const add = addFor(s, by, 'wrap', keyId(1), to.id);
			return addRequest({ ...add, bytes: other(add.bytes), ...edit(add, s) });
		};
	};
	const wrapped = (s: StateJson): Add => {
		const add = addFor(s, D2, 'wrap', keyId(1), P.id);
		return { ...add, bytes: other(add.bytes) };
	};
	vector('wrap: a device adds a wrap with its own bytes', two, wrap(none), 200);
	vector(
		'wrap: the server has those bytes in the record, and the nonce and the signature fail',
		two,
		(s) => {
			const add = { ...addFor(s, D2, 'wrap', keyId(1), P.id), nonce: 'not a nonce' };
			return addRequest(add, { sig: signature(C.id) });
		},
		200
	);
	vector(
		'wrap: the server has those bytes from the version that added the device',
		two,
		(s) => addRequest(addFor(s, D2, 'wrap', keyId(1), D2.id)),
		200
	);
	vector('wrap: the code signed it', two, wrap(none, C), 403);
	vector('wrap: a device that was removed signed it', removed, wrap(none), 403);
	vector(
		'wrap: the signature fails',
		two,
		(s) => addRequest(wrapped(s), { sig: signature(D1.id) }),
		403
	);
	vector(
		'wrap: a fifth from one device for one place',
		placed(two, 'wrap', keyId(1), P.id, D2, 4),
		wrap(none),
		409
	);
	vector(
		'wrap: a fourth from one device, and four from another',
		placed(placed(two, 'wrap', keyId(1), P.id, D2, 3), 'wrap', keyId(1), P.id, D1, 4),
		wrap(none),
		200
	);
	vector(
		'wrap: three from the maker of the key: the wrap in its record does not count',
		placed(two, 'wrap', keyId(1), P.id, D1, 3),
		wrap(none, D1),
		200
	);
	vector(
		'wrap: the ids of the path are not those of the signed bytes',
		two,
		(s) => addRequest(wrapped(s), { path: [keyId(1), C.id] }),
		422
	);
	vector(
		'wrap: the key has no record',
		two,
		wrap(() => ({ key: keyId(7) })),
		422
	);
	vector('wrap: the recipient is not in the newest version', removed, wrap(none, D1, D2), 422);
	vector(
		'wrap: the nonce fails',
		two,
		wrap(() => ({ nonce: 'not a nonce' })),
		422
	);
	vector(
		'wrap: the nonce is older than five minutes',
		twoKeys,
		wrap((_, s) => ({ nonce: old(s) })),
		422
	);
	vector(
		'wrap: the signed bytes are of another person',
		two,
		wrap(() => ({ user: 'another' })),
		422
	);
	vector(
		'wrap: the signed bytes are a link',
		twoKeys,
		(s) => ({ ...addRequest(addFor(s, D1, 'link', keyId(2), keyId(1))), kind: 'wrap' }),
		422
	);
	vector(
		'wrap: the signed bytes do not parse',
		two,
		(s) => {
			const request = wrap(none)(s);
			return { ...request, body: { ...request.body, signed: badText(request.body.signed) } };
		},
		422
	);
	vector(
		'wrap: a fifth that the code signed: the 403 is first',
		placed(two, 'wrap', keyId(1), P.id, C, 4),
		wrap(none, C),
		403
	);
	vector(
		'wrap: a fifth with a nonce that fails: the 409 is first',
		placed(two, 'wrap', keyId(1), P.id, D2, 4),
		wrap(() => ({ nonce: 'not a nonce' })),
		409
	);
}

function linkVectors(vector: AddVector, { twoKeys }: States): void {
	const link = (edit: (a: Add, s: StateJson) => Partial<Add>, by = D1) => {
		return (s: StateJson) => {
			const add = addFor(s, by, 'link', keyId(2), keyId(1));
			return addRequest({ ...add, bytes: other(add.bytes), ...edit(add, s) });
		};
	};
	const linked = (s: StateJson): Add => {
		const add = addFor(s, D1, 'link', keyId(2), keyId(1));
		return { ...add, bytes: other(add.bytes) };
	};
	vector('link: a device adds a link with its own bytes', twoKeys, link(none), 200);
	vector(
		'link: the server has those bytes in the record, and the nonce fails',
		twoKeys,
		(s) => addRequest({ ...addFor(s, D1, 'link', keyId(2), keyId(1)), nonce: 'not a nonce' }),
		200
	);
	vector('link: the code signed it', twoKeys, link(none, C), 403);
	vector(
		'link: the signature fails',
		twoKeys,
		(s) => addRequest(linked(s), { sig: signature(D2.id) }),
		403
	);
	vector(
		'link: a fifth from one device for one place',
		placed(twoKeys, 'link', keyId(2), keyId(1), D1, 4),
		link(none),
		409
	);
	vector(
		'link: the ids of the path are not those of the signed bytes',
		twoKeys,
		(s) => addRequest(linked(s), { path: [keyId(1), keyId(2)] }),
		422
	);
	vector(
		'link: the newer key has no record',
		twoKeys,
		link(() => ({ key: keyId(7) })),
		422
	);
	vector(
		'link: the older key has no record',
		twoKeys,
		link(() => ({ to: keyId(7) })),
		422
	);
	vector(
		'link: from an older key to a newer one, which has a later list version',
		twoKeys,
		link(() => ({ key: keyId(1), to: keyId(2) })),
		422
	);
	vector(
		'link: from a key to itself',
		twoKeys,
		link(() => ({ to: keyId(2) })),
		422
	);
	vector(
		'link: the nonce fails',
		twoKeys,
		link(() => ({ nonce: 'not a nonce' })),
		422
	);
	vector(
		'link: the signed bytes are a wrap',
		twoKeys,
		(s) => ({ ...addRequest(addFor(s, D1, 'wrap', keyId(2), P.id)), kind: 'link' }),
		422
	);
	vector(
		'link: a fifth with other ids in the path: the 409 is first',
		placed(twoKeys, 'link', keyId(2), keyId(1), D1, 4),
		(s) => ({ ...link(none)(s), path: [keyId(1), keyId(2)] }) as RequestJson,
		409
	);
}

function byHand(): RequestVector[] {
	const out: RequestVector[] = [];
	const vector: AddVector = (why, s, build, answer, now = clock(s, false)) => {
		const state = { ...s, now };
		out.push({ why, state, request: build(state), answer });
	};
	const from = states();
	for (const add of [firstVectors, listVectors, userVectors, wrapVectors, linkVectors]) {
		add(vector, from);
	}
	return out;
}

function versions(): VersionVector[] {
	const out: VersionVector[] = [];
	const state = (before: string[]): StateJson => ({ ...NOTHING, versions: before, now: 0 });
	interface Case {
		why: string;
		before: string[];
		version: Version;
		sig?: string;
		approval: By | null;
		answer: Status;
	}
	const add = (c: Case): string => {
		const bytes = versionText(c.version);
		out.push({
			why: c.why,
			user: USER,
			before: c.before,
			version: bytes,
			sig: c.sig ?? signature(c.version.by),
			approval: c.approval,
			answer: c.answer
		});
		return bytes;
	};
	const next = (before: string[], by: Recipient, recipients: Recipient[], passkeys: Passkey[]) =>
		versionFor(state(before), by, recipients, passkeys);
	const byPasskey: By = { by: PK.id };

	const v1 = add({
		why: 'valid: version 1, with a device, a passkey recipient and the code',
		before: [],
		version: next([], D1, [D1, P, C], [PK]),
		approval: byPasskey,
		answer: 200
	});
	add({
		why: 'valid: version 1 with no passkey recipient',
		before: [],
		version: next([], D1, [D1, C], [PK]),
		approval: byPasskey,
		answer: 200
	});
	const v2 = add({
		why: 'valid: a device adds a device, and a passkey approves',
		before: [v1],
		version: next([v1], D1, [D1, P, C, D2], [PK]),
		approval: byPasskey,
		answer: 200
	});
	add({
		why: 'valid: the key of the code signs and approves a version that adds a device',
		before: [v1],
		version: next([v1], C, [D1, P, C, D2], [PK]),
		approval: { by: C.id },
		answer: 200
	});
	add({
		why: 'valid: the key of a passkey recipient signs and approves a version that adds a device',
		before: [v1],
		version: next([v1], P, [D1, P, C, D2], [PK]),
		approval: { by: P.id },
		answer: 200
	});
	add({
		why: 'valid: a device adds a device, and the key of the code approves',
		before: [v1],
		version: next([v1], D1, [D1, P, C, D2], [PK]),
		approval: { by: C.id },
		answer: 200
	});
	const v3 = add({
		why: 'valid: a device removes a device, with no approval',
		before: [v1, v2],
		version: next([v1, v2], D1, [D1, P, C], [PK]),
		approval: null,
		answer: 200
	});
	add({
		why: 'valid: a device removes a device and keeps the order of the others free',
		before: [v1, v2],
		version: next([v1, v2], D2, [C, D2, P], [PK]),
		approval: null,
		answer: 200
	});
	const withSecond = add({
		why: 'valid: a device adds a passkey and its recipient',
		before: [v1],
		version: next([v1], D1, [D1, P, C, P2], [PK, PK2]),
		approval: byPasskey,
		answer: 200
	});
	add({
		why: 'valid: a device adds a passkey that is no recipient',
		before: [v1],
		version: next([v1], D1, [D1, P, C], [PK, PK2]),
		approval: byPasskey,
		answer: 200
	});
	add({
		why: 'valid: a device removes a passkey and its recipient, and another passkey approves',
		before: [v1, withSecond],
		version: next([v1, withSecond], D1, [D1, C, P2], [PK2]),
		approval: { by: PK2.id },
		answer: 200
	});
	add({
		why: 'valid: a device removes a passkey recipient and keeps the passkey, and the passkey approves',
		before: [v1],
		version: next([v1], D1, [D1, C], [PK]),
		approval: byPasskey,
		answer: 200
	});
	add({
		why: 'valid: a new code replaces the old one',
		before: [v1],
		version: next([v1], D1, [D1, P, C2], [PK]),
		approval: byPasskey,
		answer: 200
	});

	add({
		why: 'valid: a version that changes nothing, with no approval',
		before: [v1],
		version: next([v1], D1, [D1, P, C], [PK]),
		approval: null,
		answer: 200
	});

	const adds = next([v1], D1, [D1, P, C, D2], [PK]);
	const invalid = (why: string, version: Version, more: Partial<Case> = {}) =>
		add({ why, before: [v1], version, approval: byPasskey, answer: 422, ...more });
	invalid('user: the version is of another person', { ...adds, user: 'another' });
	invalid('number: the version is not the next number', { ...adds, version: 3 }, { answer: 409 });
	invalid(
		'number: version 1 again',
		{ ...next([], D1, [D1, P, C], [PK]), prev: hashOf(v1) },
		{ answer: 409 }
	);
	invalid('prev: a wrong `prev`', { ...adds, prev: hashOf('another version') });
	invalid('prev: no `prev` after version 1', { ...adds, prev: null });
	invalid('signer: `by` is no recipient of the version before', { ...adds, by: D2.id });
	invalid('signer: version 1 is signed by the code', next([], C, [D1, P, C], [PK]), {
		before: []
	});
	invalid('signature: the signature fails', adds, { sig: signature(D2.id) });
	invalid('id: an id that is not the hash of its keys', {
		...adds,
		recipients: [D1, P, C, { ...D2, id: D3.id }]
	});
	invalid('twice: an id twice', { ...adds, recipients: [D1, P, C, D2, D2] });
	const sameKey = recipient('device 3', 'device', { x25519: unb64u(D2.x25519)! });
	invalid('twice: an X25519 key twice', { ...adds, recipients: [D1, P, C, D2, sameKey] });
	invalid('twice: a passkey twice', { ...adds, passkeys: [PK, PK] });
	for (const point of LOW_ORDER) {
		const low = recipient('device 2', 'device', { x25519: toLittleEndian(point) });
		invalid(`low order: an X25519 key that is the low-order point ${hex(toLittleEndian(point))}`, {
			...adds,
			recipients: [D1, P, C, low]
		});
	}
	invalid('back: an id that comes back', next([v1, v2, v3], D1, [D1, P, C, D2], [PK]), {
		before: [v1, v2, v3]
	});
	invalid('code: no code', next([v1], D1, [D1, P], [PK]));
	invalid('code: two codes', next([v1], D1, [D1, P, C, C2], [PK]));
	invalid('changed: an entry that it keeps has another label', {
		...adds,
		recipients: [{ ...D1, label: 'Another label' }, P, C, D2]
	});
	invalid('changed: a passkey that it keeps has another key', {
		...adds,
		passkeys: [{ ...PK, key: PK2.key }]
	});
	invalid('device: no device', next([v1], D1, [P, C], [PK]), { approval: null });
	invalid('unapproved: something added with no approval', adds, { approval: null });
	invalid(
		'unapproved: a passkey recipient removed with no approval',
		next([v1], D1, [D1, C], [PK]),
		{
			approval: null
		}
	);
	invalid(
		'unapproved: a passkey removed with no approval',
		next([v1, withSecond], D1, [D1, P, C, P2], [PK]),
		{ before: [v1, withSecond], approval: null }
	);
	invalid('unapproved: the code replaced with no approval', next([v1], D1, [D1, P, C2], [PK]), {
		approval: null
	});
	invalid('approval: by a device', adds, { approval: { by: D1.id } });
	invalid(
		'approval: by a device, on a version that needs no approval',
		next([v1, v2], D1, [D1, P, C], [PK]),
		{ before: [v1, v2], approval: { by: D2.id } }
	);
	invalid('approval: by a passkey that the version adds', next([v1], D1, [D1, P, C], [PK, PK2]), {
		approval: { by: PK2.id }
	});
	const orphan = add({
		why: 'valid: a device removes a passkey and keeps its recipient',
		before: [v1, withSecond],
		version: next([v1, withSecond], D1, [D1, P, C, P2], [PK]),
		approval: byPasskey,
		answer: 200
	});
	invalid(
		'approval: by the key of a passkey recipient whose passkey is not in `passkeys`',
		next([v1, withSecond, orphan], D1, [D1, P, C, P2, D2], [PK]),
		{ before: [v1, withSecond, orphan], approval: { by: P2.id } }
	);
	invalid('approval: version 1 by a passkey that is not in it', next([], D1, [D1, P, C], [PK]), {
		before: [],
		approval: { by: PK2.id }
	});
	invalid('label: a label of 65 bytes', {
		...adds,
		recipients: [D1, P, C, recipient('device 2', 'device', { label: 'é'.repeat(32) + 'a' })]
	});
	const many = Array.from({ length: 62 }, (_, i) => recipient(`device ${i + 10}`, 'device'));
	add({
		why: 'valid: 64 recipients and a label of 64 bytes',
		before: [v1],
		version: next(
			[v1],
			D1,
			[D1, P, C, ...many.slice(0, 60), recipient('device 2', 'device', { label: 'é'.repeat(32) })],
			[PK]
		),
		approval: byPasskey,
		answer: 200
	});
	invalid('recipients: 65 recipients', next([v1], D1, [D1, P, C, ...many], [PK]));
	const keys = Array.from({ length: 32 }, (_, i) => passkey(`passkey ${i + 10}`));
	add({
		why: 'valid: 32 passkeys',
		before: [v1],
		version: next([v1], D1, [D1, P, C], [PK, ...keys.slice(0, 31)]),
		approval: byPasskey,
		answer: 200
	});
	invalid('passkeys: 33 passkeys', next([v1], D1, [D1, P, C], [PK, ...keys]));
	invalid('no passkey: no passkey', next([v1], D1, [D1, C], []));
	return out;
}

interface Encoding {
	why: string;
	of: 'base64url' | 'version' | 'record' | 'add';
	text: string;
	encodes: string | null;
}

function encoding(): Encoding[] {
	const out: Encoding[] = [];
	const state = at(NOTHING);
	const first = firstRequest(firstParts(state)).body;
	const add = addText(addFor(state, D1, 'wrap', keyId(1), P.id));
	const good = (of: Encoding['of'], t: string, why: string) =>
		out.push({ why, of, text: t, encodes: t });
	const refused = (of: Encoding['of'], t: string, why: string) =>
		out.push({ why, of, text: t, encodes: null });
	const change = (t: string, from: string, to: string) => {
		if (!t.includes(from)) throw new Error(`no ${from} in the text`);
		return t.replace(from, to);
	};

	for (const [t, bytes] of [
		['', ''],
		['AA', '00'],
		['-_8', 'fbff'],
		['AAEC', '000102']
	] as const) {
		out.push({ why: 'base64url with no padding', of: 'base64url', text: t, encodes: bytes });
	}
	refused('base64url', 'AA==', 'padding');
	refused('base64url', 'A+', 'a character outside the alphabet');
	refused('base64url', 'AB', 'bits that are not zero after the last byte');
	refused('base64url', 'A', 'a length that no bytes have');

	const v = first.version;
	good('version', v, 'a version');
	refused('version', change(v, '"version":1', '"version": 1'), 'a space');
	refused(
		'version',
		change(v, '"version":1,"prev":null', '"prev":null,"version":1'),
		'a field out of order'
	);
	refused('version', change(v, `"${D1.x25519}"`, `"${D1.x25519}="`), 'padding in base64url');
	refused('version', change(v, '"version":1', '"version":01'), 'a number with a leading zero');
	refused(
		'version',
		change(v, 'Firefox on Linux', 'Firefox on \\u004cinux'),
		'an escape in a string'
	);
	refused('version', change(v, '"nonce":"good@0",', ''), 'a field that is missing');
	refused('version', change(v, '"version":1,', '"version":1,"more":1,'), 'a field too many');
	refused(
		'version',
		change(v, '"label":null,"passkey":null', '"label":"a","passkey":null'),
		'a label on the code'
	);
	refused(
		'version',
		change(
			v,
			'"label":"Firefox on Linux","passkey":null',
			`"label":"Firefox on Linux","passkey":"${PK.id}"`
		),
		'a passkey on a device'
	);
	refused('version', change(v, D1.id, D1.id.toUpperCase()), 'an id in upper case');
	refused('version', `${v}\n`, 'a line break after the value');

	const r = first.record.bytes;
	good('record', r, 'a record');
	refused('record', change(r, '"n":1', '"n": 1'), 'a space');
	refused(
		'record',
		change(r, '"n":1,"key_id"', '"key_id"').replace('"check"', '"n":1,"check"'),
		'a field out of order'
	);
	refused('record', change(r, `"${check(1)}"`, `"${check(1)}="`), 'padding in base64url');
	refused('record', change(r, '"n":1', '"n":01'), 'a number with a leading zero');
	refused(
		'record',
		change(r, '"why":"first"', '"why":"later"'),
		'a `why` that is none of the four'
	);
	refused('record', change(r, '"link":null,', ''), 'a field that is missing');

	good('add', add, 'a wrap that a device adds');
	refused('add', change(add, '"kind":"wrap"', '"kind": "wrap"'), 'a space');
	refused('add', change(add, '"kind":"wrap"', '"kind":"link"'), 'a link with the fields of a wrap');
	return out;
}

interface File {
	about: string[];
	encoding: Encoding[];
	versions: VersionVector[];
	requests: RequestVector[];
}

const byJson = <T>(key: (v: T) => string) => {
	return (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
};

let before: string | null = null;
let written = '';
let refused: string[] = [];
let counts = { searched: 0, requests: 0 };

beforeAll(() => {
	const fromSearch = searched();
	const hand = byHand();
	refused = fromSearch.refused;
	const keyed = (v: RequestVector) => `${JSON.stringify(v.state)}\n${JSON.stringify(v.request)}`;
	const requests = [
		...new Map([...fromSearch.vectors, ...hand].map((v) => [keyed(v), v])).values()
	];
	requests.sort(byJson(keyed));
	counts = { searched: fromSearch.vectors.length, requests: requests.length };
	const file: File = { about: ABOUT, encoding: encoding(), versions: versions(), requests };
	written = `${JSON.stringify(file, null, 2)}\n`;
	before = existsSync(FILE) ? readFileSync(FILE, 'utf8') : null;
	if (before !== written) writeFileSync(FILE, written);
}, 120_000);

describe('docs/keys.vectors.json', () => {
	const read = (): File => JSON.parse(readFileSync(FILE, 'utf8')) as File;

	it('has each request of the search with no fault, and the server takes each', () => {
		expect(refused).toEqual([]);
		expect(counts.searched).toBeGreaterThan(100);
		const kinds = new Set(
			read()
				.requests.filter((v) => v.answer === 200)
				.map((v) => v.request.kind)
		);
		expect([...kinds].sort()).toEqual(['first', 'link', 'list', 'user', 'wrap']);
	});

	it('is the file that the run before wrote: a change is a diff to commit', () => {
		expect(before).toBe(written);
	});

	it('gives each encoding vector its answer, and each text that parses encodes to the same bytes', () => {
		const parsers = {
			version: (t: string) => parseVersion(text(t)) !== null,
			record: (t: string) => parseRecord(text(t)) !== null,
			add: (t: string) => parseAdd(text(t)) !== null
		};
		for (const v of read().encoding) {
			if (v.of === 'base64url') {
				const bytes = unb64u(v.text);
				expect(bytes && hex(bytes), v.why).toBe(v.encodes);
				if (bytes) expect(b64u(bytes)).toBe(v.text);
			} else {
				expect(parsers[v.of](v.text), `${v.of}: ${v.why}`).toBe(v.encodes !== null);
				if (v.encodes !== null) expect(v.encodes).toBe(v.text);
			}
		}
		const reasons = read()
			.encoding.filter((v) => v.encodes === null)
			.map((v) => v.why);
		for (const reason of [
			'a space',
			'a field out of order',
			'padding in base64url',
			'a number with a leading zero'
		]) {
			expect(reasons).toContain(reason);
		}
	});

	it('gives each version vector its answer', () => {
		for (const v of read().versions) expect(answerVersion(v), v.why).toBe(v.answer);
	});

	it('has a version that breaks each rule of a valid version, and only that rule', () => {
		const broken = new Map<string, number>();
		for (const v of read().versions) {
			const rulesBroken = rules.broken(rules, candidateOf(v)!);
			const expected = v.why.split(':')[0]!;
			expect(rulesBroken, v.why).toEqual(expected === 'valid' ? [] : [expected]);
			broken.set(expected, (broken.get(expected) ?? 0) + 1);
		}
		expect([...broken.keys()].sort()).toEqual(
			[
				'approval',
				'back',
				'changed',
				'code',
				'device',
				'id',
				'label',
				'low order',
				'no passkey',
				'number',
				'passkeys',
				'prev',
				'recipients',
				'signature',
				'signer',
				'twice',
				'unapproved',
				'user',
				'valid'
			].sort()
		);
		expect(broken.get('valid')).toBeGreaterThanOrEqual(13);
	});

	it('gives each request vector its answer', () => {
		const requests = read().requests;
		for (const v of requests) {
			expect(answerRequest(v.state, v.request), v.why ?? JSON.stringify(v.request)).toBe(v.answer);
		}
		expect(requests).toHaveLength(counts.requests);
	});

	it('has a refused request for each status and each kind', () => {
		const refusedBy = new Set(
			read()
				.requests.filter((v) => v.answer !== 200)
				.map((v) => `${v.request.kind} ${v.answer}`)
		);
		for (const kind of ['first', 'list', 'user', 'wrap', 'link']) {
			for (const status of [403, 409, 422]) expect(refusedBy).toContain(`${kind} ${status}`);
		}
	});
});

describe('an approval and a proof that did not verify', () => {
	const start = at(NOTHING);
	const first = firstParts(start);
	const one = at(stored(apply(start, firstRequest(first))));
	const finishing: StateJson = {
		...one,
		anchors: [...one.anchors, anchorOf(P2)],
		passkeys: [PK, PK2]
	};
	const versionIn = (version: Version, s: StateJson): VersionIn => ({
		listed: listed(versionText(version)),
		signed: true,
		approval: { by: PK.id, verified: true },
		proof: null,
		nonce: s.now
	});

	it('make a version not valid: no vector can say so', () => {
		const adds = addParts(one, D1, D2);
		const candidate = {
			user: USER,
			before: listed(one.versions[0]!),
			gone: [],
			next: listed(versionText(adds.version))!,
			signed: true,
			approval: { by: PK.id, verified: true }
		};
		expect(rules.broken(rules, candidate)).toEqual([]);
		const failed = { ...candidate, approval: { by: PK.id, verified: false } };
		expect(rules.broken(rules, failed)).toEqual(['approval']);
		expect(rules.broken(rules, { ...candidate, signed: false })).toEqual(['signature']);
	});

	it('are refused with the next version', () => {
		const old = versionOf(finishing.versions[0]!);
		const version = versionFor(finishing, D1, [...old.recipients, P2], [PK, PK2]);
		const request = {
			version: { ...versionIn(version, finishing), proof: { by: PK2.id, verified: true } },
			anchors: [anchorOf(P2)],
			wraps: [wrapOf(newestKey(finishing), P2)],
			record: null
		};
		const answer = (change: Partial<VersionIn>) =>
			rules.list(rules, server(finishing), {
				...request,
				version: { ...request.version, ...change }
			});
		expect(answer({})).toBe(200);
		expect(answer({ proof: null })).toBe(200);
		expect(answer({ proof: { by: PK2.id, verified: false } })).toBe(422);
		expect(answer({ approval: { by: PK.id, verified: false } })).toBe(422);
		expect(answer({ signed: false })).toBe(422);
	});

	it('are refused with version 1, which takes a proof by its own passkey', () => {
		const record = recordText(first.record);
		const request = {
			version: versionIn(first.version, start),
			anchors: first.anchors ?? [],
			record: { record: first.record, hash: hashOf(record), signed: true, nonce: start.now }
		};
		const answer = (change: Partial<VersionIn>) =>
			rules.first(rules, server(start), { ...request, version: { ...request.version, ...change } });
		expect(answer({})).toBe(200);
		expect(answer({ proof: { by: PK.id, verified: true } })).toBe(200);
		expect(answer({ proof: { by: PK.id, verified: false } })).toBe(422);
		expect(answer({ proof: { by: PK2.id, verified: true } })).toBe(422);
		expect(answer({ approval: { by: PK.id, verified: false } })).toBe(422);
		expect(
			rules.first(rules, server(start), {
				...request,
				record: { ...request.record, signed: false }
			})
		).toBe(403);
	});
});
