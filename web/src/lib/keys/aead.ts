/**
 * In an HKDF `info`, an id is its text and a check or a hash is its raw bytes.
 */

import {
	anchorPlain,
	concat,
	hex,
	same,
	sealed,
	text,
	unb64u,
	unhex,
	type AnchorPlain,
	type Bytes,
	type Sealed
} from './encode';
import { isLowOrder, publicKey, x25519 } from './x25519';

const NO_SALT = new Uint8Array(0);
const ZERO_NONCE = new Uint8Array(12);
const TAG = 16;
const AES = { name: 'AES-GCM', length: 256 } as const;
const HMAC = { name: 'HMAC', hash: 'SHA-256', length: 256 } as const;

type Part = string | Uint8Array;

function hkdf(info: readonly Part[]) {
	const bytes = concat(...info.map((p) => (typeof p === 'string' ? text(p) : p)));
	return { name: 'HKDF', hash: 'SHA-256', salt: NO_SALT, info: bytes } as const;
}

async function bits(key: CryptoKey, ...info: Part[]): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.deriveBits(hkdf(info), key, 256));
}

function aesKey(key: CryptoKey, extractable: boolean, ...info: Part[]): Promise<CryptoKey> {
	return crypto.subtle.deriveKey(hkdf(info), key, AES, extractable, ['encrypt', 'decrypt']);
}

/** WebCrypto doesn't give an HKDF key that can be exported. */
export function hkdfKey(secret: Bytes): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

export async function keyId(userKey: CryptoKey): Promise<string> {
	return hex((await bits(userKey, 'ashtwin key id v1')).subarray(0, 8));
}

export function keyCheck(userKey: CryptoKey, listHash: Uint8Array): Promise<Bytes> {
	return bits(userKey, 'ashtwin key check v1|', listHash);
}

export async function hasCheck(key: Bytes, listHash: Uint8Array, check: Uint8Array) {
	return key.length === 32 && same(await keyCheck(await hkdfKey(key), listHash), check);
}

export function noteKey(userKey: CryptoKey, noteId: string, extractable = false) {
	return aesKey(userKey, extractable, 'ashtwin note v1|', noteId);
}

export function headKey(userKey: CryptoKey, extractable = false): Promise<CryptoKey> {
	return aesKey(userKey, extractable, 'ashtwin head v1');
}

export function imageKey(userKey: CryptoKey, extractable = false): Promise<CryptoKey> {
	return aesKey(userKey, extractable, 'ashtwin image v1');
}

export async function outputId(prfOutput: Bytes): Promise<string> {
	return hex((await bits(await hkdfKey(prfOutput), 'ashtwin prf id v1')).subarray(0, 8));
}

export async function passkeyAnchorKey(prfOutput: Bytes, extractable = false) {
	return aesKey(await hkdfKey(prfOutput), extractable, 'ashtwin passkey v1');
}

export async function codeAnchorKey(code: Bytes, extractable = false): Promise<CryptoKey> {
	return aesKey(await hkdfKey(code), extractable, 'ashtwin code v1');
}

async function open(key: CryptoKey, iv: Bytes, sealedBytes: Bytes, ad?: Bytes) {
	const params = { name: 'AES-GCM', iv, ...(ad && { additionalData: ad }) };
	try {
		return new Uint8Array(await crypto.subtle.decrypt(params, key, sealedBytes));
	} catch {
		return null;
	}
}

async function seal(key: CryptoKey, iv: Bytes, plain: Bytes, ad?: Bytes): Promise<Bytes> {
	const params = { name: 'AES-GCM', iv, ...(ad && { additionalData: ad }) };
	return new Uint8Array(await crypto.subtle.encrypt(params, key, plain));
}

export type Value =
	| { kind: 'update'; note: string }
	| { kind: 'state'; note: string; through: number }
	| { kind: 'head'; note: string; through: number }
	| { kind: 'image' }
	/** `name` is the 32 hex digits of the entry of `meta` that has the value. */
	| { kind: 'field'; note: string; name: string };

function associated(what: Value): Bytes {
	if (what.kind === 'image') return text('ashtwin image v1');
	if (what.kind === 'field') return text(`ashtwin field v1|${what.note}|${what.name}`);
	const through = what.kind === 'update' ? '' : `|${what.through}`;
	return text(`ashtwin log v1|${what.note}|${what.kind}${through}`);
}

