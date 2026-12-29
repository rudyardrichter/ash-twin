import { get, PRF_INPUT } from '$lib/keys/prf';

import { AuthError, type AuthErrorCode, createAuth, type CredentialUse } from './apert';

/** The id of the passkey this device signed in with, in base64url. */
export const CREDENTIAL_KEY = 'ashtwin:credential';

let held: CredentialUse | null = null;

/** The PRF output of a use unwraps the key to every encrypted note, so nothing outside
    this module may store it. */
export function takeUse(): CredentialUse | null {
	const out = held;
	held = null;
	return out;
}

export const auth = createAuth({
	base: '/api/auth',
	prf: PRF_INPUT,
	get,
	onCredential(use) {
		// An added passkey doesn't replace the one this device signs in with.
		if (use.kind === 'add') return;
		held = use;
		try {
			localStorage.setItem(CREDENTIAL_KEY, use.id);
		} catch {
			// Storage blocked; the device then has no record of the passkey it used.
		}
	}
});

export type Attempt =
	{ step: 'idle' } | { step: 'busy' } | { step: 'failed'; error: string; detail?: string };

const WORDS: Partial<Record<AuthErrorCode, string>> = {
	invite_expired: 'This invite has expired. Ask for a new one.',
	invite_used: 'This invite was already used.',
	not_found:
		"This invite link doesn't work. Check that you copied all of it, or ask for a new one.",
	user_disabled: 'This account is disabled.',
	rate_limited: 'Too many attempts. Wait a minute, then try again.',
	cancelled: '',
	credential_exists: 'This device already has a passkey for this account. Sign in instead.',
	credential_rejected: 'That passkey was not accepted.',
	unknown_client: "This app isn't on the server's list. Ask the admin to add it.",
	approval_changed: 'The app changed its request. Reload this page to see the new one.',
	challenge_expired: 'The request timed out. Try again.',
	network: "Couldn't reach the server. Check your connection and try again."
};

/** The browser's words for a failed passkey prompt, shown under ours. */
export function detailOf(err: unknown): string | undefined {
	return err instanceof AuthError && err.code !== 'cancelled' ? err.detail : undefined;
}

/** Empty for a passkey prompt that the person closed; the caller shouldn't show a line. */
export function describe(err: unknown): string {
	if (!(err instanceof AuthError)) return 'Something went wrong. Try again.';
	// A proxy with no server behind it returns 502 with no body.
	const gateway = err.code === 'unknown' && err.status >= 502 && err.status <= 504;
	const words = WORDS[gateway ? 'network' : (err.code as AuthErrorCode)];
	if (words !== undefined) return words;
	// A server without auth returns 404 for every sign-in route.
	if (err.status === 404) return 'Sign-in is not enabled on this server.';
	return err.message || 'Something went wrong. Try again.';
}
