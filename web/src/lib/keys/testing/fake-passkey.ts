import { b64u, type Bytes, type Passkey } from '../encode';
import { assert } from './assertions';

const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

export class FakePasskey {
	answers = true;
	asked: Bytes[] = [];

	private constructor(
		readonly name: string,
		readonly id: string,
		readonly pair: CryptoKeyPair,
		readonly entry: Passkey,
		public prf: Bytes | null
	) {}

	static async make(name: string, prf: boolean): Promise<FakePasskey> {
		const pair = await crypto.subtle.generateKey(P256, true, ['sign', 'verify']);
		const key = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
		const id = b64u(new TextEncoder().encode(name));
		const output = prf ? crypto.getRandomValues(new Uint8Array(32)) : null;
		return new FakePasskey(name, id, pair, { id, alg: -7, key: b64u(key) }, output);
	}

	async get(options: CredentialRequestOptions): Promise<Credential | null> {
		if (!this.answers) throw new DOMException('closed', 'NotAllowedError');
		const challenge = new Uint8Array(options.publicKey?.challenge as ArrayBuffer);
		this.asked.push(challenge);
		const made = await assert(this.pair, -7, challenge, {
			client: { origin: location.origin },
			rpId: location.hostname
		});
		const prf = this.prf;
		return {
			id: this.id,
			type: 'public-key',
			rawId: new TextEncoder().encode(this.name).buffer,
			response: {
				authenticatorData: made.assertion.authenticatorData.buffer,
				clientDataJSON: made.assertion.clientData.buffer,
				signature: made.assertion.signature.buffer
			},
			getClientExtensionResults: () => (prf ? { prf: { results: { first: prf.buffer } } } : {})
		} as unknown as Credential;
	}
}

export function prompts(...passkeys: FakePasskey[]) {
	return (options?: CredentialRequestOptions): Promise<Credential | null> => {
		const allowed = (options?.publicKey?.allowCredentials ?? []).map((c) =>
			b64u(new Uint8Array(c.id as ArrayBuffer))
		);
		const who = passkeys.find((p) => allowed.length === 0 || allowed.includes(p.id));
		if (!who || !options) throw new DOMException('no passkey', 'NotAllowedError');
		return who.get(options);
	};
}
