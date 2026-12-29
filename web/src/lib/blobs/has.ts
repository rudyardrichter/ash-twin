// What this device has a note as, for the images of the note. Nothing here
// makes a request.

import { ENCRYPTION, ENCRYPTS_EXISTING, keys } from '$lib/keys/state.svelte';
import { isMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

/** `waiting`: a device of the person will encrypt the note, and its images
    then go out encrypted. `plain`: the note takes plain images. */
export type Has = 'encrypted' | 'waiting' | 'plain';

/** Whether the device has recorded that encryption is on, as the screens show
    it. The pass and its comparisons pass `recordedOn()` as `on`. */
// eslint-disable-next-line no-restricted-syntax -- the pass asks the keychain before an image goes plain
export const deviceOn = (): boolean => ENCRYPTION && keys.on;

/** Must match the rows that the encrypter takes. */
function due(row: Note): boolean {
	return (
		ENCRYPTS_EXISTING &&
		notes.owns(row) &&
		row.private === true &&
		row.shared !== true &&
		row.encrypted !== true
	);
}

/** A listed id is encrypted even while the store has a plaintext row of it.
    A minted id with no row is plain; a device with `on` lists a private note
    before it mints the id, and a note that the socket creates is public. */
export function has(id: string, on = deviceOn()): Has {
	if (notes.form(id) !== 'plain') return 'encrypted';
	if (!on || !ENCRYPTS_EXISTING) return 'plain';
	const row = notes.byId(id);
	if (!row) return isMinted(id) ? 'plain' : 'waiting';
	return due(row) ? 'waiting' : 'plain';
}

/** The form that a pass gives a note, and that a row of the store gives. */
export type Form = 'encrypted' | 'refused' | 'waiting' | 'plain' | 'gone';

/** Null is a row that the device can't read. */
export function formOf(row: Note | null, on = deviceOn()): Exclude<Form, 'gone'> {
	if (row === null || row.refused !== undefined) return 'refused';
	if (row.encrypted === true) return 'encrypted';
	return on && due(row) ? 'waiting' : 'plain';
}

export function storeForm(id: string, on = deviceOn()): Form {
	if (notes.unreadable(id)) return 'refused';
	const row = notes.byId(id);
	return row ? formOf(row, on) : 'gone';
}

/** The person can have turned encryption on from another device. */
export const duePlain = (row: Note, on = deviceOn()): boolean => !on && due(row);
