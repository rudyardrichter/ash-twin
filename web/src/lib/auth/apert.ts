// Vendored from apert's client/src/apert.ts. Edit it there, then copy it here.
export interface User {
	id: string;
	handle: string;
	display_name: string;
	created_at: number;
	disabled_at: number | null;
}

export interface Me {
	user: User;
	session: { id: string; label: string; created_at: number };
}

/** Show the account before the user enrolls. Someone can send their own link, and
    the user would then work in the sender's account. */
export interface InvitePreview {
	handle: string;
	display_name: string;
	purpose: string;
	/** Unix ms. */
	expires_at: number;
}

export interface SessionInfo {
	id: string;
	label: string;
	created_at: number;
	last_seen_at: number;
	current: boolean;
}

export interface PasskeyInfo {
	/** Base64url. */
	id: string;
	label: string;
	created_at: number;
	last_used_at: number | null;
	/** SPKI in DER, base64url. */
	publicKey: string;
	/** The COSE algorithm of `publicKey`. */
	alg: number;
}

/** What the approval page must show. */
export interface Approval {
	account: { handle: string; display_name: string };
	/** The client chose its name, so show `host` with it, and put the name in a
	    `<bdi>` element. `host` is null for a client that the admin described. */
	client: { id: string; name: string; host: string | null };
	/** The host that gets the code, or null when this page shows it. */
	redirect_host: string | null;
	resource: string;
	/** What the app will be able to do. */
	description: string;
	/** Seconds. */
	grant_expires_in: number;
	/** Show the text of each from `approvalWarnings`. */
	warnings: ApprovalWarning[];
}

export type ApprovalWarning = 'confirm_you_started_this' | 'local_app' | 'paste';

/** These stop an attacker from talking a user into approving an app, so the page
    must show them. */
export const approvalWarnings: Record<ApprovalWarning, string> = {
	confirm_you_started_this: 'Only approve this if you started it yourself just now.',
	local_app:
		"We can't check that this is really the app it says it is, because it runs on your computer. If the next page doesn't load, don't share its address with anyone. They could use it to connect to your account.",
	paste:
		'Only paste the code into a program that you started, on a computer that you control. Never send it to anyone.'
};

/** With `automatic` false, show a link to `host` instead of navigating. */
export interface ReturnTo {
	url: string;
	host: string;
	automatic: boolean;
}

/** An app that a user connected. */
export interface ConnectedApp {
	id: string;
	client_id: string;
	client_name: string;
	resource: string;
	created_at: number;
	expires_at: number;
	last_used_at: number | null;
	/** Set when the server disconnected the app because its token was used twice, so
	    someone else may have it. Tell the user, or they connect the app again without
	    knowing. */
	reuse_detected_at: number | null;
}

export interface InviteLink {
	url: string;
	expiresAt: number;
}

/** Server codes, plus the ones this module raises: `unknown` with the HTTP
    status, the rest with status 0. */
export type AuthErrorCode =
	| 'malformed'
	| 'unauthenticated'
	| 'challenge_expired'
	| 'credential_rejected'
	| 'user_disabled'
	| 'origin_rejected'
	| 'not_found'
	| 'handle_taken'
	| 'last_passkey'
	| 'refused'
	| 'unknown_client'
	| 'approval_changed'
	| 'framed'
	| 'invite_expired'
	| 'invite_used'
	| 'rate_limited'
	| 'cancelled'
	| 'credential_exists'
	| 'webauthn'
	| 'network'
	| 'unknown';

export class AuthError extends Error {
	readonly status: number;
	readonly code: AuthErrorCode | (string & {});
	/** The browser's error, `Name: message`, when a passkey prompt failed. */
	readonly detail?: string;

	constructor(status: number, code: string, message: string, detail?: string) {
		super(message);
		this.name = 'AuthError';
		this.status = status;
		this.code = code;
		this.detail = detail;
	}
}

