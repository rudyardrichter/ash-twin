/**
 * Two encoders must give the same bytes for one value, so each `parse` here
 * encodes the value again and refuses bytes that differ.
 */

import { MAX_LABEL_BYTES, utf8Length } from './rules';

export type Bytes = Uint8Array<ArrayBuffer>;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const VALUE_OF = new Map([...ALPHABET].map((c, i) => [c, i]));

const utf8 = new TextEncoder();
// ignoreBOM keeps a leading U+FEFF in the text, where JSON.parse refuses it.
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function text(s: string): Bytes {
	return utf8.encode(s);
}

export function concat(...parts: readonly Uint8Array[]): Bytes {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

export function same(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function b64u(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
		const chars = Math.min(4, bytes.length - i + 1);
		for (let c = 0; c < chars; c++) out += ALPHABET[(n >> (18 - 6 * c)) & 63];
	}
	return out;
}

export function unb64u(s: string): Bytes | null {
	if (s.length % 4 === 1) return null;
	const out = new Uint8Array(Math.floor((s.length * 3) / 4));
	let acc = 0;
	let bits = 0;
	let at = 0;
	for (const c of s) {
		const v = VALUE_OF.get(c);
		if (v === undefined) return null;
		acc = (acc << 6) | v;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[at++] = (acc >> bits) & 0xff;
			acc &= (1 << bits) - 1;
		}
	}
	return acc === 0 ? out : null;
}

export function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function unhex(s: string): Bytes | null {
	if (!/^(?:[0-9a-f]{2})*$/.test(s)) return null;
	return Uint8Array.from({ length: s.length / 2 }, (_, i) =>
		parseInt(s.slice(2 * i, 2 * i + 2), 16)
	);
}

export async function sha256(bytes: Bytes): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

// One shape gives both the encoder and the test of a parsed value, so the two
// can't differ.

type Shape =
	| 'text'
	| 'int'
	| 'bytes'
	| { bytes: number }
	| { hex: number }
	| { oneOf: readonly string[] }
	| { orNull: Shape }
	| { list: Shape }
	| { pairs: readonly [key: Shape, value: Shape] }
	| { fields: readonly (readonly [string, Shape])[] };

class Refused extends Error {}

const ESCAPED = '"\\\\\\u0000-\\u001f';
const NEEDS_ESCAPE = new RegExp(`[${ESCAPED}]`);
const NOT_IN_A_LABEL = new RegExp(`[\\p{Cs}${ESCAPED}]`, 'gu');

function quoted(v: unknown, ok: (s: string) => boolean): string {
	if (typeof v !== 'string' || !ok(v)) throw new Refused();
	return `"${v}"`;
}

function write(shape: Shape, v: unknown): string {
	if (shape === 'text') return quoted(v, (s) => s.isWellFormed() && !NEEDS_ESCAPE.test(s));
	if (shape === 'int') {
		if (!Number.isSafeInteger(v)) throw new Refused();
		return String(v);
	}
	if (shape === 'bytes') return quoted(v, (s) => unb64u(s) !== null);
	if ('bytes' in shape) return quoted(v, (s) => unb64u(s)?.length === shape.bytes);
	if ('hex' in shape) return quoted(v, (s) => unhex(s)?.length === shape.hex);
	if ('oneOf' in shape) return quoted(v, (s) => shape.oneOf.includes(s));
	if ('orNull' in shape) return v === null ? 'null' : write(shape.orNull, v);
	if ('list' in shape) {
		if (!Array.isArray(v)) throw new Refused();
		return `[${v.map((x) => write(shape.list, x)).join(',')}]`;
	}
	if ('pairs' in shape) {
		if (!Array.isArray(v)) throw new Refused();
		const pairs = v as unknown[];
		const out = pairs.map((pair) => {
			if (!Array.isArray(pair) || pair.length !== 2) throw new Refused();
			return `${write(shape.pairs[0], pair[0])}:${write(shape.pairs[1], pair[1])}`;
		});
		if (new Set(pairs.map((pair) => (pair as unknown[])[0])).size !== pairs.length) {
			throw new Refused();
		}
		return `{${out.join(',')}}`;
	}
	if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Refused();
	const o = v as Record<string, unknown>;
	return `{${shape.fields.map(([name, s]) => `"${name}":${write(s, Object.hasOwn(o, name) ? o[name] : undefined)}`).join(',')}}`;
}

