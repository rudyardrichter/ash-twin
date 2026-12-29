import { recordError } from '$lib/report/errors';
import { dropRejection } from '$lib/app/errors';
import { auth, CREDENTIAL_KEY } from '$lib/auth/auth';

import { codeAnchorKey, openAnchor, outputId, passkeyAnchorKey, sealAnchor } from './aead';
import * as api from './api';
import {
	KeysError,
	noAnswer,
	NotOffered,
	type Answer,
	type ApprovalJson,
	type AssertionJson
} from './api';
import { approvalChallenge, verifyAssertion } from './assertion';
import { newCode, readCode, showCode } from './code';
import type { DeviceRecord } from './device';
import {
	b64u,
	cleanLabel,
	concat,
	encodeVersion,
	LABEL,
	parts,
	recipientId,
	sha256,
	sign,
	text,
	unb64u,
	type Bytes,
	type Passkey,
	type Recipient,
	type Trusted,
	type Version
} from './encode';
import type { Answered } from './prf';
import { LINES, type Line, type Outcome } from './lines';
import { approve, output as askOutput } from './prf';
import { rules, type SetupCase } from './rules';
import { keys } from './state.svelte';
import { chain, listedOf, ShowsLess, type Keychain } from './sync';

export { LINES, type Line, type Outcome };

const DONE: Outcome = { step: 'done' };
const CANCELLED: Outcome = { step: 'cancelled' };
const failed = (line: Line): Outcome => ({ step: 'failed', line });

const decoder = new TextDecoder();
const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

function need(value: string): Bytes {
	const bytes = unb64u(value);
	if (!bytes) throw new Error('not base64url');
	return bytes;
}

function lineOf(err: unknown): Outcome {
	if (err instanceof ShowsLess) return failed(LINES.less);
	if (err instanceof Rejected) return failed(LINES.rejected);
	if (err instanceof KeysError && (err.status === 0 || err.status >= 500))
		return failed(LINES.reach);
	if (!(err instanceof KeysError || err instanceof NotOffered)) {
		recordError('an action of the keys failed', err);
	}
	return failed(LINES.failed);
}

export interface Made {
	id: string;
	x25519: CryptoKeyPair;
	ecdsa: CryptoKeyPair;
	publicX25519: string;
	publicEcdsa: string;
}

/** A device's keys aren't extractable. Those of a passkey and of the code go
    into an anchor, so they are. */
export async function makePairs(extractable: boolean): Promise<Made> {
	const x25519 = (await crypto.subtle.generateKey('X25519', extractable, [
		'deriveBits'
	])) as CryptoKeyPair;
	const ecdsa = await crypto.subtle.generateKey(P256, extractable, ['sign', 'verify']);
	const rawX = new Uint8Array(await crypto.subtle.exportKey('raw', x25519.publicKey));
	const rawE = new Uint8Array(await crypto.subtle.exportKey('raw', ecdsa.publicKey));
	return {
		id: await recipientId(rawX, rawE),
		x25519,
		ecdsa,
		publicX25519: b64u(rawX),
		publicEcdsa: b64u(rawE)
	};
}

function recipient(
	made: Made,
	kind: Recipient['kind'],
	label: string | null,
	passkey: string | null
) {
	return { id: made.id, kind, x25519: made.publicX25519, ecdsa: made.publicEcdsa, label, passkey };
}

export async function deviceLabel(): Promise<string> {
	const rows = await auth.sessions.list().catch(() => []);
	return cleanLabel(rows.find((s) => s.current)?.label ?? '') || 'Browser';
}

export function deviceRecord(c: Keychain, made: Made): DeviceRecord {
	return {
		user: c.user,
		id: made.id,
		ids: [...c.formerIds, made.id],
		x25519: made.x25519.privateKey,
		ecdsa: made.ecdsa.privateKey,
		publicX25519: made.publicX25519,
		publicEcdsa: made.publicEcdsa
	};
}

function isSetUp(c: Keychain): boolean {
	return c.device !== null && rules.setUp(rules, c.deviceFacts());
}

async function useDevice(c: Keychain, made: Made): Promise<void> {
	c.device = deviceRecord(c, made);
	await c.saveDevice();
}

function toJson(answered: Answered): AssertionJson {
	return {
		id: answered.id,
		authenticator_data: b64u(answered.assertion.authenticatorData),
		client_data: b64u(answered.assertion.clientData),
		signature: b64u(answered.assertion.signature)
	};
}

