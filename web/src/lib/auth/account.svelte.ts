// Boot-path code imports this lazily, so apert stays out of the first load.

import { dropRejection, surfaceError } from '$lib/app/errors';
import { ENCRYPTION, keys } from '$lib/keys/state.svelte';
import { acquireDoc } from '$lib/notes/docs-chunk';
import { mintedIds } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import { unsyncedIds } from '$lib/notes/unsynced';

import {
	AuthError,
	type ConnectedApp,
	type PasskeyInfo,
	type SessionInfo,
	type User
} from './apert';
import { auth, describe } from './auth';
import { type Known, remember, remembered, unsharedKey } from './remembered';
import { flush, undelivered } from './session.svelte';
import { wipeDevice } from './wipe';

/** `ask`: this device is the last way in other than the recovery code, so the person
    must confirm.
    `warn`: the flush ran out of time with writing still unsent, or with a key that
    no other recipient can open. */
export type Leaving = 'idle' | 'ask' | 'saving' | 'warn';

export class Account {
	/** null when signed out or when the server has no auth. */
	user = $state<User | null>(null);
	leaving = $state<Leaving>('idle');
	/** Shown in the account line, since the modeline is hidden under settings. */
	failed = $state<string | null>(null);
	/** The account stored on this device, shown while the server is out of reach. */
	known = $state<Known | null>(null);
	#asked = false;
	// one bound function, so repeated failures arm a single listener
	#retry = () => this.load();

