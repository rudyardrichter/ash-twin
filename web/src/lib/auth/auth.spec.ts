import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthError } from './apert';
import { auth, CREDENTIAL_KEY, describe as words, detailOf, takeUse } from './auth';
import { userKeys } from './wipe';

const bytes = (...xs: number[]) => new Uint8Array(xs).buffer;
const list = (b: unknown) => [...new Uint8Array(b as ArrayBuffer)];
const takePrf = () => takeUse()?.prf ?? null;

const UP = 0x01;
const UV = 0x04;
const OUTPUT = new Uint8Array(32).fill(9).buffer;

function authData(flags: number): ArrayBuffer {
	const data = new Uint8Array(37);
	data[32] = flags;
	return data.buffer;
}

function assertion(id: number, flags: number, prf?: unknown) {
	return {
		id: 'unused',
		rawId: bytes(id),
		type: 'public-key',
		response: {
			clientDataJSON: bytes(1),
			authenticatorData: authData(flags),
			signature: bytes(3),
			userHandle: bytes(4)
		},
		getClientExtensionResults: () => (prf === undefined ? {} : { prf: { results: { first: prf } } })
	};
}

function attestation(id: number, flags: number, prf?: BufferSource) {
	return {
		id: 'unused',
		rawId: bytes(id),
		type: 'public-key',
		response: {
			clientDataJSON: bytes(1),
			attestationObject: bytes(2),
			getAuthenticatorData: () => authData(flags),
			getTransports: () => ['internal']
		},
		getClientExtensionResults: () => ({
			credProps: { rk: true },
			prf: prf ? { enabled: true, results: { first: prf } } : { enabled: true }
		})
	};
}

const creation = {
	challenge_id: 'c',
	options: {
		publicKey: {
			challenge: 'AQID',
			rp: { name: 'ash', id: 'localhost' },
			user: { id: 'AQID', name: 'dev', displayName: 'Dev' },
			pubKeyCredParams: [],
			authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
			extensions: { credProps: true }
		}
	}
};
const user = { user: { id: 'u', handle: 'dev' } };
const REPLIES: Record<string, unknown> = {
	'/api/auth/login/begin': {
		challenge_id: 'c',
		options: {
			publicKey: { challenge: 'AQID', userVerification: 'preferred', extensions: { uvm: true } }
		}
	},
	'/api/auth/login/finish': user,
	'/api/auth/confirm': { challenge_id: 'c', options: { publicKey: { challenge: 'AQID' } } },
	'/api/auth/enroll/begin': creation,
	'/api/auth/enroll/finish': user,
	'/api/auth/passkeys/begin': creation,
	'/api/auth/passkeys/finish': { passkey: { id: 'Bw' } },
	'/api/auth/passkeys/Bw/remove': null,
	'/api/auth/link': { url: 'https://ash/invite#t', expires_at: 9 }
};

interface Asked {
	userVerification?: string;
	authenticatorSelection?: Record<string, string>;
	extensions: { prf: { eval: { first: BufferSource } } } & Record<string, unknown>;
}

function stub(cred: unknown, finish = 200) {
	const asked: Asked[] = [];
	const sent: Record<string, string> = {};
	const answered: Record<string, string> = {};
	const prompt = async ({ publicKey }: { publicKey: Asked }) => {
		asked.push(publicKey);
		return cred;
	};
	vi.stubGlobal('fetch', async (path: string, init: { body?: string }) => {
		const done = path.endsWith('/finish');
		if (done) sent[path] = init.body ?? '';
		else if (init.body?.includes('credential')) answered[path] = init.body;
		return new Response(JSON.stringify(REPLIES[path]), { status: done ? finish : 200 });
	});
	vi.stubGlobal('PublicKeyCredential', {});
	vi.stubGlobal('navigator', { userAgent: '', credentials: { get: prompt, create: prompt } });
	return { asked, sent, answered };
}

let stored: Map<string, string>;

beforeEach(() => {
	stored = new Map();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => stored.get(k) ?? null,
		setItem: (k: string, v: string) => void stored.set(k, v)
	});
});

afterEach(() => {
	takePrf();
	vi.unstubAllGlobals();
});