interface Sealed {
	anchor: Bytes;
	ref: api.AnchorRef;
}

async function sealFor(
	made: Made,
	key: CryptoKey,
	trusts: Trusted,
	output: string | null
): Promise<Sealed> {
	const pkcs8 = async (k: CryptoKey) =>
		b64u(new Uint8Array(await crypto.subtle.exportKey('pkcs8', k)));
	const plain = {
		x25519: await pkcs8(made.x25519.privateKey),
		ecdsa: await pkcs8(made.ecdsa.privateKey),
		...trusts
	};
	const anchor = await sealAnchor(key, plain, crypto.getRandomValues(new Uint8Array(12)));
	return { anchor, ref: { recipient: made.id, sha256: b64u(await sha256(anchor)), output } };
}

/** The server keeps one anchor for a recipient and refuses other bytes, so a
    second try for the same recipient must send the bytes of its first. */
async function putAnchor(c: Keychain, made: Made, sealed: Sealed): Promise<api.AnchorRef> {
	const { output, sha256: hash } = sealed.ref;
	const nonce = await c.nonce();
	const signed = parts(text(nonce), text(output ?? ''), need(hash));
	await api.putAnchor(made.id, {
		bytes: b64u(sealed.anchor),
		x25519: made.publicX25519,
		ecdsa: made.publicEcdsa,
		output,
		nonce,
		sig: b64u(await sign(made.ecdsa.privateKey, LABEL.anchor, signed))
	});
	return sealed.ref;
}

function credentialHere(): string | null {
	try {
		return localStorage.getItem(CREDENTIAL_KEY);
	} catch {
		return null;
	}
}

async function ownPasskey(answer: Answer): Promise<Passkey | null> {
	const here = credentialHere();
	const known = answer.passkeys.find((p) => p.id === here);
	if (known) return known;
	const rows = await auth.passkeys.list().catch(() => []);
	const last = [...rows].sort((a, b) => (b.last_used_at ?? 0) - (a.last_used_at ?? 0))[0];
	return answer.passkeys.find((p) => p.id === last?.id) ?? null;
}

async function verifies(answered: Answered, passkey: Passkey, versions: readonly Bytes[]) {
	const hashes = await Promise.all(versions.map((v) => sha256(v)));
	const verdict = await verifyAssertion(answered.assertion, {
		origin: location.origin,
		rpId: location.hostname,
		challenge: approvalChallenge(hashes),
		key: need(passkey.key),
		alg: passkey.alg
	});
	return answered.id === passkey.id && verdict === 'verified';
}

/** Nothing is sent before `save`. */
export interface Shown {
	code: string;
	save(): Promise<Outcome>;
}

