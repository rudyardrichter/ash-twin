import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	AuthError,
	b64urlDecode,
	b64urlEncode,
	createAuth,
	decodeCreationOptions,
	decodeRequestOptions,
	encodeCredential,
	forServer,
	immediateSupported,
	uaLabel,
	type Auth,
	type CredentialJSON,
	type CredentialUse
} from './apert';

const bytes = (...xs: number[]) => new Uint8Array(xs).buffer;
const list = (b: unknown) => [...new Uint8Array(b as ArrayBuffer)];

describe('base64url', () => {
	it('encodes without padding in the url alphabet', () => {
		expect(b64urlEncode(bytes(0xfb, 0xff))).toBe('-_8');
		expect(b64urlEncode(bytes())).toBe('');
	});

	it('round-trips every byte value', () => {
		const all = new Uint8Array(256).map((_, i) => i);
		expect(list(b64urlDecode(b64urlEncode(all)))).toEqual([...all]);
	});

	it('encodes a view by its own window, not the whole buffer', () => {
		const view = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
		expect(list(b64urlDecode(b64urlEncode(view)))).toEqual([2, 3]);
	});

	it('decodes padded and standard-alphabet input too', () => {
		expect(list(b64urlDecode('+/8='))).toEqual([0xfb, 0xff]);
		expect(list(b64urlDecode('-_8'))).toEqual([0xfb, 0xff]);
	});
});

describe('manual option decoding', () => {
	it('turns the binary fields of creation options into buffers', () => {
		const o = decodeCreationOptions({
			challenge: 'AQID',
			rp: { id: 'ashtwin.net', name: 'Ash Twin' },
			user: { id: 'BAU', name: 'rr', displayName: 'Rudyard' },
			excludeCredentials: [{ type: 'public-key', id: 'Bg' }]
		});
		expect(list(o.challenge)).toEqual([1, 2, 3]);
		expect(list(o.user.id)).toEqual([4, 5]);
		expect(o.user.name).toBe('rr');
		expect(o.rp.id).toBe('ashtwin.net');
		expect(list(o.excludeCredentials?.[0]?.id)).toEqual([6]);
	});

	it('leaves an empty allow list for discoverable login', () => {
		const o = decodeRequestOptions({ challenge: 'AQID', allowCredentials: [] });
		expect(list(o.challenge)).toEqual([1, 2, 3]);
		expect(o.allowCredentials).toEqual([]);
	});
});

describe('credential encoding', () => {
	it('encodes an assertion by hand when toJSON is missing', () => {
		const j = encodeCredential({
			id: 'Bw',
			rawId: bytes(7),
			type: 'public-key',
			response: {
				clientDataJSON: bytes(1),
				authenticatorData: bytes(2),
				signature: bytes(3),
				userHandle: bytes(4)
			}
		});
		expect(j.rawId).toBe('Bw');
		expect(j.response).toMatchObject({
			clientDataJSON: 'AQ',
			authenticatorData: 'Ag',
			signature: 'Aw',
			userHandle: 'BA'
		});
		expect(j.clientExtensionResults).toEqual({});
	});

	it('sends a registration in the shape webauthn-rs reads', () => {
		const fromToJSON = {
			id: 'abc',
			rawId: 'abc',
			type: 'public-key',
			authenticatorAttachment: 'platform',
			response: {
				clientDataJSON: 'Y2Q',
				attestationObject: 'YW8',
				authenticatorData: 'YWQ',
				publicKey: 'cGs',
				publicKeyAlgorithm: -7,
				transports: ['internal', 'hybrid']
			},
			clientExtensionResults: { credProps: { rk: true }, credProtect: 3 }
		} as unknown as CredentialJSON;
		expect(forServer(fromToJSON)).toEqual({
			id: 'abc',
			rawId: 'abc',
			type: 'public-key',
			response: {
				clientDataJSON: 'Y2Q',
				attestationObject: 'YW8',
				transports: ['internal', 'hybrid']
			},
			extensions: { credProps: { rk: true } }
		});
	});

	it('sends an assertion with a missing user handle as null', () => {
		const out = forServer({
			id: 'abc',
			rawId: 'abc',
			type: 'public-key',
			response: {
				clientDataJSON: 'Y2Q',
				authenticatorData: 'YWQ',
				signature: 'c2c',
				userHandle: ''
			},
			clientExtensionResults: { appid: false }
		});
		expect(out.response).toEqual({
			clientDataJSON: 'Y2Q',
			authenticatorData: 'YWQ',
			signature: 'c2c',
			userHandle: null
		});
		expect(out.extensions).toEqual({ appid: false });
	});

	it('never sends a PRF result', () => {
		const out = forServer({
			id: 'abc',
			rawId: 'abc',
			type: 'public-key',
			response: { clientDataJSON: 'Y2Q', authenticatorData: 'YWQ', signature: 'c2c' },
			clientExtensionResults: { prf: { enabled: true, results: { first: 'c2VjcmV0' } } }
		});
		expect(out.extensions).toEqual({});
	});
});