function read(shape: Shape, v: unknown): unknown {
	if (typeof shape === 'string' || v === null || typeof v !== 'object') return v;
	if ('orNull' in shape) return read(shape.orNull, v);
	if ('list' in shape) return Array.isArray(v) ? v.map((x) => read(shape.list, x)) : v;
	if ('pairs' in shape) {
		return Array.isArray(v)
			? undefined
			: Object.entries(v).map(([k, x]) => [k, read(shape.pairs[1], x)]);
	}
	if ('fields' in shape && !Array.isArray(v)) {
		const o = v as Record<string, unknown>;
		return Object.fromEntries(Object.keys(o).map((k) => [k, read(fieldOf(shape.fields, k), o[k])]));
	}
	return v;
}

function fieldOf(fields: readonly (readonly [string, Shape])[], name: string): Shape {
	return fields.find(([n]) => n === name)?.[1] ?? 'text';
}

function codec<T>(shape: Shape, fits: (v: T) => boolean = () => true) {
	const encode = (v: T): Bytes => {
		if (!fits(v)) throw new Refused();
		return text(write(shape, v));
	};
	const parse = (bytes: Uint8Array): T | null => {
		try {
			const s = strict.decode(bytes);
			const v = read(shape, JSON.parse(s)) as T;
			return write(shape, v) === s && fits(v) ? v : null;
		} catch {
			return null;
		}
	};
	return { encode, parse };
}

export type Kind = 'device' | 'passkey' | 'code';
const KINDS: readonly Kind[] = ['device', 'passkey', 'code'];

export type Why = 'first' | 'removal' | 'age' | 'cannot';
const WHYS: readonly Why[] = ['first', 'removal', 'age', 'cannot'];

export type AddKind = 'wrap' | 'link';
const ADD_KINDS: readonly AddKind[] = ['wrap', 'link'];

/** `key` is the passkey's public key as SPKI. */
export interface Passkey {
	id: string;
	alg: number;
	key: string;
}

export interface Recipient {
	id: string;
	kind: Kind;
	x25519: string;
	ecdsa: string;
	label: string | null;
	passkey: string | null;
}

export interface Version {
	user: string;
	version: number;
	prev: string | null;
	nonce: string;
	by: string;
	passkeys: Passkey[];
	recipients: Recipient[];
}

export interface KeyRecord {
	user: string;
	n: number;
	key_id: string;
	check: string;
	from: string | null;
	list: number;
	list_hash: string;
	prev: string | null;
	nonce: string;
	time: number;
	why: Why;
	by: string;
	link: string | null;
	/** One wrap for each recipient of the record's list version, in that version's order. */
	wraps: [id: string, wrap: string][];
}

export interface Add {
	user: string;
	kind: AddKind;
	key: string;
	to: string;
	nonce: string;
	by: string;
	bytes: string;
}

export interface EndSigned {
	user: string;
	note: string;
	through: number;
	by: string;
}

export interface EndProof {
	by: string;
	sig: string;
}

export const WRAP_BYTES = 80;
export const LINK_BYTES = 48;

const HASH: Shape = { bytes: 32 };
const RECIPIENT_ID: Shape = { hex: 16 };
const KEY_ID: Shape = { hex: 8 };

const VERSION: Shape = {
	fields: [
		['user', 'text'],
		['version', 'int'],
		['prev', { orNull: HASH }],
		['nonce', 'text'],
		['by', RECIPIENT_ID],
		[
			'passkeys',
			{
				list: {
					fields: [
						['id', 'bytes'],
						['alg', 'int'],
						['key', 'bytes']
					]
				}
			}
		],
		[
			'recipients',
			{
				list: {
					fields: [
						['id', RECIPIENT_ID],
						['kind', { oneOf: KINDS }],
						['x25519', { bytes: 32 }],
						['ecdsa', { bytes: 65 }],
						['label', { orNull: 'text' }],
						['passkey', { orNull: 'bytes' }]
					]
				}
			}
		]
	]
};

const RECORD: Shape = {
	fields: [
		['user', 'text'],
		['n', 'int'],
		['key_id', KEY_ID],
		['check', HASH],
		['from', { orNull: KEY_ID }],
		['list', 'int'],
		['list_hash', HASH],
		['prev', { orNull: HASH }],
		['nonce', 'text'],
		['time', 'int'],
		['why', { oneOf: WHYS }],
		['by', RECIPIENT_ID],
		['link', { orNull: { bytes: LINK_BYTES } }],
		['wraps', { pairs: [RECIPIENT_ID, { bytes: WRAP_BYTES }] }]
	]
};