export async function turnOn(from = chain()): Promise<Shown | null> {
	const c = await from;
	if (!c) return null;
	const code = newCode();
	const device = await makePairs(false);

	const mine = new Set<string>();
	let replace: (() => Promise<Outcome>) | null = null;

	async function save(c: Keychain): Promise<Outcome> {
		// After an earlier try got no answer, the read finds its version or sends it again.
		if (await c.db.get('sent')) await c.read();
		if (isSetUp(c)) {
			const listed = c.newest?.version.recipients.find((r) => r.kind === 'code');
			if (listed && mine.has(listed.id)) return DONE;
			// Another frame's try turned encryption on, with a code that this frame
			// didn't show.
			replace ??= codeSaver(c, code);
			return replace();
		}
		const answer = await c.state();
		c.take(answer);
		if (answer.head) return failed(LINES.alreadyOn);
		const passkey = await ownPasskey(answer);
		if (!passkey) return failed(LINES.rejected);
		// Each try requires new recipients, since an anchor contains the version and
		// the key of its own try.
		const [codePairs, passkeyPairs] = [await makePairs(true), await makePairs(true)];
		mine.add(codePairs.id);
		const nonce = await c.nonce();
		const base = {
			user: c.user,
			version: 1,
			prev: null,
			nonce,
			by: device.id,
			passkeys: [passkey]
		};
		const me = recipient(device, 'device', await deviceLabel(), null);
		const theCode = recipient(codePairs, 'code', null, null);
		const opener = recipient(passkeyPairs, 'passkey', null, passkey.id);
		const withPasskey = encodeVersion({ ...base, recipients: [me, opener, theCode] });
		const without = encodeVersion({ ...base, recipients: [me, theCode] });
		const answered = await approve([withPasskey, without], [passkey.id]);
		if (!answered) return CANCELLED;
		if (!(await verifies(answered, passkey, [withPasskey, without]))) return failed(LINES.rejected);
		const bytes = answered.output ? withPasskey : without;
		const listed = await listedOf(bytes);
		if (!listed) return failed(LINES.failed);

		await useDevice(c, device);
		let lost = false;
		const undo = async () => {
			await c.dropDevice();
			await c.dropOrphans();
		};
		try {
			const made = await c.makeRecord('first', null, listed, nonce);
			const trusts = { list: 1, list_hash: listed.hash, key_id: made.id, check: made.check };
			const sealed = await sealFor(codePairs, await codeAnchorKey(code), trusts, null);
			const anchors = [await putAnchor(c, codePairs, sealed)];
			if (answered.output) {
				const key = await passkeyAnchorKey(answered.output);
				const id = await outputId(answered.output);
				anchors.unshift(
					await putAnchor(c, passkeyPairs, await sealFor(passkeyPairs, key, trusts, id))
				);
			}
			const body: api.FirstBody = {
				version: decoder.decode(bytes),
				sig: b64u(await sign(device.ecdsa.privateKey, LABEL.list, bytes)),
				approval: { assertion: toJson(answered) },
				anchors,
				record: { bytes: made.bytes, sig: made.sig }
			};
			const out = await c.send('first', body, listed.hash).catch((err: unknown) => {
				lost = noAnswer(err);
				throw err;
			});
			if (out === 'conflict') {
				await undo();
				return failed(LINES.alreadyOn);
			}
		} catch (err) {
			// A request with no answer keeps what it made, for the next read.
			if (!lost) await undo();
			return lineOf(err);
		}
		await c.read();
		return DONE;
	}

	return { code: showCode(code), save: () => save(c).catch(lineOf) };
}

async function importAnchorKeys(plain: { x25519: string; ecdsa: string }) {
	const x = need(plain.x25519);
	const e = need(plain.ecdsa);
	const jwkX = await crypto.subtle.exportKey(
		'jwk',
		await crypto.subtle.importKey('pkcs8', x, 'X25519', true, ['deriveBits'])
	);
	const jwkE = await crypto.subtle.exportKey(
		'jwk',
		await crypto.subtle.importKey('pkcs8', e, P256, true, ['sign'])
	);
	const rawX = need(jwkX.x ?? '');
	const rawE = concat(Uint8Array.of(4), need(jwkE.x ?? ''), need(jwkE.y ?? ''));
	return {
		id: await recipientId(rawX, rawE),
		x25519: await crypto.subtle.importKey('pkcs8', x, 'X25519', false, ['deriveBits']),
		ecdsa: await crypto.subtle.importKey('pkcs8', e, P256, false, ['sign'])
	};
}

type Secret = { kind: 'passkey'; output: Bytes } | { kind: 'code'; code: Bytes };

/** On a device with no list, the versions are only in memory; the caller should store them
    or drop them. */
export async function takeList(
	c: Keychain,
	answer: Answer,
	trusted: Trusted,
	fresh: boolean
): Promise<SetupCase | null> {
	if (c.versions.length === 0) {
		const first = answer.versions.find((v) => v.version === trusted.list);
		const bytes = first && unb64u(first.bytes);
		const listed = bytes && (await listedOf(bytes));
		if (!bytes || listed?.hash !== trusted.list_hash) return null;
		c.adopt(listed, bytes);
	}
	if (!(await c.verifyVersions(answer.versions, !fresh))) return null;
	const which = rules.setupCase(rules, c.deviceFacts(), trusted);
	if (which === 'refuse') return which;
	if (!(await c.verifyRecords(answer.records))) return null;
	await c.resign();
	const rooted = which === 'root' && c.recordOf(trusted.key_id)?.check === trusted.check;
	return rooted ? 'root' : 'no root';
}

async function openWith(secret: Secret, answer: Answer) {
	if (secret.kind === 'passkey') {
		const id = await outputId(secret.output);
		const anchor = answer.anchors.find((a) => a.output === id);
		const bytes = anchor && unb64u(anchor.bytes);
		return bytes ? openAnchor(await passkeyAnchorKey(secret.output), bytes) : null;
	}
	const key = await codeAnchorKey(secret.code);
	for (const anchor of answer.anchors.filter((a) => a.output === null)) {
		const bytes = unb64u(anchor.bytes);
		const plain = bytes && (await openAnchor(key, bytes));
		if (plain) return plain;
	}
	return null;
}

