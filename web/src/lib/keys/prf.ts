/**
 * Every call of `navigator.credentials.get` in the app is in this file.
 */

import { approvalChallenge, type Assertion } from './assertion';
import { b64u, LABEL, same, sha256, signedBytes, text, unb64u, type Bytes } from './encode';

/** A PRF input from the server would let it choose the output that opens an
    anchor. */
export const PRF_INPUT = text('ashtwin umk v1');

const APPROVES = signedBytes(LABEL.approve, new Uint8Array(0));
const USER_VERIFIED = 0x04;
const PROMPT_MS = 5 * 60 * 1000;

function bytesOf(source: BufferSource | undefined): Bytes | null {
	if (!source) return null;
	if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0));
	const view = source as ArrayBufferView;
	const out = new Uint8Array(view.byteLength);
	out.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
	return out;
}

/** Every challenge here comes from the server. A passkey that signed one with the label
    of an approval would approve a version that the person never saw. */
export function get(options: CredentialRequestOptions): Promise<Credential | null> {
	const challenge = bytesOf(options.publicKey?.challenge);
	if (challenge && same(challenge.subarray(0, APPROVES.length), APPROVES)) {
		throw new Error('the server asked a passkey to approve a version');
	}
	return navigator.credentials.get(options);
}

export interface Answered {
	id: string;
	assertion: Assertion;
	output: Bytes | null;
}

async function ask(challenge: Bytes, allow: readonly string[]): Promise<Answered | null> {
	const ids = allow.map(unb64u).filter((id) => id !== null);
	let credential: Credential | null;
	try {
		credential = await navigator.credentials.get({
			publicKey: {
				challenge,
				allowCredentials: ids.map((id) => ({ type: 'public-key', id })),
				userVerification: 'required',
				timeout: PROMPT_MS,
				extensions: { prf: { eval: { first: PRF_INPUT } } }
			}
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'NotAllowedError') return null;
		throw err;
	}
	// A password manager's credential isn't always a `PublicKeyCredential`.
	const given = credential as PublicKeyCredential | null;
	if (!given?.response) return null;
	const response = given.response as AuthenticatorAssertionResponse;
	const authenticatorData = bytesOf(response.authenticatorData);
	const clientData = bytesOf(response.clientDataJSON);
	const signature = bytesOf(response.signature);
	const id = bytesOf(given.rawId);
	if (!authenticatorData || !clientData || !signature || !id) return null;
	const verified = ((authenticatorData[32] ?? 0) & USER_VERIFIED) !== 0;
	const first = bytesOf(given.getClientExtensionResults?.().prf?.results?.first);
	return {
		id: b64u(id),
		assertion: { authenticatorData, clientData, signature },
		output: verified && first?.length === 32 ? first : null
	};
}

/** This is the only way to get an approval. The hashes are made here, from the
    bytes of the versions, so no caller can have a passkey approve a hash that
    it was given. */
export async function approve(
	versions: readonly Bytes[],
	allow: readonly string[]
): Promise<Answered | null> {
	const hashes = await Promise.all(versions.map((v) => sha256(v)));
	return ask(approvalChallenge(hashes), allow);
}

export function output(allow: readonly string[]): Promise<Answered | null> {
	return ask(crypto.getRandomValues(new Uint8Array(32)), allow);
}