export interface Auth {
	supported(): boolean;
	inspectInvite(token: string): Promise<InvitePreview>;
	/** Rejects with `credential_exists` when the device has a passkey of the account. */
	enroll(token: string, opts?: { label?: string }): Promise<User>;
	/** With `immediate`, the browser only prompts when the device has a passkey for
	    the site. It rejects with `cancelled` both when the device has none and when
	    the person closes the prompt, and with `webauthn` where
	    `immediateSupported()` returns false. */
	login(opts?: { immediate?: boolean }): Promise<User>;
	/** null when signed out. */
	me(): Promise<Me | null>;
	logout(): Promise<void>;
	/** `add` and `remove` first confirm with a passkey that the account already
	    has, as `link` does. `add` skips that when it reuses the challenge of an
	    add that didn't finish.
	    `remove` also signs out the sessions that the passkey started, except
	    this one, and disconnects the apps that it approved. */
	passkeys: {
		list(): Promise<PasskeyInfo[]>;
		add(opts?: { label?: string }): Promise<PasskeyInfo>;
		remove(id: string): Promise<void>;
		rename(id: string, label: string): Promise<void>;
	};
	/** `revokeOthers` also disconnects every app and cancels unused links. Passkeys
	    keep working. */
	sessions: {
		list(): Promise<SessionInfo[]>;
		revoke(id: string): Promise<void>;
		revokeOthers(): Promise<void>;
	};
	/** A link to add another device of this user. Whoever opens it gets a permanent
	    passkey for the account, so show it as a QR code that your own page draws, and
	    don't send it anywhere. */
	link(): Promise<InviteLink>;
	/** `query` is the approval page's `location.search`; pass it on without reading
	    it. */
	oauth: {
		inspect(query: string): Promise<{ ask: Approval } | { return: ReturnTo }>;
		/** `shown` is the approval that the user saw. Rejects with
		    `approval_changed` when the request no longer matches it. */
		approve(query: string, shown: Approval): Promise<{ return: ReturnTo } | { paste: string }>;
		/** null when the app can't get an answer. */
		deny(query: string): Promise<ReturnTo | null>;
	};
	apps: {
		list(): Promise<ConnectedApp[]>;
		disconnect(id: string): Promise<void>;
	};
}

/** The server can't change `userId` or `made` once a passkey exists. It
    chooses the user handle when one is made. */
export type CredentialUse = {
	/** Base64url, as `PasskeyInfo.id` has it. */
	id: string;
	/** 32 bytes, or null when the passkey gave none or didn't verify the user. */
	prf: ArrayBuffer | null;
} & (
	| {
			kind: 'login';
			/** The dashed form of the passkey's user handle, as `User.id` has it. Null
			    when the authenticator gave none, or one that isn't 16 bytes. */
			userId: string | null;
	  }
	| {
			kind: 'enroll' | 'add';
			/** Null where the browser doesn't give a key. */
			made: Pick<PasskeyInfo, 'publicKey' | 'alg'> | null;
	  }
);

export interface AuthOptions {
	/** Where the host mounts the auth router, such as `/api/auth`. Requests only
	    send the cookie when this is on the page's origin. */
	base: string;
	/** What each passkey evaluates with the PRF extension. */
	prf?: BufferSource;
	/** Called after each enroll, login and added passkey that the server
	    accepted, and not awaited. A throw from it rejects that call. */
	onCredential?: (use: CredentialUse) => void;
	/** Replaces every call of `navigator.credentials.get`, so a host can reject a
	    challenge that it wouldn't sign. */
	get?: (options: CredentialRequestOptions) => Promise<Credential | null>;
}

/** Where this returns false, the browser would ignore `uiMode` and show its
    full prompt. */
export async function immediateSupported(): Promise<boolean> {
	try {
		return (await native().getClientCapabilities?.call(PublicKeyCredential))?.immediateGet === true;
	} catch {
		return false;
	}
}

/** How long the server accepts a confirmation from a passkey that the account
    already has. */
const CONFIRM_MS = 2 * 60 * 1000;

const FINISH_MS = 10 * 1000;