describe('uaLabel', () => {
	const cases: [string, number, string][] = [
		[
			'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
			5,
			'iPhone · Safari'
		],
		[
			'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/129.0 Mobile/15E148 Safari/604.1',
			5,
			'iPhone · Chrome'
		],
		[
			'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
			5,
			'iPhone'
		],
		[
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
			5,
			'iPad · Safari'
		],
		[
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36',
			0,
			'Mac · Chrome'
		],
		[
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0',
			0,
			'Windows · Edge'
		],
		[
			'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36',
			5,
			'Android · Chrome'
		],
		[
			'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0',
			0,
			'Linux · Firefox'
		],
		['curl/8.0', 0, 'Browser']
	];
	it.each(cases)('%s', (ua, touch, label) => {
		expect(uaLabel(ua, touch)).toBe(label);
	});
});

describe('a failed passkey prompt', () => {
	afterEach(() => vi.unstubAllGlobals());

	it("keeps the browser's own error, which an extension's failures otherwise hide", async () => {
		const begin = {
			challenge_id: 'c',
			options: {
				publicKey: {
					challenge: 'AQID',
					rp: { name: 'ash', id: 'localhost' },
					user: { id: 'AQID', name: 'dev', displayName: 'Dev' },
					pubKeyCredParams: []
				}
			}
		};
		vi.stubGlobal('fetch', async () => new Response(JSON.stringify(begin)));
		vi.stubGlobal('PublicKeyCredential', {});
		vi.stubGlobal('navigator', {
			credentials: {
				create: () =>
					Promise.reject(new DOMException('The document is not focused.', 'NotAllowedError'))
			}
		});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const err = await createAuth({ base: '/api/auth' })
			.enroll('token')
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AuthError);
		expect((err as AuthError).code).toBe('cancelled');
		expect((err as AuthError).detail).toBe('NotAllowedError: The document is not focused.');
	});
});

describe("a host that doesn't set `prf`", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("leaves the server's options alone, and still says which passkey answered", async () => {
		const begin = {
			challenge_id: 'c',
			options: { publicKey: { challenge: 'AQID', userVerification: 'preferred' } }
		};
		vi.stubGlobal('fetch', async (path: string) =>
			Response.json(path.endsWith('/begin') ? begin : { user: { handle: 'dev' } })
		);
		vi.stubGlobal('PublicKeyCredential', {});
		const asked: PublicKeyCredentialRequestOptions[] = [];
		vi.stubGlobal('navigator', {
			credentials: {
				get: async ({ publicKey }: { publicKey: PublicKeyCredentialRequestOptions }) => {
					asked.push(publicKey);
					const authenticatorData = new Uint8Array(37).fill(0x05);
					return {
						id: 'Bw',
						rawId: bytes(7),
						type: 'public-key',
						response: { clientDataJSON: bytes(1), authenticatorData, signature: bytes(3) },
						getClientExtensionResults: () => ({})
					};
				}
			}
		});
		const uses: unknown[] = [];
		const auth = createAuth({ base: '/api/auth', onCredential: (use) => uses.push(use) });
		await auth.login();
		expect(asked[0]?.userVerification).toBe('preferred');
		expect(asked[0]?.extensions).toBeUndefined();
		expect(uses).toEqual([{ id: 'Bw', prf: null, kind: 'login', userId: null }]);
	});
});

