import { describe, expect, it } from 'vitest';

import kat from '../../../../docs/keys.kat.json';

import { x25519Private } from './aead';
import { hex, unb64u, unhex, type Bytes } from './encode';
import cpace from './testing/cpace.vectors.json';
import rfc from './testing/x25519.vectors.json';
import { isLowOrder, LOW_ORDER, publicKey, x25519 } from './x25519';

const bytes = (s: string): Bytes => unb64u(s)!;

describe('X25519 over BigInt', () => {
	it('passes the two test vectors of RFC 7748', () => {
		expect(rfc.vectors).toHaveLength(2);
		for (const v of rfc.vectors) {
			expect(hex(x25519(unhex(v.scalar)!, unhex(v.u)!))).toBe(v.output);
		}
	});

	it('gives the shared secret of the known answers, from either side', () => {
		const k = kat.x25519;
		expect(publicKey(bytes(k.a_private))).toEqual(bytes(k.a_public));
		expect(publicKey(bytes(k.b_private))).toEqual(bytes(k.b_public));
		expect(x25519(bytes(k.a_private), bytes(k.b_public))).toEqual(bytes(k.shared));
		expect(x25519(bytes(k.b_private), bytes(k.a_public))).toEqual(bytes(k.shared));
	});

	it('gives the same shared secret as WebCrypto', async () => {
		for (let i = 0; i < 4; i++) {
			const mine = crypto.getRandomValues(new Uint8Array(32));
			const theirs = publicKey(crypto.getRandomValues(new Uint8Array(32)));
			const params = {
				name: 'X25519',
				public: await crypto.subtle.importKey('raw', theirs, 'X25519', true, [])
			};
			const web = await crypto.subtle.deriveBits(params, await x25519Private(mine), 256);
			expect(x25519(mine, theirs)).toEqual(new Uint8Array(web));
		}
	});

	it('gives what the CPace draft gives for each low-order and non-canonical point', () => {
		const { s, u, q } = cpace.low_order;
		u.forEach((point, i) => expect(hex(x25519(unhex(s)!, unhex(point)!))).toBe(q[i]));
	});
});

describe('the test for a low-order point', () => {
	it('finds each point that must stop an exchange, and no other', () => {
		const { u, abort } = cpace.low_order;
		expect(u.flatMap((point, i) => (isLowOrder(unhex(point)!) ? [i] : []))).toEqual(abort);
		expect(LOW_ORDER).toHaveLength(5);
		expect(isLowOrder(bytes(kat.x25519.a_public))).toBe(false);
	});
});