async function setUpFrom(c: Keychain, secret: Secret): Promise<Outcome> {
	const wrong = secret.kind === 'code' ? LINES.codeWrong : LINES.passkey;
	const noKey = secret.kind === 'code' ? LINES.codeNoKey : LINES.passkey;
	// After a setup got no answer, the read finds its version or sends it again.
	// While it can't, a second setup would drop the device of the first.
	if (await c.db.get('sent')) await c.read();
	if (isSetUp(c)) return DONE;
	if (await c.db.get('sent')) return failed(LINES.reach);
	if (c.less) return failed(LINES.less);
	const was = { fresh: c.versions.length === 0, root: c.root };
	const { fresh } = was;
	// A try rewraps each key that the device had for its new id; a setup that fails
	// puts each back.
	const had = new Map(c.userKeys);
	// One device for every try, so a key that an earlier try stored is under its wrap.
	const device = await makePairs(false);
	let lost = false;

	async function once(): Promise<Outcome | null> {
		const answer = c.versions.length === 0 ? await api.readState(0, 0) : await c.state();
		c.take(answer);
		const plain = await openWith(secret, answer);
		if (!plain) return failed(wrong);
		const anchor = await importAnchorKeys(plain);

		const which = await takeList(c, answer, plain, fresh);
		if (which === null) return failed(noKey);
		if (which === 'refuse') return failed(LINES.neither);
		const newest = c.newest;
		const entry = newest?.version.recipients.some((r) => r.id === anchor.id && r.kind !== 'device');
		if (!newest || !entry) return failed(noKey);

		c.device = deviceRecord(c, device);
		c.root = which === 'root' ? { key: plain.key_id, list: plain.list } : null;
		const opener = { id: anchor.id, x25519: anchor.x25519 };
		await c.gather(answer, [opener]);
		const wraps = rules.setupWraps(rules, c.deviceFacts()).flatMap((key) => {
			const stored = c.userKeys.get(key);
			return stored?.to === device.id ? [{ key, to: device.id, bytes: stored.wrap }] : [];
		});
		if (wraps.length === 0) return failed(noKey);

		const nonce = await c.nonce();
		const me = recipient(device, 'device', await deviceLabel(), null);
		const version: Version = {
			...newest.version,
			version: newest.version.version + 1,
			prev: newest.hash,
			nonce,
			by: anchor.id,
			recipients: [...newest.version.recipients, me]
		};
		const bytes = encodeVersion(version);
		const hash = await sha256(bytes);
		const body: api.ListBody = {
			version: decoder.decode(bytes),
			sig: b64u(await sign(anchor.ecdsa, LABEL.list, bytes)),
			approval: { by: anchor.id, sig: b64u(await sign(anchor.ecdsa, LABEL.approve, hash)) },
			proof: null,
			anchors: [],
			wraps,
			record: null
		};
		await c.saveDevice();
		if (c.root) await c.db.put('root', c.root);
		else await c.db.drop('root');
		// A device with no list only stores the trusted version after its device, and a
		// setup that fails drops both.
		if (fresh) await c.saveList();
		const out = await c.send('list', body, b64u(hash), was).catch((err: unknown) => {
			lost = noAnswer(err);
			throw err;
		});
		if (out === 'conflict') return null;
		// A record that came since this setup read the series has a wrap for the
		// anchor, and none for this device.
		await c.read([opener]).catch(dropRejection('the next read opens what this one did not'));
		return DONE;
	}

	async function undo(): Promise<void> {
		await c.undoSetup(was, had, device.id);
	}

	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const out = await once();
			if (out?.step === 'done') return out;
			if (out) {
				await undo();
				return out;
			}
		}
		await undo();
		return failed(LINES.reach);
	} catch (err) {
		// A request with no answer keeps what it made, for the next read.
		if (!lost) await undo();
		throw err;
	}
}

export async function setUpFromPasskey(prf: Bytes, from = chain()): Promise<Outcome> {
	const c = await from;
	if (!c) return failed(LINES.failed);
	return setUpFrom(c, { kind: 'passkey', output: prf }).catch(lineOf);
}