const base = '/api/auth';
const older = {
	publicKey: { challenge: 'AQID', allowCredentials: [{ type: 'public-key', id: 'Bg' }] }
};
const creation = {
	publicKey: {
		challenge: 'AQID',
		rp: { name: 'ash', id: 'localhost' },
		user: { id: 'AQID', name: 'dev', displayName: 'Dev' },
		pubKeyCredParams: [],
		excludeCredentials: [{ type: 'public-key', id: 'Bg' }]
	}
};
const row = {
	id: 'Bg',
	label: 'Mac',
	created_at: 1,
	last_used_at: null,
	publicKey: 'c3BraQ',
	alg: -7
};

type Prompt = () => Promise<unknown>;

interface Server {
	has?: string[] | null;
	life?: number;
}

const answer: Prompt = async () => ({
	id: 'Bw',
	rawId: bytes(7),
	type: 'public-key',
	response: {
		clientDataJSON: bytes(1),
		attestationObject: bytes(2),
		authenticatorData: new Uint8Array(37).buffer,
		signature: bytes(3)
	},
	getClientExtensionResults: () => ({})
});
const fails =
	(name: string): Prompt =>
	() =>
		Promise.reject(new DOMException(name, name));
const closed = fails('NotAllowedError');

/** Reads `prompts` and `server` at each call, so a test can change them
    between two calls. */
function fake(prompts: { get?: Prompt; create?: Prompt } = {}, server: Server = {}) {
	const log: string[] = [];
	const bodies: Record<string, unknown> = {};
	const requests: CredentialRequestOptions[] = [];
	const creations: CredentialCreationOptions[] = [];
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		const path = url.replace(base, '');
		log.push(`${init.method} ${path}`);
		bodies[path] = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
		if (path === '/passkeys') {
			if (server.has === null) return Response.json({ error: 'unauthenticated' }, { status: 401 });
			return Response.json((server.has ?? [row.id]).map((id) => ({ ...row, id })));
		}
		if (path === '/confirm' || path === '/login/begin')
			return Response.json({ challenge_id: 'older', options: older });
		if (path.endsWith('/begin')) {
			const publicKey = { ...creation.publicKey, timeout: server.life ?? 300_000 };
			return Response.json({ challenge_id: 'new', options: { publicKey } });
		}
		if (path === '/passkeys/finish') return Response.json({ passkey: row });
		if (path === '/link') return Response.json({ url: 'https://ash/invite#t', expires_at: 9 });
		if (path.endsWith('/finish')) return Response.json({ user: { handle: 'dev' } });
		return new Response(null, { status: 204 });
	});
	vi.stubGlobal('PublicKeyCredential', {
		getClientCapabilities: async () => ({ immediateGet: true })
	});
	vi.stubGlobal('navigator', {
		userAgent: '',
		credentials: {
			get: (options: CredentialRequestOptions) => {
				log.push('get');
				requests.push(options);
				return (prompts.get ?? answer)();
			},
			create: (options: CredentialCreationOptions) => {
				log.push('create');
				creations.push(options);
				return (prompts.create ?? answer)();
			}
		}
	});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	return { log, bodies, requests, creations };
}

describe('a passkey row', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('has the public key and its algorithm', async () => {
		fake();
		const auth = createAuth({ base });
		expect(await auth.passkeys.list()).toEqual([row]);
		expect(await auth.passkeys.add()).toMatchObject({ publicKey: 'c3BraQ', alg: -7 });
	});
});