const ADD: Shape = {
	fields: [
		['user', 'text'],
		['kind', { oneOf: ADD_KINDS }],
		['key', KEY_ID],
		['to', 'text'],
		['nonce', 'text'],
		['by', RECIPIENT_ID],
		['bytes', 'bytes']
	]
};

function fitsKind(r: Recipient): boolean {
	return (
		(r.label !== null) === (r.kind === 'device') && (r.passkey !== null) === (r.kind === 'passkey')
	);
}

function fitsAdd(a: Add): boolean {
	const [idBytes, length] = a.kind === 'wrap' ? [16, WRAP_BYTES] : [8, LINK_BYTES];
	return unhex(a.to)?.length === idBytes && unb64u(a.bytes)?.length === length;
}

const version = codec<Version>(VERSION, (v) => v.recipients.every(fitsKind));
const record = codec<KeyRecord>(RECORD);
const add = codec<Add>(ADD, fitsAdd);
const endSigned = codec<EndSigned>({
	fields: [
		['user', 'text'],
		['note', 'text'],
		['through', 'int'],
		['by', RECIPIENT_ID]
	]
});
const endProof = codec<EndProof>({
	fields: [
		['by', RECIPIENT_ID],
		['sig', { bytes: 64 }]
	]
});

export const encodeVersion = version.encode;
export const parseVersion = version.parse;
export const encodeRecord = record.encode;
export const parseRecord = record.parse;
export const encodeAdd = add.encode;
export const parseAdd = add.parse;
export const encodeEndSigned = endSigned.encode;
export const parseEndSigned = endSigned.parse;
export const encodeEndProof = endProof.encode;
export const parseEndProof = endProof.parse;

export interface Trusted {
	list: number;
	list_hash: string;
	key_id: string;
	check: string;
}

const TRUSTED: readonly (readonly [string, Shape])[] = [
	['list', 'int'],
	['list_hash', HASH],
	['key_id', KEY_ID],
	['check', HASH]
];

/** `x25519` and `ecdsa` are the two private keys in PKCS #8. */
export interface AnchorPlain extends Trusted {
	x25519: string;
	ecdsa: string;
}

export interface Sealed extends Trusted {
	count: number;
}

export const anchorPlain = codec<AnchorPlain>({
	fields: [['x25519', 'bytes'], ['ecdsa', 'bytes'], ...TRUSTED]
});
export const sealed = codec<Sealed>({ fields: [['count', 'int'], ...TRUSTED] });

export function cleanLabel(label: string): string {
	let out = '';
	let size = 0;
	for (const c of label.replace(NOT_IN_A_LABEL, '')) {
		size += utf8Length(c);
		if (size > MAX_LABEL_BYTES) break;
		out += c;
	}
	return out;
}

export const LABEL = {
	list: 'ashtwin list v1',
	record: 'ashtwin record v1',
	session: 'ashtwin session v1',
	approve: 'ashtwin approve v1',
	add: 'ashtwin add v1',
	anchor: 'ashtwin anchor v1',
	end: 'ashtwin end v1',
	signout: 'ashtwin signout v1'
} as const;
export type Label = (typeof LABEL)[keyof typeof LABEL];

/** No key signs bare bytes. */
export function signedBytes(label: Label, bytes: Uint8Array): Bytes {
	return concat(text(label), Uint8Array.of(0), bytes);
}

export function parts(...each: readonly Uint8Array[]): Bytes {
	return concat(...each.flatMap((p, i) => (i < each.length - 1 ? [p, Uint8Array.of(0)] : [p])));
}

const ECDSA = { name: 'ECDSA', hash: 'SHA-256' } as const;
const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

export async function sign(key: CryptoKey, label: Label, bytes: Uint8Array): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.sign(ECDSA, key, signedBytes(label, bytes)));
}

export async function verify(
	key: CryptoKey,
	label: Label,
	bytes: Uint8Array,
	sig: Bytes
): Promise<boolean> {
	return sig.length === 64 && crypto.subtle.verify(ECDSA, key, sig, signedBytes(label, bytes));
}

export function ecdsaKey(raw: Bytes): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', raw, P256, true, ['verify']);
}

export async function recipientId(x25519: Uint8Array, ecdsa: Uint8Array): Promise<string> {
	return hex((await sha256(concat(x25519, ecdsa))).subarray(0, 16));
}