export async function setUpWithPasskey(allow: readonly string[], from = chain()): Promise<Outcome> {
	const answered = await askOutput(allow).catch(() => null);
	if (!answered) return CANCELLED;
	if (!answered.output) return failed(LINES.passkey);
	return setUpFromPasskey(answered.output, from);
}

export async function setUpFromCode(typed: string, from = chain()): Promise<Outcome> {
	const c = await from;
	const code = readCode(typed);
	if (!c) return failed(LINES.failed);
	if (!code) return failed(LINES.codeWrong);
	return setUpFrom(c, { kind: 'code', code }).catch(lineOf);
}

/** A passkey that the account deleted is left out, unless all are; with an empty list, the
    prompt offers every passkey of the site. */
export function approvers(c: Keychain, answer: Answer, but: string | null = null): string[] {
	const listed = (c.newest?.version.passkeys ?? []).map((p) => p.id).filter((id) => id !== but);
	const has = listed.filter((id) => answer.passkeys.some((p) => p.id === id));
	return has.length > 0 ? has : listed;
}

export class Rejected extends Error {}

export function byPasskey(c: Keychain, allow: readonly string[]) {
	return async (version: Bytes): Promise<ApprovalJson | null> => {
		const answered = await approve([version], allow);
		if (!answered) return null;
		const passkey = c.newest?.version.passkeys.find((p) => p.id === answered.id);
		if (!passkey || !(await verifies(answered, passkey, [version]))) throw new Rejected();
		return { assertion: toJson(answered) };
	};
}

async function settle(
	c: Keychain,
	change: () => Promise<'taken' | 'conflict' | 'cancelled'>
): Promise<Outcome> {
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const out = await change();
			if (out === 'cancelled') return CANCELLED;
			await c.read();
			if (out === 'taken') return DONE;
		}
		return failed(LINES.reach);
	} catch (err) {
		return lineOf(err);
	}
}

export async function removeDevices(ids: readonly string[], from = chain()): Promise<Outcome> {
	const c = await from;
	if (!c) return failed(LINES.failed);
	return settle(c, () => c.removal(ids, [], () => Promise.resolve(null)));
}

export async function removePasskey(id: string, from = chain()): Promise<Outcome> {
	const c = await from;
	if (!c) return failed(LINES.failed);
	return settle(c, async () => {
		const answer = await c.state();
		c.take(answer);
		return c.removal([], [id], byPasskey(c, approvers(c, answer)));
	});
}

function trustsNow(c: Keychain): Trusted | null {
	const newest = c.newest;
	const key = rules.encrypts(rules, c.deviceFacts());
	const record = key === null ? undefined : c.recordOf(key);
	if (!newest || key === null || !record) return null;
	return { list: newest.version.version, list_hash: newest.hash, key_id: key, check: record.check };
}

/** The old code works until the list has the new one. Each call is one try of one
    frame. */
function codeSaver(c: Keychain, code: Bytes): () => Promise<Outcome> {
	const mine = new Set<string>();

	return async () => {
		const saved = () => c.newest?.version.recipients.some((r) => mine.has(r.id)) ?? false;
		try {
			await c.read();
			if (saved()) return DONE;
			if (c.less) return failed(LINES.less);
			const trusts = trustsNow(c);
			if (!trusts) return failed(c.reached ? LINES.notSaved : LINES.reach);
			const answer = await c.state();
			c.take(answer);
			// Each try requires new recipients, since an anchor contains the version and
			// the key of its own try.
			const pairs = await makePairs(true);
			mine.add(pairs.id);
			const sealed = await sealFor(pairs, await codeAnchorKey(code), trusts, null);
			const anchor = await putAnchor(c, pairs, sealed);
			const out = await c.change(
				(base) => ({
					passkeys: base.passkeys,
					recipients: [
						...base.recipients.filter((r) => r.kind !== 'code'),
						recipient(pairs, 'code', null, null)
					]
				}),
				{ anchors: [anchor], on: trusts.list_hash, approval: byPasskey(c, approvers(c, answer)) }
			);
			if (out === 'cancelled') return CANCELLED;
		} catch (err) {
			if (!(err instanceof KeysError)) throw err;
		}
		// After any response but a 200, the list says which code works.
		await c.read();
		if (saved()) return DONE;
		// The frame says that the old code works or that the server can't be reached, so no
		// later read may send this try again.
		await c.abandon();
		return failed(c.reached ? LINES.notSaved : LINES.reach);
	};
}