describe('what a passkey gives, whatever the server answers', () => {
	afterEach(() => vi.unstubAllGlobals());

	const assertion =
		(userHandle: ArrayBuffer | null): Prompt =>
		async () => ({
			id: 'Bw',
			rawId: bytes(7),
			type: 'public-key',
			response: {
				clientDataJSON: bytes(1),
				authenticatorData: new Uint8Array(37).buffer,
				signature: bytes(3),
				userHandle
			},
			getClientExtensionResults: () => ({})
		});
	const attestation =
		(key: Record<string, unknown>): Prompt =>
		async () => ({
			id: 'Bw',
			rawId: bytes(7),
			type: 'public-key',
			response: { clientDataJSON: bytes(1), attestationObject: bytes(2), ...key },
			getClientExtensionResults: () => ({})
		});

	async function uses(prompts: Parameters<typeof fake>[0], run: (auth: Auth) => Promise<unknown>) {
		fake(prompts);
		const got: CredentialUse[] = [];
		await run(createAuth({ base, onCredential: (use) => got.push(use) }));
		return got;
	}

	it('a sign-in gives the user handle of the passkey, in the form of a user id', async () => {
		const handle = new Uint8Array(16).map((_, i) => i * 17).buffer;
		expect(await uses({ get: assertion(handle) }, (auth) => auth.login())).toEqual([
			{ id: 'Bw', prf: null, kind: 'login', userId: '00112233-4455-6677-8899-aabbccddeeff' }
		]);
	});

	it.each([
		['no user handle', null],
		['a user handle of 15 bytes', new Uint8Array(15).buffer],
		['a user handle of 17 bytes', new Uint8Array(17).buffer]
	])("a sign-in with %s doesn't give a user id", async (_, handle) => {
		const [use] = await uses({ get: assertion(handle) }, (auth) => auth.login());
		expect(use).toEqual({ id: 'Bw', prf: null, kind: 'login', userId: null });
	});

	it('an enroll and an added passkey give the key that the browser read', async () => {
		const create = attestation({
			getPublicKey: () => bytes(1, 2, 3),
			getPublicKeyAlgorithm: () => -8
		});
		const made = { publicKey: 'AQID', alg: -8 };
		expect(await uses({ create }, (auth) => auth.enroll('token'))).toEqual([
			{ id: 'Bw', prf: null, kind: 'enroll', made }
		]);
		// The fake server lists another key and another algorithm for the added passkey.
		expect(await uses({ create }, (auth) => auth.passkeys.add())).toEqual([
			{ id: 'Bw', prf: null, kind: 'add', made }
		]);
	});

	const keyless: [string, Record<string, unknown>][] = [
		['has no key', { getPublicKey: () => null, getPublicKeyAlgorithm: () => -7 }],
		['has no algorithm', { getPublicKey: () => bytes(1) }],
		[
			'throws at the read',
			{
				getPublicKey: () => {
					throw new TypeError('Illegal invocation');
				}
			}
		]
	];
	it.each(keyless)("an enroll doesn't give a key when the browser %s", async (_, key) => {
		const [use] = await uses({ create: attestation(key) }, (auth) => auth.enroll('token'));
		expect(use).toEqual({ id: 'Bw', prf: null, kind: 'enroll', made: null });
	});
});

describe('a sign-in that asks at once', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('is the only one that sets uiMode', async () => {
		const { requests } = fake();
		await createAuth({ base }).login({ immediate: true });
		await createAuth({ base }).login();
		expect(requests[0]).toMatchObject({ uiMode: 'immediate' });
		expect(requests[1]).not.toHaveProperty('uiMode');
	});

	it('is cancelled when the device has no passkey, as when the person closes the sheet', async () => {
		fake({ get: closed });
		const login = createAuth({ base }).login({ immediate: true });
		await expect(login).rejects.toMatchObject({ code: 'cancelled' });
	});

	it('asks nothing in a browser that cannot ask at once', async () => {
		const { log } = fake();
		vi.stubGlobal('PublicKeyCredential', {});
		expect(await immediateSupported()).toBe(false);
		const login = createAuth({ base }).login({ immediate: true });
		await expect(login).rejects.toMatchObject({ code: 'webauthn' });
		expect(log).toEqual([]);
	});
});

describe("an enroll with a link's invite", () => {
	afterEach(() => vi.unstubAllGlobals());

	it('gives the browser the passkeys of the account, and says when the device has one', async () => {
		const { creations } = fake({ create: fails('InvalidStateError') });
		const enroll = createAuth({ base }).enroll('token');
		await expect(enroll).rejects.toMatchObject({ code: 'credential_exists' });
		expect(creations[0]?.publicKey?.excludeCredentials?.map((c) => list(c.id))).toEqual([[6]]);
	});
});

