import type { Assertion, Expected } from '../assertion';
import { b64u, concat, sha256, text, type Bytes } from '../encode';

export const ORIGIN = 'https://ashtwin.net';
export const RP_ID = 'ashtwin.net';
export const PRESENT_AND_VERIFIED = 0x05;

export interface Made {
	assertion: Assertion;
	expected: Expected;
}

export interface Parts {
	client?: Record<string, unknown>;
	type?: string;
	rpId?: string;
	flags?: number;
}

export function der(raw: Uint8Array): Bytes {
	const integer = (n: Uint8Array) => {
		let at = 0;
		while (at < n.length - 1 && n[at] === 0) at++;
		const body = n[at]! & 0x80 ? [0, ...n.subarray(at)] : [...n.subarray(at)];
		return [0x02, body.length, ...body];
	};
	const body = [...integer(raw.subarray(0, 32)), ...integer(raw.subarray(32))];
	return Uint8Array.of(0x30, body.length, ...body);
}

export async function assert(
	pair: CryptoKeyPair,
	alg: number,
	challenge: Bytes,
	parts: Parts = {}
): Promise<Made> {
	const client = {
		type: parts.type ?? 'webauthn.get',
		challenge: b64u(challenge),
		origin: ORIGIN,
		crossOrigin: false,
		...parts.client
	};
	const clientData = text(JSON.stringify(client));
	const authenticatorData = concat(
		await sha256(text(parts.rpId ?? RP_ID)),
		Uint8Array.of(parts.flags ?? PRESENT_AND_VERIFIED, 0, 0, 0, 0)
	);
	const signed = concat(authenticatorData, await sha256(clientData));
	const algorithm = alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : pair.privateKey.algorithm;
	const sig = new Uint8Array(await crypto.subtle.sign(algorithm, pair.privateKey, signed));
	const key = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
	return {
		assertion: { authenticatorData, clientData, signature: alg === -7 ? der(sig) : sig },
		expected: { origin: ORIGIN, rpId: RP_ID, challenge, key, alg }
	};
}