export function valueKey(userKey: CryptoKey, what: Value, extractable = false) {
	if (what.kind === 'image') return imageKey(userKey, extractable);
	if (what.kind === 'head') return headKey(userKey, extractable);
	return noteKey(userKey, what.note, extractable);
}

const FORMAT = 0x01;
const HEADER = 1 + 8 + 12;

/** `key` must be the value's key from the user key whose id is `userKeyId`. */
export async function encrypt(
	key: CryptoKey,
	userKeyId: string,
	what: Value,
	plain: Bytes,
	nonce: Bytes = crypto.getRandomValues(new Uint8Array(12))
): Promise<Bytes> {
	const id = unhex(userKeyId);
	if (id?.length !== 8 || nonce.length !== 12) throw new RangeError('not a key id or a nonce');
	return concat(Uint8Array.of(FORMAT), id, nonce, await seal(key, nonce, plain, associated(what)));
}

export async function decrypt(key: CryptoKey, what: Value, value: Bytes) {
	if (value.length < HEADER + TAG || value[0] !== FORMAT) return null;
	return open(key, value.subarray(9, HEADER), value.subarray(HEADER), associated(what));
}

export function keyIdOf(value: Uint8Array): string | null {
	return value.length >= HEADER + TAG && value[0] === FORMAT ? hex(value.subarray(1, 9)) : null;
}

const X25519_PKCS8 = unhex('302e020100300506032b656e04220420') ?? NO_SALT;

/** A device makes its own key with `generateKey` and never has the bytes. */
export function x25519Private(scalar: Bytes, extractable = false): Promise<CryptoKey> {
	const pkcs8 = concat(X25519_PKCS8, scalar);
	return crypto.subtle.importKey('pkcs8', pkcs8, 'X25519', extractable, ['deriveBits']);
}

function x25519Public(raw: Bytes): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', raw, 'X25519', true, []);
}

async function shared(mine: CryptoKey, theirs: Bytes): Promise<Bytes> {
	const params = { name: 'X25519', public: await x25519Public(theirs) };
	return new Uint8Array(await crypto.subtle.deriveBits(params, mine, 256));
}

/** This key comes from the user key, so any device with the user key makes the
    same wrap. */
export async function wrapSenderKey(userKey: Bytes, recipientId: string): Promise<Bytes> {
	return bits(await hkdfKey(userKey), 'ashtwin wrap v1|', recipientId);
}

async function wrapKey(secret: Bytes, userId: string, recipientId: string, userKeyId: string) {
	const info = ['ashtwin wrap key v1|', userId, '|', recipientId, '|', userKeyId];
	return aesKey(await hkdfKey(secret), false, ...info);
}

export interface WrapTo {
	id: string;
	x25519: Bytes;
}

export async function wrap(userKey: Bytes, userId: string, to: WrapTo): Promise<Bytes> {
	if (userKey.length !== 32) throw new RangeError('a user key is 32 bytes');
	if (isLowOrder(to.x25519)) throw new RangeError('the recipient key is a low-order point');
	// The public key comes from the JWK so that only WebCrypto computes with the scalar.
	const pair = await x25519Private(await wrapSenderKey(userKey, to.id), true);
	const sender = unb64u((await crypto.subtle.exportKey('jwk', pair)).x ?? '');
	if (sender?.length !== 32) throw new Error('the sender key has no public half');
	const secret = await shared(pair, to.x25519);
	const id = await keyId(await hkdfKey(userKey));
	return concat(sender, await seal(await wrapKey(secret, userId, to.id, id), ZERO_NONCE, userKey));
}

/** Only treat the bytes as the user key after `hasCheck` passes for its record. */
export async function openWrapWith(
	secret: Bytes,
	wrapBytes: Bytes,
	userId: string,
	recipientId: string,
	userKeyId: string
): Promise<Bytes | null> {
	if (wrapBytes.length !== 32 + 32 + TAG) return null;
	const key = await wrapKey(secret, userId, recipientId, userKeyId);
	return open(key, ZERO_NONCE, wrapBytes.subarray(32));
}

export async function openWrap(
	wrapBytes: Bytes,
	recipientKey: CryptoKey,
	userId: string,
	recipientId: string,
	userKeyId: string
): Promise<Bytes | null> {
	if (wrapBytes.length !== 32 + 32 + TAG || isLowOrder(wrapBytes.subarray(0, 32))) return null;
	const secret = await shared(recipientKey, wrapBytes.subarray(0, 32));
	return openWrapWith(secret, wrapBytes, userId, recipientId, userKeyId);
}