describe('a sign-in', () => {
	it("keeps the passkey's PRF output for one take, and stores its id", async () => {
		stub(assertion(7, UP | UV, OUTPUT));
		await auth.login();
		expect(list(takePrf())).toEqual(list(OUTPUT));
		expect(takePrf()).toBeNull();
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
	});

	it('asks for the output of `ashtwin umk v1`, with user verification required', async () => {
		const { asked } = stub(assertion(7, UP | UV));
		await auth.login();
		expect(asked[0]?.userVerification).toBe('required');
		expect(asked[0]?.extensions.uvm).toBe(true);
		const input = asked[0]?.extensions.prf.eval.first as Uint8Array;
		expect(new TextDecoder().decode(input)).toBe('ashtwin umk v1');
	});

	it("succeeds with a passkey that doesn't give an output", async () => {
		stub(assertion(7, UP | UV));
		expect(await auth.login()).toEqual(user.user);
		expect(takePrf()).toBeNull();
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
	});

	it('drops an output the passkey gave without verifying the user', async () => {
		stub(assertion(7, UP, OUTPUT));
		expect(await auth.login()).toEqual(user.user);
		expect(takePrf()).toBeNull();
	});

	it.each([
		['null', null],
		['a string', 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk'],
		['16 bytes', new Uint8Array(16).fill(9).buffer],
		['no bytes', new ArrayBuffer(0)]
	])('counts an output that is %s as none', async (_, first) => {
		stub(assertion(7, UP | UV, first));
		expect(await auth.login()).toEqual(user.user);
		expect(takePrf()).toBeNull();
	});

	it("succeeds with a password manager's credential that has no extension results", async () => {
		const { sent } = stub({ ...assertion(7, UP | UV), getClientExtensionResults: () => undefined });
		expect(await auth.login()).toEqual(user.user);
		expect(takePrf()).toBeNull();
		expect(sent['/api/auth/login/finish']).toBeDefined();
	});

	it('stores the id without the padding a password manager gave it', async () => {
		const response = {
			clientDataJSON: 'AQ',
			authenticatorData: 'AA',
			signature: 'Aw',
			userHandle: null
		};
		stub({
			...assertion(7, UP | UV, OUTPUT),
			toJSON: () => ({ id: 'Bw==', rawId: 'Bw==', type: 'public-key', response })
		});
		await auth.login();
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
		expect(list(takePrf())).toEqual(list(OUTPUT));
	});

	it('drops the output of an earlier sign-in', async () => {
		stub(assertion(7, UP | UV, OUTPUT));
		await auth.login();
		stub(assertion(8, UP | UV));
		await auth.login();
		expect(takePrf()).toBeNull();
		expect(stored.get(CREDENTIAL_KEY)).toBe('CA');
	});

	it('keeps nothing when the server refuses the passkey', async () => {
		stub(assertion(7, UP | UV, OUTPUT), 400);
		await expect(auth.login()).rejects.toThrow();
		expect(takePrf()).toBeNull();
		expect(stored.has(CREDENTIAL_KEY)).toBe(false);
	});

	it('succeeds when storage is blocked', async () => {
		stub(assertion(7, UP | UV, OUTPUT));
		vi.stubGlobal('localStorage', {
			setItem: () => {
				throw new DOMException('blocked', 'SecurityError');
			}
		});
		expect(await auth.login()).toEqual(user.user);
		expect(list(takePrf())).toEqual(list(OUTPUT));
	});
});

describe('an enroll', () => {
	it('keeps an output the passkey gave when it was created', async () => {
		const window = new Uint8Array(34).fill(5).fill(0, 0, 1).fill(0, 33);
		const { asked } = stub(attestation(7, UP | UV, window.subarray(1, 33)));
		await auth.enroll('token');
		expect(asked[0]?.authenticatorSelection).toEqual({
			residentKey: 'preferred',
			userVerification: 'required'
		});
		expect(asked[0]?.extensions.credProps).toBe(true);
		expect(asked[0]?.extensions.prf.eval.first).toBeDefined();
		expect(list(takePrf())).toEqual(Array(32).fill(5));
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
	});

	it('succeeds when the authenticator data cannot be read', async () => {
		const cred = attestation(7, UP | UV, OUTPUT);
		cred.response.getAuthenticatorData = () => {
			throw new TypeError('Illegal invocation');
		};
		stub(cred);
		expect(await auth.enroll('token')).toEqual(user.user);
		expect(takePrf()).toBeNull();
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
	});

	it('stores the id of a passkey that gave no output', async () => {
		stub(attestation(7, UP | UV));
		await auth.enroll('token');
		expect(takePrf()).toBeNull();
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
	});

	it('drops an output the passkey gave without verifying the user', async () => {
		stub(attestation(7, UP, OUTPUT));
		await auth.enroll('token');
		expect(takePrf()).toBeNull();
	});
});

describe('an added passkey', () => {
	it("leaves the stored id and doesn't give an output", async () => {
		stub(assertion(7, UP | UV));
		await auth.login();
		stub(attestation(8, UP | UV, OUTPUT));
		await auth.passkeys.add();
		expect(stored.get(CREDENTIAL_KEY)).toBe('Bw');
		expect(takePrf()).toBeNull();
	});

	it('leaves the use of the sign-in for its one take', async () => {
		stub(assertion(7, UP | UV, OUTPUT));
		await auth.login();
		stub(attestation(8, UP | UV));
		await auth.passkeys.add();
		expect(takeUse()).toMatchObject({ kind: 'login', id: 'Bw' });
		expect(takeUse()).toBeNull();
	});
});

describe('what the passkey gave, and the server cannot change', () => {
	it('a sign-in keeps the user id of the passkey for one take', async () => {
		const cred = assertion(7, UP | UV);
		cred.response.userHandle = new Uint8Array(16).fill(0xab).buffer;
		stub(cred);
		expect((await auth.login()).id).toBe('u');
		const use = takeUse();
		expect(use).toMatchObject({ kind: 'login', userId: 'abababab-abab-abab-abab-abababababab' });
		expect(takeUse()).toBeNull();
	});

	it('an enroll keeps the key that the browser read', async () => {
		const cred = attestation(7, UP | UV);
		Object.assign(cred.response, {
			getPublicKey: () => bytes(1, 2, 3),
			getPublicKeyAlgorithm: () => -7
		});
		stub(cred);
		await auth.enroll('token');
		expect(takeUse()).toMatchObject({ kind: 'enroll', made: { publicKey: 'AQID', alg: -7 } });
	});
});

describe('the finish routes', () => {
	it("don't get a PRF output, also from a passkey that gave one when it was created", async () => {
		const made = stub(attestation(7, UP | UV, OUTPUT));
		await auth.enroll('token');
		await auth.passkeys.add();
		const used = stub(assertion(7, UP | UV, OUTPUT));
		await auth.login();
		const sent = { ...made.sent, ...used.sent };
		expect(Object.keys(sent)).toEqual([
			'/api/auth/enroll/finish',
			'/api/auth/passkeys/finish',
			'/api/auth/login/finish'
		]);
		for (const body of Object.values(sent)) expect(body).not.toContain('prf');
		expect(JSON.parse(sent['/api/auth/enroll/finish'] ?? '').credential.extensions).toEqual({
			credProps: { rk: true }
		});
	});
});

describe("the routes that take an older passkey's answer", () => {
	it("don't get a PRF output, and the older passkey is asked for none", async () => {
		const { asked, answered } = stub(assertion(7, UP | UV, OUTPUT));
		await auth.passkeys.add();
		await auth.passkeys.remove('Bw');
		await auth.link();
		expect(Object.keys(answered)).toEqual([
			'/api/auth/passkeys/begin',
			'/api/auth/passkeys/Bw/remove',
			'/api/auth/link'
		]);
		for (const body of Object.values(answered)) expect(body).not.toContain('prf');
		expect(asked[0]?.extensions).toBeUndefined();
	});
});

describe('the words for a failure', () => {
	const REACH = "Couldn't reach the server. Check your connection and try again.";

	it('are none for a passkey prompt that the person closed, and none of the browser', () => {
		const closed = new AuthError(
			0,
			'cancelled',
			'The operation is not allowed.',
			'NotAllowedError'
		);
		expect(words(closed)).toBe('');
		expect(detailOf(closed)).toBeUndefined();
	});

	it("keep the browser's own words for a prompt that failed another way", () => {
		const exists = new AuthError(0, 'credential_exists', 'excluded', 'InvalidStateError: excluded');
		expect(words(exists)).toBe(
			'This device already has a passkey for this account. Sign in instead.'
		);
		expect(detailOf(exists)).toBe('InvalidStateError: excluded');
	});

	it.each([502, 503, 504])('say the server is out of reach when a proxy answers %i', (status) => {
		expect(words(new AuthError(status, 'unknown', 'Bad Gateway'))).toBe(REACH);
		expect(words(new AuthError(0, 'network', 'Failed to fetch'))).toBe(REACH);
	});

	it("are the server's own for an error it explains, and for a 500 with no body", () => {
		expect(words(new AuthError(500, 'internal', 'It broke.'))).toBe('It broke.');
		expect(words(new AuthError(500, 'unknown', 'Internal Server Error'))).toBe(
			'Internal Server Error'
		);
		expect(words(new AuthError(404, 'unknown', 'Not Found'))).toBe(
			'Sign-in is not enabled on this server.'
		);
		expect(words(new Error('boom'))).toBe('Something went wrong. Try again.');
	});
});

describe('sign-out', () => {
	it("removes the passkey's id with the user's other keys", () => {
		expect(userKeys([CREDENTIAL_KEY])).toEqual([CREDENTIAL_KEY]);
	});
});
