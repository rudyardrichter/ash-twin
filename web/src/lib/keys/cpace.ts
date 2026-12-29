/**
 * CPace for X25519 with SHA-512, as `draft-irtf-cfrg-cpace` gives it, in the
 * mode with an initiator and a responder.
 *
 * The X25519 here is the one over `BigInt`, which isn't constant-time. Each
 * scalar is for one ask, and the password is six digits shown once.
 */

import { lvCat } from './aead';
import { concat, text, type Bytes } from './encode';
import { decodeU, mod, P, pow, toLittleEndian, x25519 } from './x25519';

const DSI = text('CPace255');
const DSI_ISK = text('CPace255_ISK');
const BLOCK = 128;
const A = 486662n;

async function sha512(bytes: Bytes): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
}

export function elligator2(r: bigint): bigint {
	const inverse = (a: bigint) => pow(a, P - 2n);
	const v = mod(-A * inverse(1n + 2n * r * r));
	const epsilon = pow(v * v * v + A * v * v + v, (P - 1n) / 2n);
	return mod(epsilon * v - (1n - epsilon) * A * inverse(2n));
}

export interface Shared {
	password: Uint8Array;
	channel: Uint8Array;
	sid: Uint8Array;
}

export function generatorString(shared: Shared): Bytes {
	const padding = Math.max(0, BLOCK - 1 - lvCat([shared.password]).length - lvCat([DSI]).length);
	return lvCat([DSI, shared.password, new Uint8Array(padding), shared.channel, shared.sid]);
}

export async function generator(shared: Shared): Promise<Bytes> {
	const hash = (await sha512(generatorString(shared))).subarray(0, 32);
	return toLittleEndian(elligator2(decodeU(hash)));
}

export function newScalar(): Bytes {
	return crypto.getRandomValues(new Uint8Array(32));
}

export async function message(shared: Shared, scalar: Uint8Array): Promise<Bytes> {
	return x25519(scalar, await generator(shared));
}

export interface Side {
	message: Uint8Array;
	data: Uint8Array;
}

export type Role = 'initiator' | 'responder';

export async function isk(
	sid: Uint8Array,
	scalar: Uint8Array,
	mine: Role,
	initiator: Side,
	responder: Side
): Promise<Bytes | null> {
	const theirs = mine === 'initiator' ? responder.message : initiator.message;
	if (theirs.length !== 32) return null;
	const k = x25519(scalar, theirs);
	if (k.every((b) => b === 0)) return null;
	const transcript = concat(
		lvCat([initiator.message, initiator.data]),
		lvCat([responder.message, responder.data])
	);
	return sha512(concat(lvCat([DSI_ISK, sid, k]), transcript));
}