export function createAuth({
	base,
	prf,
	onCredential,
	get = (options) => navigator.credentials.get(options)
}: AuthOptions): Auth {
	const root = base.replace(/\/+$/, '');
	let begun: { challenge: Creation; at: number } | null = null;

	async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
		let res: Response;
		try {
			res = await fetch(root + path, {
				method,
				credentials: 'same-origin',
				headers: { 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body)
			});
		} catch (e) {
			throw new AuthError(0, 'network', messageOf(e));
		}
		if (!res.ok) {
			let code = 'unknown';
			let message = res.statusText;
			try {
				const b = (await res.json()) as { error?: string; message?: string };
				code = b.error ?? code;
				message = b.message ?? message;
			} catch {
				// A proxy or a missing route can answer with a body that isn't JSON.
			}
			throw new AuthError(res.status, code, message);
		}
		if (res.status === 204) {
			await res.arrayBuffer();
			return undefined as T;
		}
		return (await res.json()) as T;
	}

	const enc = encodeURIComponent;

	/** Run whatever can throw on a password manager's credential before
	    `finish`. Once the server accepts a ceremony, this can then only fail
	    if `onCredential` throws. */
	async function submit<T>(
		kind: CredentialUse['kind'],
		cred: PublicKeyCredential,
		finish: (credential: CredentialJSON) => Promise<T>
	): Promise<T> {
		const json = credentialJSON(cred);
		// `PasskeyInfo.id` has no padding, and a password manager's `rawId` can.
		const id = b64urlEncode(b64urlDecode(json.rawId));
		const prf = prfOutput(cred);
		const use: CredentialUse =
			kind === 'login'
				? { id, prf, kind, userId: userIdOf(json) }
				: { id, prf, kind, made: madeKey(cred) };
		// A finish spends the kept challenge, or signs another person in.
		begun = null;
		const out = await finish(forServer(json));
		onCredential?.(use);
		return out;
	}

	interface Proof {
		challenge_id: string;
		credential: CredentialJSON;
	}

	/** The server accepts this proof once. */
	async function confirm(): Promise<Proof> {
		return sign(await call<Challenge<{ publicKey: RequestOptionsJSON }>>('POST', '/confirm'));
	}

	async function sign({
		challenge_id,
		options
	}: Challenge<{ publicKey: RequestOptionsJSON }>): Promise<Proof> {
		const cred = await ceremony(() => get({ publicKey: requestOptions(options.publicKey) }));
		return { challenge_id, credential: forServer(credentialJSON(cred)) };
	}

	/** A passkey made for a request that the server then rejects stays on the
	    device, and no account has it. One made with a stale `excludeCredentials`
	    can replace a passkey of the account on its authenticator. */
	async function kept(): Promise<Creation | null> {
		const was = begun;
		if (was === null) return null;
		const { challenge_id, options } = was.challenge;
		// The server gives the lifetime of a challenge as the prompt's timeout.
		const left = () => was.at + Number(options.publicKey.timeout) - Date.now();
		const good = () => begun === was && Date.now() - was.at < CONFIRM_MS && left() >= CONFIRM_MS;
		if (!good()) return null;
		const excluded = (options.publicKey.excludeCredentials ?? []).map((c) => c.id);
		const has = (await call<PasskeyInfo[]>('GET', '/passkeys')).map((p) => p.id);
		const same = has.length === excluded.length && has.every((id) => excluded.includes(id));
		if (!same || !good()) return null;
		const publicKey = { ...options.publicKey, timeout: left() - FINISH_MS };
		return { challenge_id, options: { publicKey } };
	}

	async function addBegin(): Promise<Creation> {
		const again = await kept();
		if (again) return again;
		const answer = await confirm();
		// Take the time before the request, so the server's challenge can't
		// expire before `at` plus its timeout.
		const at = Date.now();
		const challenge = await call<Creation>('POST', '/passkeys/begin', answer);
		begun = { challenge, at };
		return challenge;
	}

	async function register(
		kind: 'enroll' | 'add',
		begin: () => Promise<Creation>,
		finish: (challenge_id: string, credential: CredentialJSON) => Promise<unknown>
	) {
		const { challenge_id, options } = await begin();
		const cred = await ceremony(() =>
			navigator.credentials.create({ publicKey: creationOptions(options.publicKey, prf) })
		);
		return submit(kind, cred, (credential) => finish(challenge_id, credential));
	}

	return {
		supported() {
			return typeof PublicKeyCredential !== 'undefined' && !!globalThis.navigator?.credentials;
		},

		inspectInvite(token) {
			return call('POST', '/invite/inspect', { token });
		},

		async enroll(token, opts) {
			const label = opts?.label ?? defaultLabel();
			const out = (await register(
				'enroll',
				() => call('POST', '/enroll/begin', { token }),
				(challenge_id, credential) =>
					call('POST', '/enroll/finish', { token, challenge_id, credential, label })
			)) as { user: User };
			return out.user;
		},

		async login(opts) {
			const immediate = opts?.immediate === true;
			if (immediate && !(await immediateSupported()))
				throw new AuthError(0, 'webauthn', 'This browser cannot ask for a passkey at once.');
			const { challenge_id, options } = await call<Challenge<{ publicKey: RequestOptionsJSON }>>(
				'POST',
				'/login/begin'
			);
			const publicKey = requestOptions(options.publicKey, prf);
			// The server's `mediation` is ignored, so a button press gets the modal
			// prompt.
			const request = immediate ? { publicKey, uiMode: 'immediate' } : { publicKey };
			const cred = await ceremony(() => get(request));
			const out = await submit('login', cred, (credential) =>
				call<{ user: User }>('POST', '/login/finish', { challenge_id, credential })
			);
			return out.user;
		},

		async me() {
			try {
				return await call<Me>('GET', '/me');
			} catch (e) {
				if (e instanceof AuthError && e.status === 401) return null;
				throw e;
			}
		},

		logout() {
			begun = null;
			return call('POST', '/logout');
		},

		passkeys: {
			list: () => call('GET', '/passkeys'),
			async add(opts) {
				const label = opts?.label ?? defaultLabel();
				const out = (await register('add', addBegin, (challenge_id, credential) =>
					call('POST', '/passkeys/finish', { challenge_id, credential, label })
				)) as { passkey: PasskeyInfo };
				return out.passkey;
			},
			remove: async (id) => call('POST', `/passkeys/${enc(id)}/remove`, await confirm()),
			rename: (id, label) => call('PATCH', `/passkeys/${enc(id)}`, { label })
		},

		sessions: {
			list: () => call('GET', '/sessions'),
			revoke: (id) => call('DELETE', `/sessions/${enc(id)}`),
			revokeOthers: () => call('POST', '/sessions/revoke-others')
		},

		async link() {
			const out = await call<{ url: string; expires_at: number }>('POST', '/link', await confirm());
			return { url: out.url, expiresAt: out.expires_at };
		},

		oauth: {
			async inspect(query) {
				if (window.top !== window.self)
					throw new AuthError(0, 'framed', 'Open this page in its own window.');
				return call('POST', '/oauth/inspect', { query });
			},
			async approve(query, shown) {
				const begun = await call<Challenge<{ publicKey: RequestOptionsJSON }>>(
					'POST',
					'/oauth/begin',
					{ query, shown }
				);
				return call('POST', '/oauth/finish', await sign(begun));
			},
			deny: async (query) =>
				(await call<{ return: ReturnTo | null }>('POST', '/oauth/deny', { query })).return
		},

		apps: {
			list: () => call('GET', '/apps'),
			disconnect: (id) => call('DELETE', `/apps/${enc(id)}`)
		}
	};
}

