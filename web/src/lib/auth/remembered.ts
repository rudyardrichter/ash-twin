// Who this device's unsent writing belongs to. Not a secret; it only controls
// whether a sign-in may take over that writing.

import { unsentImages } from '$lib/blobs/items';
import { ENCRYPTION } from '$lib/keys/state.svelte';
import { mintedIds } from '$lib/notes/minted';
import { unsyncedIds } from '$lib/notes/unsynced';

import { USER_KEY } from './session.svelte';

export { USER_KEY };

export interface Known {
	id: string;
	handle: string;
	/** A record in storage can lack it. */
	display_name?: string;
}

export function remember(user: Known): void {
	const { id, handle, display_name } = user;
	try {
		localStorage.setItem(USER_KEY, JSON.stringify({ id, handle, display_name }));
	} catch {
		// Storage blocked: any account may then pick up the unsent writing.
	}
}

export function isStranger(owner: Known | null, user: Known, unsent: boolean): boolean {
	return unsent && owner !== null && owner.id !== user.id;
}

/** Whether this device has a user key that no other recipient can open yet. A wipe of
    this device would lose the notes under it. */
export async function unsharedKey(): Promise<boolean> {
	if (!ENCRYPTION) return false;
	return (await import('$lib/keys/device')).unsharedKey().catch(() => false);
}

/** The dialog checks what a running page has in memory. */
export async function deviceUnsent(): Promise<boolean> {
	return (
		unsyncedIds().length > 0 ||
		mintedIds().length > 0 ||
		(await unsentImages()) > 0 ||
		(await unsharedKey())
	);
}

export function remembered(): Known | null {
	try {
		const v: unknown = JSON.parse(localStorage.getItem(USER_KEY) ?? 'null');
		if (typeof v !== 'object' || v === null) return null;
		const { id, handle, display_name } = v as Record<string, unknown>;
		if (typeof id !== 'string' || typeof handle !== 'string') return null;
		return typeof display_name === 'string' ? { id, handle, display_name } : { id, handle };
	} catch {
		return null;
	}
}
