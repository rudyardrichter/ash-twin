/**
 * An X25519 apart from WebCrypto's, to check each wrap before it's sent. Not
 * constant-time; a key that is kept should use WebCrypto, as `aead.ts` does.
 */

import type { Bytes } from './encode';

export const P = 2n ** 255n - 19n;
const A24 = 121665n;

export function mod(a: bigint): bigint {
	const r = a % P;
	return r < 0n ? r + P : r;
}

export function pow(base: bigint, exp: bigint): bigint {
	let result = 1n;
	let b = mod(base);
	for (let e = exp; e > 0n; e >>= 1n) {
		if (e & 1n) result = mod(result * b);
		b = mod(b * b);
	}
	return result;
}

export function fromLittleEndian(bytes: Uint8Array): bigint {
	let n = 0n;
	for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]!);
	return n;
}

export function toLittleEndian(n: bigint): Bytes {
	const out = new Uint8Array(32);
	let rest = n;
	for (let i = 0; i < 32; i++) {
		out[i] = Number(rest & 0xffn);
		rest >>= 8n;
	}
	return out;
}

export function decodeU(u: Uint8Array): bigint {
	return mod(fromLittleEndian(u) & ((1n << 255n) - 1n));
}

function decodeScalar(k: Uint8Array): bigint {
	const clamped = Uint8Array.from(k);
	clamped[0]! &= 248;
	clamped[31]! &= 127;
	clamped[31]! |= 64;
	return fromLittleEndian(clamped);
}

export function x25519(scalar: Uint8Array, u: Uint8Array): Bytes {
	if (scalar.length !== 32 || u.length !== 32) throw new RangeError('X25519 takes 32 bytes');
	const k = decodeScalar(scalar);
	const x1 = decodeU(u);
	let [x2, z2, x3, z3] = [1n, 0n, x1, 1n];
	let swap = 0n;
	for (let t = 254n; t >= 0n; t--) {
		const bit = (k >> t) & 1n;
		if (swap ^ bit) [x2, z2, x3, z3] = [x3, z3, x2, z2];
		swap = bit;
		const a = mod(x2 + z2);
		const aa = mod(a * a);
		const b = mod(x2 - z2);
		const bb = mod(b * b);
		const e = mod(aa - bb);
		const c = mod(x3 + z3);
		const d = mod(x3 - z3);
		const da = mod(d * a);
		const cb = mod(c * b);
		x3 = mod((da + cb) ** 2n);
		z3 = mod(x1 * mod((da - cb) ** 2n));
		x2 = mod(aa * bb);
		z2 = mod(e * mod(aa + A24 * e));
	}
	if (swap) [x2, z2] = [x3, z3];
	return toLittleEndian(mod(x2 * pow(z2, P - 2n)));
}

export function publicKey(scalar: Uint8Array): Bytes {
	return x25519(scalar, toLittleEndian(9n));
}

const ORDER_8 = [
	0x00b8495f16056286fdb1329ceb8d09da6ac49ff1fae35616aeb8413b7c7aebe0n,
	0x57119fd0dd4e22d8868e1c58c45c44045bef839c55b1d0b1248c50a3bc959c5fn
];

export const LOW_ORDER: readonly bigint[] = [0n, 1n, P - 1n, ...ORDER_8];

export function isLowOrder(u: Uint8Array): boolean {
	return u.length === 32 && LOW_ORDER.includes(decodeU(u));
}
