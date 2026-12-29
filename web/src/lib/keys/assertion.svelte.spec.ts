// Runs in the browser because the app verifies a passkey's Ed25519 key with the
// browser's WebCrypto.

import { describe, expect, it } from 'vitest';

import { approvalChallenge, verifyAssertion } from './assertion';
import { assert } from './testing/assertions';

const challenge = approvalChallenge([new Uint8Array(32).fill(3)]);

async function ed25519(): Promise<CryptoKeyPair | null> {
	try {
		return (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
	} catch {
		return null;
	}
}

describe('verifyAssertion for a passkey with the algorithm -8', () => {
	it('verifies where the browser has Ed25519, and cannot approve where it does not', async () => {
		const pair = await ed25519();
		if (pair) {
			const made = await assert(pair, -8, challenge);
			expect(await verifyAssertion(made.assertion, made.expected)).toBe('verified');
			const signature = Uint8Array.from(made.assertion.signature);
			signature[0]! ^= 1;
			expect(await verifyAssertion({ ...made.assertion, signature }, made.expected)).toBe(
				'refused'
			);
			const unverified = await assert(pair, -8, challenge, { flags: 0x01 });
			expect(await verifyAssertion(unverified.assertion, unverified.expected)).toBe('refused');
		} else {
			const es256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
				'sign',
				'verify'
			]);
			const made = await assert(es256, -7, challenge);
			expect(await verifyAssertion(made.assertion, { ...made.expected, alg: -8 })).toBe(
				'cannot approve'
			);
		}
	});
});