export async function newRecoveryCode(from = chain()): Promise<Shown | null> {
	const c = await from;
	if (!c) return null;
	const code = newCode();
	const save = codeSaver(c, code);
	return { code: showCode(code), save: () => save().catch(lineOf) };
}

export interface Finishing {
	/** `FINISH_MS` after the passkey answered. After this the row starts again. */
	expires: number;
	confirm(by: { kind: 'passkey' } | { kind: 'code'; typed: string }): Promise<Outcome>;
}

const FINISH_MS = 4 * 60 * 1000;

export async function finishSetup(id: string, from = chain()): Promise<Finishing | Outcome> {
	const c = await from;
	const newest = c?.newest;
	if (!c || !newest) return failed(LINES.failed);
	if (c.less) return failed(LINES.less);
	try {
		const answer = await c.state();
		c.take(answer);
		const passkey = answer.passkeys.find((p) => p.id === id);
		if (!passkey) return failed(LINES.rejected);
		const nonce = await c.nonce();
		const pairs = await makePairs(true);
		const opener = recipient(pairs, 'passkey', null, id);
		const draft = (recipients: Recipient[]): Version => ({
			...newest.version,
			version: newest.version.version + 1,
			prev: newest.hash,
			nonce,
			by: c.device?.id ?? '',
			passkeys: [...newest.version.passkeys, passkey],
			recipients
		});
		const withPasskey = encodeVersion(draft([...newest.version.recipients, opener]));
		const without = encodeVersion(draft(newest.version.recipients));
		const proof = await approve([withPasskey, without], [id]);
		if (!proof) return CANCELLED;
		if (!(await verifies(proof, passkey, [withPasskey, without]))) return failed(LINES.rejected);
		const output = proof.output;
		let sealed: Sealed | null = null;

		const confirm: Finishing['confirm'] = async (by) => {
			try {
				let approval: (version: Bytes) => Promise<ApprovalJson | null>;
				if (by.kind === 'passkey') approval = byPasskey(c, approvers(c, answer, id));
				else {
					const code = readCode(by.typed);
					const plain = code && (await openWith({ kind: 'code', code }, answer));
					if (!plain) return failed(LINES.codeWrong);
					const key = await importAnchorKeys(plain);
					approval = async (version) => ({
						by: key.id,
						sig: b64u(await sign(key.ecdsa, LABEL.approve, await sha256(version)))
					});
				}
				const trusts = trustsNow(c);
				const anchors: api.AnchorRef[] = [];
				if (output && trusts) {
					const key = await passkeyAnchorKey(output);
					sealed ??= await sealFor(pairs, key, trusts, await outputId(output));
					anchors.push(await putAnchor(c, pairs, sealed));
				}
				const out = await c.change(
					(base) => ({
						passkeys: [...base.passkeys, passkey],
						recipients: output && trusts ? [...base.recipients, opener] : base.recipients
					}),
					{ nonce, anchors, on: newest.hash, proof: toJson(proof), approval }
				);
				if (out === 'cancelled') return CANCELLED;
				await c.read();
				return out === 'taken' ? DONE : failed(LINES.failed);
			} catch (err) {
				return lineOf(err);
			}
		};
		return { expires: Date.now() + FINISH_MS, confirm };
	} catch (err) {
		return lineOf(err);
	}
}

/** Never rejects; the sign-out goes on when the server doesn't get it. */
export async function signOutWord(from = chain()): Promise<void> {
	try {
		const c = await from;
		const word = await c?.word(LABEL.signout);
		if (word) await api.signOutWord(word);
	} catch {
		// Without the word, the server lists this device for removal once it's unseen for
		// `UNUSED_SECONDS` and another device was seen since.
	}
}

/** True when this device is the person's last way in other than the recovery code. */
export async function lastWayIn(from = chain()): Promise<boolean> {
	const c = await from;
	const newest = c?.newest;
	if (!c?.device || !newest || !rules.setUp(rules, c.deviceFacts())) return false;
	const { recipients } = newest.version;
	// Only a server response says which passkey has an anchor.
	const passkey =
		keys.list.read === 'answered'
			? keys.list.passkeys.some((p) => p.supported)
			: recipients.some((r) => r.kind === 'passkey');
	return recipients.filter((r) => r.kind === 'device').length === 1 && !passkey;
}
