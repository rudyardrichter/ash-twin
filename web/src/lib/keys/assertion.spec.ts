import { describe, expect, it } from 'vitest';

import kat from '../../../../docs/keys.kat.json';

import { approvalChallenge, verifyAssertion, type Assertion, type Expected } from './assertion';
import { b64u, sha256, text, unb64u, type Bytes } from './encode';
import { assert, der, ORIGIN, RP_ID, type Parts } from './testing/assertions';

const bytes = (s: string): Bytes => unb64u(s)!;

function known(a: (typeof kat.assertions)[number]): { assertion: Assertion; expected: Expected } {
	return {
		assertion: {
			authenticatorData: bytes(a.authenticator_data),
			clientData: bytes(a.client_data),
			signature: bytes(a.signature)
		},
		expected: {
			origin: a.origin,
			rpId: a.rp_id,
			challenge: bytes(a.challenge),
			key: bytes(a.key),
			alg: a.alg
		}
	};
}

const hash = await sha256(text(kat.versions[1]!.bytes));
const challenge = approvalChallenge([hash]);
const es256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
	'sign',
	'verify'
]);
const signedWith = (parts: Parts) => assert(es256, -7, challenge, parts);

describe('the challenge of an approval', () => {
	it('is the label, a zero byte and one or two hashes: 51 or 83 bytes', async () => {
		expect(challenge).toHaveLength(51);
		expect(challenge).toEqual(Uint8Array.of(...text('ashtwin approve v1'), 0, ...hash));
		const other = await sha256(text(kat.versions[0]!.bytes));
		expect(approvalChallenge([hash, other])).toHaveLength(83);
		expect(() => approvalChallenge([])).toThrow();
		expect(() => approvalChallenge([hash, hash, hash])).toThrow();
		expect(() => approvalChallenge([hash.subarray(1)])).toThrow();
	});
});

describe('verifyAssertion', () => {
	it('takes the two assertions of the known answers', async () => {
		expect(kat.assertions.map((a) => a.alg)).toEqual([-7, -257]);
		for (const a of kat.assertions) {
			const { assertion, expected } = known(a);
			expect(expected.challenge).toEqual(approvalChallenge([await sha256(text(a.version))]));
			expect(new TextDecoder().decode(assertion.clientData)).toContain('"crossOrigin":false');
			expect(await verifyAssertion(assertion, expected)).toBe('verified');
		}
	});

	it('refuses each with one byte of its signature changed', async () => {
		for (const a of kat.assertions) {
			const { assertion, expected } = known(a);
			const signature = Uint8Array.from(assertion.signature);
			signature[signature.length - 3]! ^= 1;
			expect(await verifyAssertion({ ...assertion, signature }, expected)).toBe('refused');
		}
	});

	it('refuses a signature over other authenticator data or other client data', async () => {
		const { assertion, expected } = known(kat.assertions[0]!);
		const authenticatorData = Uint8Array.from(assertion.authenticatorData);
		authenticatorData[36]! ^= 1;
		expect(await verifyAssertion({ ...assertion, authenticatorData }, expected)).toBe('refused');
		const clientData = text(new TextDecoder().decode(assertion.clientData) + ' ');
		expect(await verifyAssertion({ ...assertion, clientData }, expected)).toBe('refused');
	});

	it('takes an assertion that the spec signs, and one with no `crossOrigin`', async () => {
		const made = await signedWith({});
		expect(await verifyAssertion(made.assertion, made.expected)).toBe('verified');
		const absent = await signedWith({ client: { crossOrigin: undefined } });
		expect(new TextDecoder().decode(absent.assertion.clientData)).not.toContain('crossOrigin');
		expect(await verifyAssertion(absent.assertion, absent.expected)).toBe('verified');
	});

	it.each<[string, Parts]>([
		['another origin', { client: { origin: 'https://ashtwin.net.example' } }],
		['another RP ID hash', { rpId: 'example.net' }],
		['no user verification', { flags: 0x01 }],
		['no user presence', { flags: 0x04 }],
		['`crossOrigin` true', { client: { crossOrigin: true } }],
		['a `topOrigin`', { client: { topOrigin: 'https://ashtwin.net' } }],
		['another type', { type: 'webauthn.create' }]
	])('refuses an assertion with %s', async (_, parts) => {
		const made = await signedWith(parts);
		expect(await verifyAssertion(made.assertion, made.expected)).toBe('refused');
	});

	it('refuses an assertion with another challenge', async () => {
		const made = await signedWith({});
		const other = approvalChallenge([await sha256(text(kat.versions[0]!.bytes))]);
		expect(await verifyAssertion(made.assertion, { ...made.expected, challenge: other })).toBe(
			'refused'
		);
		const both = approvalChallenge([hash, hash]);
		expect(await verifyAssertion(made.assertion, { ...made.expected, challenge: both })).toBe(
			'refused'
		);
	});

	it('refuses another origin and another RP ID that the caller expects', async () => {
		const made = await signedWith({});
		const elsewhere = { ...made.expected, origin: 'https://ashtwin.net:8443' };
		expect(await verifyAssertion(made.assertion, elsewhere)).toBe('refused');
		const parent = { ...made.expected, rpId: 'net' };
		expect(await verifyAssertion(made.assertion, parent)).toBe('refused');
	});

	it('refuses a signature under another key, and a signature that is not DER', async () => {
		const made = await signedWith({});
		const other = known(kat.assertions[0]!).expected.key;
		expect(await verifyAssertion(made.assertion, { ...made.expected, key: other })).toBe('refused');
		const raw = new Uint8Array(64).fill(7);
		expect(await verifyAssertion({ ...made.assertion, signature: raw }, made.expected)).toBe(
			'refused'
		);
		const padded = Uint8Array.of(...der(raw), 0);
		expect(await verifyAssertion({ ...made.assertion, signature: padded }, made.expected)).toBe(
			'refused'
		);
	});

	it('answers "cannot approve" for an algorithm that is none of the three', async () => {
		const made = await signedWith({});
		for (const alg of [-36, -37, 0, 7]) {
			expect(await verifyAssertion(made.assertion, { ...made.expected, alg })).toBe(
				'cannot approve'
			);
		}
	});

	it('takes client data with a byte order mark, and refuses client data that is not UTF-8', async () => {
		const key = new Uint8Array(await crypto.subtle.exportKey('spki', es256.publicKey));
		const expected = { origin: ORIGIN, rpId: RP_ID, challenge, key, alg: -7 };
		const authenticatorData = Uint8Array.of(...(await sha256(text(RP_ID))), 0x05, 0, 0, 0, 0);
		const client = `{"type":"webauthn.get","challenge":"${b64u(challenge)}","origin":"${ORIGIN}"}`;
		const signedOver = async (clientData: Bytes) => {
			const signed = Uint8Array.of(...authenticatorData, ...(await sha256(clientData)));
			const sig = await crypto.subtle.sign(
				{ name: 'ECDSA', hash: 'SHA-256' },
				es256.privateKey,
				signed
			);
			return { authenticatorData, clientData, signature: der(new Uint8Array(sig)) };
		};
		const marked = Uint8Array.of(0xef, 0xbb, 0xbf, ...text(client));
		expect(await verifyAssertion(await signedOver(marked), expected)).toBe('verified');
		const broken = Uint8Array.of(0xff, ...text(client));
		expect(await verifyAssertion(await signedOver(broken), expected)).toBe('refused');
	});

	it('refuses a key that is not of its algorithm', async () => {
		const { assertion, expected } = known(kat.assertions[1]!);
		expect(await verifyAssertion(assertion, { ...expected, alg: -7 })).toBe('refused');
	});
});