describe('a change to the passkeys of an account', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const changes: [string, (auth: Auth) => Promise<unknown>, string, string[]][] = [
		['add', (auth) => auth.passkeys.add(), '/passkeys/begin', ['create', 'POST /passkeys/finish']],
		['remove', (auth) => auth.passkeys.remove('Bw'), '/passkeys/Bw/remove', []],
		['link', (auth) => auth.link(), '/link', []]
	];

	it.each(changes)('%s asks an older passkey before its request', async (_, change, path, then) => {
		const { log, bodies, requests } = fake();
		await change(createAuth({ base, prf: bytes(1) }));
		expect(log).toEqual(['POST /confirm', 'get', `POST ${path}`, ...then]);
		expect(bodies[path]).toMatchObject({ challenge_id: 'older', credential: { rawId: 'Bw' } });
		expect(requests[0]?.publicKey?.allowCredentials).toHaveLength(1);
		expect(requests[0]?.publicKey?.extensions).toBeUndefined();
	});

	it.each(changes)("%s doesn't send a request after a closed prompt", async (_, change) => {
		const { log } = fake({ get: closed });
		await expect(change(createAuth({ base }))).rejects.toMatchObject({ code: 'cancelled' });
		expect(log).toEqual(['POST /confirm', 'get']);
	});

	const FIRST = ['POST /confirm', 'get', 'POST /passkeys/begin', 'create'];

	async function begun(server: Server = {}) {
		vi.useFakeTimers({ toFake: ['Date'] });
		const prompts: { create?: Prompt } = { create: closed };
		const faked = fake(prompts, server);
		const auth = createAuth({ base });
		await expect(auth.passkeys.add()).rejects.toMatchObject({ code: 'cancelled' });
		expect(faked.log).toEqual(FIRST);
		faked.log.length = 0;
		prompts.create = answer;
		return { auth, prompts, server, ...faked };
	}

	it('keeps the request of an add whose second prompt failed, for two minutes', async () => {
		const { auth, prompts, log, creations } = await begun();
		vi.setSystemTime(Date.now() + 119_999);
		await auth.passkeys.add();
		expect(log).toEqual(['GET /passkeys', 'create', 'POST /passkeys/finish']);
		expect(creations[1]?.publicKey?.timeout).toBe(300_000 - 119_999 - 10_000);

		// The finish spent that request.
		log.length = 0;
		prompts.create = closed;
		await expect(auth.passkeys.add()).rejects.toMatchObject({ code: 'cancelled' });
		expect(log).toEqual(FIRST);

		log.length = 0;
		vi.setSystemTime(Date.now() + 120_000);
		await expect(auth.passkeys.add()).rejects.toMatchObject({ code: 'cancelled' });
		expect(log).toEqual(FIRST);
	});

	it.each([
		[180_000, 59_999, ['GET /passkeys', 'create']],
		[180_000, 60_001, FIRST],
		[120_000, 1, FIRST]
	])(
		'only keeps it while a challenge of %d ms has two more minutes, as at %d ms',
		async (life, age, asks) => {
			const { auth, log } = await begun({ life });
			vi.setSystemTime(Date.now() + age);
			await auth.passkeys.add();
			expect(log).toEqual([...asks, 'POST /passkeys/finish']);
		}
	);

	it.each([
		['one was added elsewhere', ['Bg', 'Cg']],
		['one was removed', ['Cg']],
		['another person signed in', ['Dg']]
	])('begins again when the passkeys of the account changed: %s', async (_, has) => {
		const { auth, server, log } = await begun();
		server.has = has;
		await auth.passkeys.add();
		expect(log).toEqual(['GET /passkeys', ...FIRST, 'POST /passkeys/finish']);
	});

	it('asks no passkey when the session ended', async () => {
		const { auth, server, log } = await begun();
		server.has = null;
		await expect(auth.passkeys.add()).rejects.toMatchObject({ status: 401 });
		expect(log).toEqual(['GET /passkeys']);
	});

	it('drops the kept request at a sign-out', async () => {
		const { auth, log } = await begun();
		await auth.logout();
		log.length = 0;
		await auth.passkeys.add();
		expect(log).toEqual([...FIRST, 'POST /passkeys/finish']);
	});
});

describe('a host that gives its function for a prompt', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('gets every request, and the browser gets none from the module', async () => {
		const { log } = fake();
		const through: CredentialRequestOptions[] = [];
		const auth = createAuth({
			base,
			get: (options) => {
				through.push(options);
				return answer() as Promise<Credential>;
			}
		});
		await auth.login();
		await auth.login({ immediate: true });
		await auth.passkeys.add();
		await auth.passkeys.remove('Bw');
		await auth.link();
		expect(through).toHaveLength(5);
		expect(through[1]).toMatchObject({ uiMode: 'immediate' });
		expect(log).not.toContain('get');
	});
});