/** Computes with `x25519.ts` and not WebCrypto, so this check catches a wrap that
    WebCrypto's X25519 computed wrong. A device checks each wrap of a record with
    this before it sends the record. */
export async function wrapChecks(wrapBytes: Bytes, userKey: Bytes, userId: string, to: WrapTo) {
	const sender = await wrapSenderKey(userKey, to.id);
	if (!same(wrapBytes.subarray(0, 32), publicKey(sender))) return false;
	const id = await keyId(await hkdfKey(userKey));
	const opened = await openWrapWith(x25519(sender, to.x25519), wrapBytes, userId, to.id, id);
	return opened !== null && same(opened, userKey);
}

function linkKey(newer: CryptoKey, olderCheck: Uint8Array): Promise<CryptoKey> {
	return aesKey(newer, false, 'ashtwin link v1|', olderCheck);
}

export async function link(newer: CryptoKey, older: Bytes, olderCheck: Uint8Array) {
	if (older.length !== 32) throw new RangeError('a user key is 32 bytes');
	return seal(await linkKey(newer, olderCheck), ZERO_NONCE, older);
}

export async function openLink(newer: CryptoKey, linkBytes: Bytes, olderCheck: Uint8Array) {
	if (linkBytes.length !== 32 + TAG) return null;
	return open(await linkKey(newer, olderCheck), ZERO_NONCE, linkBytes);
}

/** Pass 12 random bytes as `nonce`, and a constant only in a known-answer test. */
export async function sealAnchor(key: CryptoKey, plain: AnchorPlain, nonce: Bytes) {
	if (nonce.length !== 12) throw new RangeError('a nonce is 12 bytes');
	return concat(nonce, await seal(key, nonce, anchorPlain.encode(plain)));
}

export async function openAnchor(key: CryptoKey, anchor: Bytes) {
	if (anchor.length < 12 + TAG) return null;
	const plain = await open(key, anchor.subarray(0, 12), anchor.subarray(12));
	return plain && anchorPlain.parse(plain);
}

export function lvCat(parts: readonly Uint8Array[]): Bytes {
	return concat(
		...parts.flatMap((part) => {
			const length: number[] = [];
			let rest = part.length;
			do {
				length.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
				rest >>>= 7;
			} while (rest > 0);
			return [Uint8Array.from(length), part];
		})
	);
}

export interface AskKeys {
	confirmO: CryptoKey;
	confirmN: CryptoKey;
	seal: CryptoKey;
}

export async function askKeys(isk: Bytes, extractable = false): Promise<AskKeys> {
	const key = await hkdfKey(isk);
	const hmac = (use: string) =>
		crypto.subtle.deriveKey(hkdf(['ashtwin ask v1|', use]), key, HMAC, extractable, [
			'sign',
			'verify'
		]);
	return {
		confirmO: await hmac('confirm O'),
		confirmN: await hmac('confirm N'),
		seal: await aesKey(key, extractable, 'ashtwin ask v1|', 'seal')
	};
}

export interface Confirmed {
	sid: Uint8Array;
	channel: Uint8Array;
	n: Uint8Array;
	o: Uint8Array;
}

function confirmed(c: Confirmed): Bytes {
	return lvCat([c.sid, c.channel, c.n, c.o]);
}

export async function confirmation(key: CryptoKey, over: Confirmed): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.sign('HMAC', key, confirmed(over)));
}

/** `key` is the key of the other device, so a confirmation that is sent back
    doesn't verify. */
export function confirms(key: CryptoKey, tag: Bytes, over: Confirmed): Promise<boolean> {
	return crypto.subtle.verify('HMAC', key, tag, confirmed(over));
}

/** The nonce is random because O can seal more than once under one key. */
export async function sealMessage(key: CryptoKey, message: Sealed): Promise<Bytes> {
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	return concat(nonce, await seal(key, nonce, sealed.encode(message)));
}

export async function openMessage(key: CryptoKey, message: Bytes) {
	if (message.length < 12 + TAG) return null;
	const plain = await open(key, message.subarray(0, 12), message.subarray(12));
	return plain && sealed.parse(plain);
}
