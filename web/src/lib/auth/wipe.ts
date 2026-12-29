// Removes a signed-out user's data, the only copy of any unsent writing.
// Sign-out only calls this once the user accepts that.

import { clearCorpus } from '$lib/app/corpus-cache';
import { PREF_KEYS } from '$lib/app/prefs.svelte';
import { BLOB_CACHE } from '$lib/blobs/cache';
import { closeImages, IMAGES_DB, OLD_DB } from '$lib/blobs/images-db';
import { KEYS_DB } from '$lib/keys/state.svelte';
import { closeDocs } from '$lib/notes/docs-chunk';
import { listedIds } from '$lib/notes/listed';
import { notes } from '$lib/notes/store.svelte';

import { USER_KEY } from './remembered';
import { markWipe, WIPE_PENDING } from './session.svelte';

const DOC_DB = 'ashtwin:note:';

/** An `ashtwin` key missing from PREF_KEYS counts as the user's. */
export function userKeys(keys: Iterable<string>): string[] {
	return [...keys].filter(
		(k) => k.startsWith('ashtwin') && !PREF_KEYS.includes(k) && k !== USER_KEY && k !== WIPE_PENDING
	);
}

const IMAGE_DBS = [IMAGES_DB, OLD_DB];

/** A pasted image left queued would upload into the next user's account, and
    the device's keys would open the last user's notes. */
export function userDatabases(names: Iterable<string | undefined>): string[] {
	return [...names].filter(
		(n): n is string =>
			n !== undefined && (n.startsWith(DOC_DB) || IMAGE_DBS.includes(n) || n === KEYS_DB)
	);
}

/** The corpus lacks two kinds of doc: a note that this device can't read, and an
    encrypted note deleted on another device. */
export function docIds(): string[] {
	return [...new Set([...notes.all.map((n) => n.id), ...notes.unreadableIds(), ...listedIds()])];
}

async function databaseNames(): Promise<string[]> {
	// Absent before Firefox 126.
	if (typeof indexedDB.databases !== 'function')
		return [...docIds().map((id) => `${DOC_DB}${id}`), ...IMAGE_DBS, KEYS_DB];
	return userDatabases((await indexedDB.databases()).map((d) => d.name));
}

/** A connection nobody closes would otherwise hang sign-out; the delete
    then completes when the page unloads. */
function dropDatabase(name: string): Promise<void> {
	return new Promise((resolve) => {
		const req = indexedDB.deleteDatabase(name);
		req.onsuccess = req.onerror = req.onblocked = () => resolve();
	});
}

/** The pending mark is set first, so the next load finishes a wipe cut short.
    USER_KEY is cleared last, so until then it records whose data is left. */
export async function wipeDevice(): Promise<void> {
	markWipe(true);
	await Promise.all([closeDocs(), closeImages()]);
	const names = await databaseNames();
	for (const store of [localStorage, sessionStorage])
		for (const key of userKeys(Object.keys(store))) store.removeItem(key);
	await Promise.all([
		clearCorpus(),
		globalThis.caches?.delete(BLOB_CACHE),
		...names.map(dropDatabase)
	]);
	localStorage.removeItem(USER_KEY);
	markWipe(false);
}