interface Challenge<O> {
	challenge_id: string;
	options: O;
}

type Creation = Challenge<{ publicKey: CreationOptionsJSON }>;

interface DescriptorJSON {
	type: string;
	id: string;
	transports?: string[];
}

export interface CreationOptionsJSON {
	challenge: string;
	user: { id: string; name: string; displayName: string };
	excludeCredentials?: DescriptorJSON[];
	[k: string]: unknown;
}

export interface RequestOptionsJSON {
	challenge: string;
	allowCredentials?: DescriptorJSON[];
	[k: string]: unknown;
}

export interface CredentialJSON {
	id: string;
	rawId: string;
	type: string;
	response: {
		clientDataJSON: string;
		attestationObject?: string;
		transports?: string[];
		authenticatorData?: string;
		signature?: string;
		userHandle?: string | null;
	};
	clientExtensionResults?: Record<string, unknown>;
	extensions?: Record<string, unknown>;
}

interface NativeJSON {
	parseCreationOptionsFromJSON?: (o: unknown) => PublicKeyCredentialCreationOptions;
	parseRequestOptionsFromJSON?: (o: unknown) => PublicKeyCredentialRequestOptions;
	getClientCapabilities?: () => Promise<Record<string, boolean>>;
}

function native(): NativeJSON {
	return PublicKeyCredential as unknown as NativeJSON;
}

// A passkey gives a different PRF output when it hasn't verified the user.
function creationOptions(
	json: CreationOptionsJSON,
	prf?: BufferSource
): PublicKeyCredentialCreationOptions {
	const parse = native().parseCreationOptionsFromJSON;
	const o = parse ? parse.call(PublicKeyCredential, json) : decodeCreationOptions(json);
	if (prf === undefined) return o;
	return {
		...o,
		authenticatorSelection: { ...o.authenticatorSelection, userVerification: 'required' },
		extensions: { ...o.extensions, prf: { eval: { first: prf } } }
	};
}

