import { b64u, concat, LABEL, same, sha256, signedBytes, text, type Bytes } from './encode';

export interface Assertion {
	authenticatorData: Bytes;
	clientData: Bytes;
	signature: Bytes;
}

/** `key` is the passkey's public key as SPKI. */
export interface Expected {
	origin: string;
	rpId: string;
	challenge: Uint8Array;
	key: Bytes;
	alg: number;
}

export type Verdict = 'verified' | 'refused' | 'cannot approve';

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;

export function approvalChallenge(hashes: readonly Uint8Array[]): Bytes {
	if (hashes.length < 1 || hashes.length > 2 || hashes.some((h) => h.length !== 32)) {
		throw new RangeError('an approval is of one or two hashes');
	}
	return signedBytes(LABEL.approve, concat(...hashes));
}

function derToRaw(der: Uint8Array): Bytes | null {
	const out = new Uint8Array(64);
	if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
	let at = 2;
	for (const end of [32, 64]) {
		const length = der[at + 1];
		if (der[at] !== 0x02 || length === undefined || at + 2 + length > der.length) return null;
		let number = der.subarray(at + 2, at + 2 + length);
		while (number.length > 1 && number[0] === 0) number = number.subarray(1);
		if (number.length > 32) return null;
		out.set(number, end - number.length);
		at += 2 + length;
	}
	return at === der.length ? out : null;
}

interface Algorithm {
	key: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams;
	verify: AlgorithmIdentifier | EcdsaParams;
	/** The signature as WebCrypto takes it. */
	signature: (given: Bytes) => Bytes | null;
	/** Set when not every browser has this algorithm. */
	optional?: true;
}

const ALGORITHMS: Readonly<Record<number, Algorithm>> = {
	[-7]: {
		key: { name: 'ECDSA', namedCurve: 'P-256' },
		verify: { name: 'ECDSA', hash: 'SHA-256' },
		signature: derToRaw
	},
	[-257]: {
		key: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
		verify: 'RSASSA-PKCS1-v1_5',
		signature: (given) => given
	},
	[-8]: { key: 'Ed25519', verify: 'Ed25519', signature: (given) => given, optional: true }
};

async function signatureVerifies(a: Assertion, expected: Expected, how: Algorithm) {
	const signature = how.signature(a.signature);
	if (!signature) return false;
	const signed = concat(a.authenticatorData, await sha256(a.clientData));
	const key = await crypto.subtle.importKey('spki', expected.key, how.key, false, ['verify']);
	return crypto.subtle.verify(how.verify, key, signature, signed);
}

// Leave `ignoreBOM` off; WebAuthn strips a byte order mark from the client data
// before it parses it.
const clientText = new TextDecoder('utf-8', { fatal: true });

function clientDataFits(clientData: Uint8Array, expected: Expected): boolean {
	let data: unknown;
	try {
		data = JSON.parse(clientText.decode(clientData));
	} catch {
		return false;
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
	const d = data as Record<string, unknown>;
	return (
		d.type === 'webauthn.get' &&
		d.origin === expected.origin &&
		d.challenge === b64u(expected.challenge) &&
		d.crossOrigin !== true &&
		!Object.hasOwn(d, 'topOrigin')
	);
}

export async function verifyAssertion(a: Assertion, expected: Expected): Promise<Verdict> {
	const how = ALGORITHMS[expected.alg];
	if (!how) return 'cannot approve';
	const flags = a.authenticatorData[32];
	const fits =
		flags !== undefined &&
		(flags & USER_PRESENT) !== 0 &&
		(flags & USER_VERIFIED) !== 0 &&
		same(a.authenticatorData.subarray(0, 32), await sha256(text(expected.rpId))) &&
		clientDataFits(a.clientData, expected);
	try {
		return (await signatureVerifies(a, expected, how)) && fits ? 'verified' : 'refused';
	} catch (e) {
		const unsupported = e instanceof DOMException && e.name === 'NotSupportedError';
		return unsupported && how.optional ? 'cannot approve' : 'refused';
	}
}
