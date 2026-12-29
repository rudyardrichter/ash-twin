/**
 * Every byte value is base64url with no padding, except a version and a record
 * in a request, which are JSON text.
 */

import type { Passkey } from './encode';
import type { Ask, AskSent } from './state.svelte';

export interface AssertionJson {
	id: string;
	authenticator_data: string;
	client_data: string;
	signature: string;
}

export type ApprovalJson = { assertion: AssertionJson } | { by: string; sig: string };

export interface VersionOut {
	version: number;
	bytes: string;
	sig: string;
	approval: ApprovalJson | null;
	proof: AssertionJson | null;
}

export interface RecordOut {
	n: number;
	bytes: string;
	sig: string;
}

export interface AnchorOut {
	recipient: string;
	bytes: string;
	output: string | null;
}

/** A wrap of `key` for the recipient `to`, or a link from the newer key `key`
    to the older key `to`. */
export interface PlacedOut {
	key: string;
	to: string;
	by: string;
	bytes: string;
}

export interface Head {
	version: number;
	version_hash: string;
	n: number;
	record_hash: string;
}

export interface DeviceOut {
	recipient: string;
	seen: number | null;
	sessions: string[];
}

export interface Answer {
	time: number;
	nonces: string[];
	head: Head | null;
	versions: VersionOut[];
	records: RecordOut[];
	anchors: AnchorOut[];
	wraps: PlacedOut[];
	newest: { to: string; sha256: string }[];
	links: PlacedOut[];
	passkeys: Passkey[];
	removals: { recipient: string; why: 'signout' | 'unused' }[];
	devices: DeviceOut[];
	device: string | null;
}

export interface AnchorRef {
	recipient: string;
	sha256: string;
	output: string | null;
}

export interface Signed {
	bytes: string;
	sig: string;
}

export interface FirstBody {
	version: string;
	sig: string;
	approval: ApprovalJson;
	anchors: AnchorRef[];
	record: Signed;
}

export interface ListBody {
	version: string;
	sig: string;
	approval: ApprovalJson | null;
	proof: AssertionJson | null;
	anchors: AnchorRef[];
	wraps: { key: string; to: string; bytes: string }[];
	record: Signed | null;
}

export interface DeviceBody {
	recipient: string;
	nonce: string;
	sig: string;
}

export interface AnchorBody {
	bytes: string;
	x25519: string;
	ecdsa: string;
	output: string | null;
	nonce: string;
	sig: string;
}

export interface AddBody {
	signed: string;
	sig: string;
}

/** `full` is the refusal of a fifth wrap or link from one device for one place. */
export class KeysError extends Error {
	constructor(
		public status: number,
		public full = false
	) {
		super(`/api/keys answered ${status}`);
	}
}

export class NotOffered extends Error {}

/** When true, the server may have taken the request. */
export const noAnswer = (err: unknown): boolean => err instanceof KeysError && err.status === 0;

const BASE = '/api/keys';
const NOT_OFFERED = 'encryption is not offered';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	let res: Response;
	try {
		res = await fetch(BASE + path, {
			method,
			credentials: 'same-origin',
			...(body !== undefined && {
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		});
	} catch {
		throw new KeysError(0);
	}
	if (res.ok) return (await res.json()) as T;
	const said = (await res.json().catch(() => null)) as { error?: string; full?: boolean } | null;
	if (res.status === 404 && said?.error === NOT_OFFERED) throw new NotOffered();
	throw new KeysError(res.status, said?.full === true);
}

export const readState = (after: number, keysAfter: number): Promise<Answer> =>
	call('GET', `?after=${after}&keys_after=${keysAfter}`);

export const postFirst = (body: FirstBody): Promise<unknown> => call('POST', '', body);
export const postList = (body: ListBody): Promise<unknown> => call('POST', '/list', body);
export const postUser = (body: Signed): Promise<unknown> => call('POST', '/user', body);
export const bind = (body: DeviceBody): Promise<unknown> => call('POST', '/session', body);
export const signOutWord = (body: DeviceBody): Promise<unknown> => call('POST', '/signout', body);

export const putAnchor = (recipient: string, body: AnchorBody): Promise<unknown> =>
	call('PUT', `/anchors/${recipient}`, body);

export const putWrap = (key: string, to: string, body: AddBody): Promise<unknown> =>
	call('PUT', `/wraps/${key}/${to}`, body);

export const putLink = (newer: string, older: string, body: AddBody): Promise<unknown> =>
	call('PUT', `/links/${newer}/${older}`, body);

export type AskStep = 'answer' | 'confirm' | 'failed' | 'sealed';

export const postAsk = (body: AskSent): Promise<{ id: string }> => call('POST', '/asks', body);
export const readAsks = (): Promise<{ asks: Ask[] }> => call('GET', '/asks');
export const endAsk = (id: string): Promise<unknown> => call('DELETE', `/asks/${id}`);

/** `failed` has no bytes. */
export const putAskStep = (id: string, step: AskStep, bytes?: string): Promise<unknown> =>
	call('PUT', `/asks/${id}/${step}`, bytes === undefined ? {} : { bytes });