function requestOptions(
	json: RequestOptionsJSON,
	prf?: BufferSource
): PublicKeyCredentialRequestOptions {
	const parse = native().parseRequestOptionsFromJSON;
	const o = parse ? parse.call(PublicKeyCredential, json) : decodeRequestOptions(json);
	if (prf === undefined) return o;
	return {
		...o,
		userVerification: 'required',
		extensions: { ...o.extensions, prf: { eval: { first: prf } } }
	};
}

const USER_VERIFIED = 0x04;

/** No host should derive a key from an unverified or wrong-length output. */
function prfOutput(cred: PublicKeyCredential): ArrayBuffer | null {
	try {
		const r = cred.response as {
			authenticatorData?: ArrayBuffer;
			getAuthenticatorData?: () => ArrayBuffer;
		};
		const flags = bytesOf(r.authenticatorData ?? r.getAuthenticatorData?.())?.[32] ?? 0;
		const bytes = bytesOf(cred.getClientExtensionResults?.()?.prf?.results?.first);
		if ((flags & USER_VERIFIED) === 0 || bytes?.byteLength !== 32) return null;
		return bytes.slice().buffer;
	} catch {
		// A password manager's credential can lack what a browser's has.
		return null;
	}
}

/** The server makes a passkey's user handle from the 16 bytes of the user's id. */
function userIdOf(json: CredentialJSON): string | null {
	try {
		const handle = json.response.userHandle;
		const bytes = handle ? new Uint8Array(b64urlDecode(handle)) : null;
		if (bytes?.length !== 16) return null;
		const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
		return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
	} catch {
		return null;
	}
}

function madeKey(cred: PublicKeyCredential): Pick<PasskeyInfo, 'publicKey' | 'alg'> | null {
	try {
		const r = cred.response as Partial<AuthenticatorAttestationResponse>;
		const key = r.getPublicKey?.();
		const alg = r.getPublicKeyAlgorithm?.();
		return key && typeof alg === 'number' ? { publicKey: b64urlEncode(key), alg } : null;
	} catch {
		return null;
	}
}

function descriptor(d: DescriptorJSON) {
	return { ...d, id: b64urlDecode(d.id) };
}

export function decodeCreationOptions(
	json: CreationOptionsJSON
): PublicKeyCredentialCreationOptions {
	return {
		...json,
		challenge: b64urlDecode(json.challenge),
		user: { ...json.user, id: b64urlDecode(json.user.id) },
		excludeCredentials: json.excludeCredentials?.map(descriptor)
	} as unknown as PublicKeyCredentialCreationOptions;
}

export function decodeRequestOptions(json: RequestOptionsJSON): PublicKeyCredentialRequestOptions {
	return {
		...json,
		challenge: b64urlDecode(json.challenge),
		allowCredentials: json.allowCredentials?.map(descriptor)
	} as unknown as PublicKeyCredentialRequestOptions;
}

function credentialJSON(cred: PublicKeyCredential): CredentialJSON {
	const toJSON = (cred as unknown as { toJSON?: () => CredentialJSON }).toJSON;
	if (typeof toJSON === 'function') {
		try {
			return toJSON.call(cred);
		} catch {
			// Some password-manager extensions return a credential whose toJSON throws.
		}
	}
	return encodeCredential(cred);
}

/** The subset of PublicKeyCredential that encodeCredential reads. */
export interface RawCredential {
	id: string;
	rawId: ArrayBuffer;
	type: string;
	response: {
		clientDataJSON: ArrayBuffer;
		attestationObject?: ArrayBuffer;
		authenticatorData?: ArrayBuffer;
		signature?: ArrayBuffer;
		userHandle?: ArrayBuffer | null;
		getTransports?: () => string[];
	};
	getClientExtensionResults?: () => Record<string, unknown>;
}

export function encodeCredential(cred: RawCredential | PublicKeyCredential): CredentialJSON {
	const c = cred as RawCredential;
	const r = c.response;
	const opt = (b: ArrayBuffer | null | undefined) => (b ? b64urlEncode(b) : undefined);
	return {
		id: c.id,
		rawId: b64urlEncode(c.rawId),
		type: c.type,
		response: {
			clientDataJSON: b64urlEncode(r.clientDataJSON),
			attestationObject: opt(r.attestationObject),
			transports: typeof r.getTransports === 'function' ? r.getTransports() : undefined,
			authenticatorData: opt(r.authenticatorData),
			signature: opt(r.signature),
			userHandle: opt(r.userHandle) ?? null
		},
		clientExtensionResults: c.getClientExtensionResults?.() ?? {}
	};
}

