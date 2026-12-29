import type { Bytes } from './encode';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_BYTES = 15;

export function newCode(): Bytes {
	return crypto.getRandomValues(new Uint8Array(CODE_BYTES));
}

export function showCode(code: Uint8Array): string {
	if (code.length !== CODE_BYTES) throw new RangeError('a recovery code is 15 bytes');
	let bits = 0n;
	for (const b of code) bits = (bits << 8n) | BigInt(b);
	const chars = Array.from({ length: 24 }, (_, i) => {
		return ALPHABET[Number((bits >> BigInt(5 * (23 - i))) & 31n)];
	});
	return (chars.join('').match(/.{4}/g) ?? []).join('-');
}

export function readCode(typed: string): Bytes | null {
	const chars = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
	if (chars.length !== 24) return null;
	let bits = 0n;
	for (const c of chars) {
		const v = ALPHABET.indexOf(c);
		if (v < 0) return null;
		bits = (bits << 5n) | BigInt(v);
	}
	return Uint8Array.from({ length: CODE_BYTES }, (_, i) => {
		return Number((bits >> BigInt(8 * (CODE_BYTES - 1 - i))) & 0xffn);
	});
}