	load() {
		if (this.#asked) return;
		this.#asked = true;
		auth.me().then(
			(me) => {
				this.user = me?.user ?? null;
				this.known = null;
				// Only a sign-in changes the owner. A server that returned another user here
				// would give the owner's unsent writing to that user's next sign-in.
				const owner = remembered();
				if (me && (owner === null || owner.id === me.user.id)) remember(me.user);
				// `notes.self` is null on a page that began with no user remembered.
				if (me) notes.self ??= owner?.id ?? me.user.id;
			},
			(err: unknown) => {
				this.#asked = false;
				const offline = err instanceof AuthError && err.code === 'network';
				this.known = offline ? remembered() : null;
				if (offline) window.addEventListener('online', this.#retry, { once: true });
			}
		);
	}
}

export const account = new Account();

export class Listing<T> {
	rows = $state.raw<T[] | null>(null);
	failed = $state<string | null>(null);
	#fetch: () => Promise<T[]>;
	#loads = 0;
	#flying = 0;

	constructor(fetch: () => Promise<T[]>) {
		this.#fetch = fetch;
	}

	/** Never rejects. */
	async load(): Promise<void> {
		const mine = ++this.#loads;
		this.#flying++;
		try {
			const rows = await this.#fetch();
			if (mine !== this.#loads) return;
			this.rows = rows;
			this.failed = null;
		} catch (err) {
			if (mine !== this.#loads) return;
			this.rows = null;
			this.failed = describe(err);
		} finally {
			this.#flying--;
		}
	}

	/** Never rejects. */
	async change<A>(
		call: () => Promise<A>,
		apply: (rows: T[], answer: A) => T[],
		say: (err: unknown) => string = describe
	): Promise<void> {
		this.failed = null;
		try {
			const answer = await call();
			// A load still in flight may return the rows from before the change.
			const stale = this.#flying > 0;
			this.#loads++;
			if (this.rows) this.rows = apply(this.rows, answer);
			if (stale) void this.load();
		} catch (err) {
			if (err instanceof AuthError && err.code === 'not_found') await this.load();
			else this.failed = say(err);
		}
	}
}

export const passkeys = new Listing<PasskeyInfo>(() => auth.passkeys.list());
export const sessions = new Listing<SessionInfo>(() => auth.sessions.list());
export const apps = new Listing<ConnectedApp>(() => auth.apps.list());

/** Never rejects. */
export async function loadLists(): Promise<void> {
	await Promise.all([passkeys.load(), sessions.load(), apps.load()]);
}

export const addPasskey = (): Promise<void> =>
	passkeys.change(
		() => auth.passkeys.add(),
		// A load that returned while the prompt was open may have the new row already.
		(rows, added) => [...rows.filter((p) => p.id !== added.id), added],
		// `describe` returns the sign-in page's message, which ends "Sign in instead."
		(err) =>
			err instanceof AuthError && err.code === 'credential_exists'
				? 'This device already has a passkey for this account.'
				: describe(err)
	);

export const renamePasskey = (id: string, label: string): Promise<void> =>
	passkeys.change(
		() => auth.passkeys.rename(id, label),
		(rows) => rows.map((p) => (p.id === id ? { ...p, label } : p))
	);

export async function removePasskey(id: string): Promise<void> {
	await passkeys.change(
		() => auth.passkeys.remove(id),
		(rows) => rows.filter((p) => p.id !== id)
	);
	// A load would clear the line of an earlier failure in those lists.
	if (passkeys.failed !== null) return;
	// The server also ended the sessions and apps that the passkey started, and
	// those with no recorded passkey.
	await Promise.all([sessions.load(), apps.load()]);
}

/** An "Add another device" link shows. Removing a passkey and signing out everywhere else
    both cancel it, so those buttons are disabled. */
export const deviceLink = $state({ open: false });

export const disconnectApp = (id: string): Promise<void> =>
	apps.change(
		() => auth.apps.disconnect(id),
		(rows) => rows.filter((app) => app.id !== id)
	);

/** A removal from the key list worked, and no recovery code was made since. A removed
    device whose holder knows the code can still open the keys. */
export const removal = $state({ done: false });

/** The server ends the sessions of the devices that a key-list version removes. If the
    server rejects the version, `end` must still end the sessions, so a lost device
    doesn't stay signed in. */
async function removeAndEnd(
	recipients: readonly string[],
	end: (removed: boolean) => Promise<unknown>,
	stays: (s: SessionInfo) => boolean
): Promise<void> {
	let line = null as string | null;
	await sessions.change(
		async () => {
			let removed = false;
			// eslint-disable-next-line no-restricted-syntax -- the devices come from a key list that a publish showed, and that publish set setUp
			if (ENCRYPTION && keys.setUp && recipients.length > 0) {
				try {
					const { removeDevices } = await import('$lib/keys/setup');
					const out = await removeDevices(recipients);
					if (out.step === 'failed') line = out.line;
					else removed = true;
					removal.done ||= out.step === 'done';
				} catch (err) {
					line = describe(err);
				}
			}
			await end(removed);
		},
		(rows) => rows.filter(stays)
	);
	if (line !== null) sessions.failed ??= line;
}

export const revokeSession = (id: string | null, device: string | null = null): Promise<void> =>
	removeAndEnd(
		device === null ? [] : [device],
		async (removed) => {
			if (!removed && id !== null) await auth.sessions.revoke(id);
		},
		(s) => s.id !== id
	);

/** `devices` is every other device of the key list. */
export async function revokeOthers(devices: readonly string[] = []): Promise<void> {
	await removeAndEnd(
		devices,
		() => auth.sessions.revokeOthers(),
		(s) => s.current
	);
	// The server disconnected the apps too.
	await apps.load();
}

export const UNSENT = "Some writing hasn't reached the server yet. Signing out now may lose it.";

/** The session cookie is HttpOnly, so without the server's logout the device
    stays signed in. */
export function signOutFailed(err: unknown): void {
	const offline = err instanceof AuthError && err.code === 'network';
	account.failed = offline
		? "Signing out requires a connection to the server. Try again when you're back online."
		: 'Sign out failed.';
	surfaceError(account.failed)(err);
}

// Only a corpus fetch confirms a capture, and until then its id counts as
// undelivered.
async function owed(): Promise<boolean> {
	if (mintedIds().length > 0) await notes.refresh();
	return (await undelivered()) || (await unsharedKey());
}

async function lastWayIn(): Promise<boolean> {
	// eslint-disable-next-line no-restricted-syntax -- skips a question, and decides nothing that goes out or is stored plain
	if (!ENCRYPTION || !keys.setUp) return false;
	return (await import('$lib/keys/setup')).lastWayIn();
}

export async function signOut(confirmed = false): Promise<void> {
	if (account.leaving !== 'idle' && !(confirmed && account.leaving === 'ask')) return;
	// Set before the first await, so a second press finds the sign-out running.
	account.leaving = 'saving';
	if (!confirmed && (await lastWayIn().catch(() => false))) {
		account.leaving = 'ask';
		return;
	}
	account.failed = null;
	// The docs' sockets deliver the unsynced writes, so keep them open for the flush.
	const held = unsyncedIds().map((id) => acquireDoc(id));
	let clean: boolean;
	try {
		clean = await flush(owed);
	} catch (err) {
		account.leaving = 'idle';
		throw err;
	} finally {
		for (const h of held) h.release();
	}
	if (clean) await signOutAnyway();
	else account.leaving = 'warn';
}

export function cancelSignOut(): void {
	account.leaving = 'idle';
	account.failed = null;
}

export async function signOutAnyway(): Promise<void> {
	account.leaving = 'saving';
	account.failed = null;
	// eslint-disable-next-line no-restricted-syntax -- decides whether sign-out sends its signed word, which has no note text
	if (ENCRYPTION && keys.setUp) {
		await import('$lib/keys/setup')
			.then((m) => m.signOutWord())
			.catch(dropRejection('the word; the 90 days remove the entry'));
	}
	try {
		await auth.logout().catch((err: unknown) => {
			if (!(err instanceof AuthError && err.status === 401)) throw err;
		});
	} catch (err) {
		account.leaving = 'idle';
		throw err;
	}
	await wipeDevice().catch(dropRejection('wipe; the next load retries it'));
	// A full load, so no page keeps the signed-out user's notes in memory.
	location.replace('/login');
}