/** The body webauthn-rs deserializes. Its extension outputs are typed; a browser
    reporting an extension under a known key with an unexpected shape fails the
    whole credential. A PRF output is a secret that the server must never get. */
export function forServer(j: CredentialJSON): CredentialJSON {
	const r = j.response;
	const response: CredentialJSON['response'] =
		r.attestationObject !== undefined
			? {
					clientDataJSON: r.clientDataJSON,
					attestationObject: r.attestationObject,
					transports: r.transports
				}
			: {
					clientDataJSON: r.clientDataJSON,
					authenticatorData: r.authenticatorData,
					signature: r.signature,
					userHandle: r.userHandle || null
				};
	const ext = j.clientExtensionResults ?? j.extensions ?? {};
	const extensions: Record<string, unknown> = {};
	if (typeof ext.appid === 'boolean') extensions.appid = ext.appid;
	const rk = (ext.credProps as { rk?: unknown } | undefined)?.rk;
	if (typeof rk === 'boolean') extensions.credProps = { rk };
	return { id: j.id, rawId: j.rawId, type: j.type, response, extensions };
}

async function ceremony(run: () => Promise<Credential | null>): Promise<PublicKeyCredential> {
	let cred: Credential | null;
	try {
		cred = await run();
	} catch (e) {
		console.warn('passkey prompt failed:', e);
		const name = (e as { name?: unknown } | null)?.name;
		const detail = `${typeof name === 'string' ? name : 'Error'}: ${messageOf(e)}`;
		if (name === 'NotAllowedError' || name === 'AbortError')
			throw new AuthError(0, 'cancelled', messageOf(e), detail);
		if (name === 'InvalidStateError')
			throw new AuthError(0, 'credential_exists', messageOf(e), detail);
		throw new AuthError(0, 'webauthn', messageOf(e), detail);
	}
	if (!cred) throw new AuthError(0, 'cancelled', 'The passkey prompt was dismissed.');
	return cred as PublicKeyCredential;
}

function messageOf(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

function bytesOf(b: ArrayBuffer | ArrayBufferView): Uint8Array;
function bytesOf(b: unknown): Uint8Array | null;
function bytesOf(b: unknown): Uint8Array | null {
	if (b instanceof ArrayBuffer) return new Uint8Array(b);
	return ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : null;
}

export function b64urlEncode(buf: ArrayBuffer | ArrayBufferView): string {
	let bin = '';
	for (const b of bytesOf(buf)) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Accepts base64url or standard base64, padded or not. */
export function b64urlDecode(s: string): ArrayBuffer {
	const std = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
	const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out.buffer;
}

function defaultLabel(): string {
	const nav = globalThis.navigator;
	return nav ? uaLabel(nav.userAgent, nav.maxTouchPoints ?? 0) : 'Browser';
}

const DEVICES: [RegExp, string][] = [
	[/iPhone|iPod/, 'iPhone'],
	[/iPad/, 'iPad'],
	[/Android/, 'Android'],
	[/CrOS/, 'Chromebook'],
	[/Macintosh|Mac OS X/, 'Mac'],
	[/Windows/, 'Windows'],
	[/Linux/, 'Linux']
];

// Order matters; Edge and Opera also send Chrome, and Chrome also sends Safari.
const BROWSERS: [RegExp, string][] = [
	[/Edg(A|iOS)?\//, 'Edge'],
	[/Firefox\/|FxiOS\//, 'Firefox'],
	[/OPR\/|OPiOS\//, 'Opera'],
	[/Chrome\/|CriOS\//, 'Chrome'],
	[/Safari\//, 'Safari']
];

function first(rules: [RegExp, string][], ua: string): string {
	return rules.find(([re]) => re.test(ua))?.[1] ?? '';
}

/** A short device and browser name, such as "iPhone · Safari". iPadOS reports a
    Mac user agent, so only the touch point count distinguishes it. */
export function uaLabel(ua: string, touchPoints = 0): string {
	const device = /Macintosh/.test(ua) && touchPoints > 1 ? 'iPad' : first(DEVICES, ua);
	return [device, first(BROWSERS, ua)].filter(Boolean).join(' · ') || 'Browser';
}
