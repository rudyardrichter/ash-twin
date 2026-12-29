// A lost session is handled in place, never by navigating; a page load
// drops every save queued in memory. On the boot path, so it must not
// import apert.

import { clearCorpus } from '$lib/app/corpus-cache';
import { dropRejection } from '$lib/app/errors';

export const session = $state({ required: false });

/** Writing the server hasn't stored yet, or a load a 401 stopped. */
export interface Owed {
	pending(): boolean | Promise<boolean>;
	retry(): void;
}

// eslint-disable-next-line svelte/prefer-svelte-reactivity -- registry bookkeeping, deliberately not reactive state
const owed = new Set<Owed>();

export function track(o: Owed): () => void {
	owed.add(o);
	return () => void owed.delete(o);
}

let pauseSync: ((paused: boolean) => void) | null = null;

/** Doc sockets stay down while sign-in is required. One that reconnected
    would send this page's writing to whoever signs in next, before a check of
    who that is. */
export function setSyncPause(f: (paused: boolean) => void): void {
	pauseSync = f;
}

export function expired(): void {
	if (session.required) return;
	session.required = true;
	pauseSync?.(true);
	// Only the corpus; docs and the minted list can have unsent writing.
	void clearCorpus().catch(dropRejection('corpus cache; sign-out clears it again'));
}

/** Only call this after a check that this page's writing is the signed-in user's. */
export function signedIn(): void {
	session.required = false;
	pauseSync?.(false);
	retryAll();
}

/** Every retry must be safe to repeat; this runs on sign-in and on every
    return from offline. */
export function retryAll(): void {
	if (session.required) return;
	for (const o of owed) o.retry();
}

export async function undelivered(list: Iterable<Owed> = owed): Promise<boolean> {
	for (const o of list) if (await o.pending()) return true;
	return false;
}

const POLL_MS = 500;

/** True once `check` finds nothing undelivered, false after `ms`. */
export async function flush(
	check: () => Promise<boolean> = () => undelivered(),
	ms = 5000,
	sleep = (t: number) => new Promise<void>((r) => setTimeout(r, t)),
	list: Iterable<Owed> = owed
): Promise<boolean> {
	for (const o of list) o.retry();
	for (let waited = 0; ; waited += POLL_MS) {
		if (!(await check())) return true;
		if (waited >= ms) return false;
		await sleep(POLL_MS);
	}
}

const PROBE_MS = 60_000;

/** While offline, a session can expire with no transition to show it. */
function armWhileOffline(probe: () => void): () => void {
	const visible = () => {
		if (document.visibilityState === 'visible') probe();
	};
	window.addEventListener('online', probe);
	document.addEventListener('visibilitychange', visible);
	const timer = setInterval(probe, PROBE_MS);
	return () => {
		window.removeEventListener('online', probe);
		document.removeEventListener('visibilitychange', visible);
		clearInterval(timer);
	};
}

/** A refused socket upgrade reaches y-websocket as a plain close, so a lost
    session looks like going offline. */
export function watchSync(
	probe: () => Promise<void> = probeSession,
	back: () => void = retryAll,
	arm: (probe: () => void) => () => void = armWhileOffline
): (offline: boolean) => void {
	let disarm: (() => void) | null = null;
	return (offline) => {
		if (offline && !disarm) {
			void probe();
			disarm = arm(() => void probe());
		} else if (!offline && disarm) {
			disarm();
			disarm = null;
			back();
		}
	};
}

export async function probeSession(): Promise<void> {
	if (session.required) return;
	try {
		if ((await fetch('/api/auth/me')).status === 401) expired();
	} catch {
		// Offline; the socket reports that.
	}
}

export const WIPE_PENDING = 'ashtwin:wipe-pending';
export const USER_KEY = 'ashtwin:user';

function ownerId(): unknown {
	try {
		return (JSON.parse(localStorage.getItem(USER_KEY) ?? 'null') as { id?: unknown } | null)?.id;
	} catch {
		return undefined;
	}
}

const owner = ownerId();

/** Whether another tab is wiping the device, or wiped it since this page
    loaded. A `storage` event can arrive after the wipe is in this page's copy
    of storage, and a write made in response to it would outlive the wipe. */
export function signedOutElsewhere(): boolean {
	return wipePending() || (owner !== undefined && ownerId() !== owner);
}

/** A sign-out whose wipe didn't finish. The next load must complete it
    before anything reads what it was deleting. */
export function wipePending(): boolean {
	try {
		return localStorage.getItem(WIPE_PENDING) !== null;
	} catch {
		return false;
	}
}

export function markWipe(pending: boolean): void {
	if (pending) localStorage.setItem(WIPE_PENDING, '1');
	else localStorage.removeItem(WIPE_PENDING);
}

// eslint-disable-next-line svelte/prefer-svelte-reactivity -- registry bookkeeping, not reactive state
const wipes = new Set<() => void>();

/** `f` runs in the task of the `storage` event for another page's wipe mark.
    The wipe sets its mark before it removes anything, so `f` runs before this
    page reads that the list of encrypted notes is gone. */
export function onWipeElsewhere(f: () => void): () => void {
	wipes.add(f);
	return () => void wipes.delete(f);
}

if (typeof window !== 'undefined')
	window.addEventListener('storage', (e) => {
		if (e.key === WIPE_PENDING && e.newValue !== null) for (const f of [...wipes]) f();
	});
