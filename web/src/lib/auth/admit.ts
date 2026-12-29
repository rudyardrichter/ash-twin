import { dropRejection } from '$lib/app/errors';
import { ENCRYPTION, keys } from '$lib/keys/state.svelte';

import { signOutFailed } from './account.svelte';
import type { PasskeyInfo, User } from './apert';
import { auth, takeUse } from './auth';
import { isStranger, type Known, remember, remembered } from './remembered';

const SETUP_MS = 3000;

/** The passkey that an enroll made. */
export interface Enrolled {
	id: string | null;
	output: ArrayBuffer | null;
	/** What the browser read from the authenticator. An ask only has the passkey with it. */
	made?: Pick<PasskeyInfo, 'publicKey' | 'alg'> | null;
}

/** `unsent`: the device has `owner`'s unsent writing. `keys`: it has another
    person's key records, and `owner` is null if unknown. */
export type Refused = { why: 'unsent'; owner: Known } | { why: 'keys'; owner: Known | null };

/** readKeys is the only call that detects that this device was removed, so it
    runs first. */
async function setUpFromPasskey(prf: ArrayBuffer): Promise<void> {
	await (await import('$lib/keys/sync')).readKeys();
	// eslint-disable-next-line no-restricted-syntax -- readKeys publishes first, and with no keychain the setup cannot run
	if (keys.on && !keys.setUp)
		await (await import('$lib/keys/setup')).setUpFromPasskey(new Uint8Array(prf));
}

/** Null when the read fails, so nothing is deleted. */
const keysOwner = (): Promise<string | null> =>
	import('$lib/keys/device').then((m) => m.keysOwner()).catch(() => null);

const forgetOwner = (): Promise<boolean> =>
	import('$lib/keys/sync')
		.then((m) => m.forgetOwner())
		.then(
			() => true,
			() => false
		);

/** A sign-in that would give `user` another person's unsent writing or key records
    is ended, and the page shows why. Pass `enrolled` after an enroll. No list has the
    new passkey, so `admit` doesn't set up from it and passes the passkey to
    `enrolled` for an ask. */
export async function admit(
	user: User,
	unsent: boolean,
	enrolled?: (passkey: Enrolled) => void
): Promise<Refused | null> {
	const owner = remembered();
	// Taken at every sign-in, refused ones too, so nothing else can keep it.
	const use = takeUse();
	const refuse = (refused: Refused): Refused => {
		void auth.logout().catch(signOutFailed);
		return refused;
	};
	if (owner && isStranger(owner, user, unsent)) return refuse({ why: 'unsent', owner });
	const has = ENCRYPTION ? await keysOwner() : null;
	if (has !== null && has !== user.id) {
		// `user` comes from the server, and a malicious server must not make the device
		// delete its keys; only the passkey's user handle proves who signed in.
		// `unsent` counts a key that no other recipient can open, which only its owner drops.
		const proved = use?.kind === 'login' && use.userId === user.id;
		const gone = proved && !unsent && (await forgetOwner());
		if (!gone) return refuse({ why: 'keys', owner: owner?.id === has ? owner : null });
	}
	remember(user);
	const prf = use?.prf ?? null;
	if (ENCRYPTION && enrolled) {
		const made = use !== null && use.kind !== 'login' ? use.made : null;
		enrolled({ id: use?.id ?? null, output: prf, made });
	} else if (ENCRYPTION && prf) {
		const setUp = setUpFromPasskey(prf).catch(dropRejection('the strip says what to do'));
		await Promise.race([setUp, new Promise((resolve) => setTimeout(resolve, SETUP_MS))]);
	}
	return null;
}
