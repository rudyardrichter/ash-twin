import { docsLoaded, mintedDoc } from './docs-chunk';
import { enlist } from './listed';
import { markMinted, newNoteId } from './minted';
import { recordedOn } from './recorded';
import { notes } from './store.svelte';
import { cleanTitle } from './title';
import type { Note } from './types';

/** When the note is encrypted, the server never gets its title in plaintext. */
export async function createPrivate(title: string, from?: string): Promise<Note> {
	const sealed = from !== undefined && notes.form(from) !== 'plain';
	if (!sealed && !(await recordedOn())) return notes.create({ title, private: true });
	// A chunk that never loads would leave the title out of the doc.
	await docsLoaded();
	return mintEncrypted(cleanTitle(title).title.trim());
}

/** The id is listed before it's minted, so a page that loads between the two
    doesn't find a minted id that a socket would create in plaintext. */
function mintEncrypted(title: string): Note {
	const id = newNoteId();
	if (!enlist(id) || !markMinted(id, true)) throw new Error('storage refused the note');
	const stamp = new Date().toISOString();
	const note: Note = {
		id,
		title,
		titled: title !== '',
		body: '',
		tags: [],
		created_at: stamp,
		updated_at: stamp,
		private: true,
		encrypted: true
	};
	notes.insertLocal(note);
	// A release before the database has the title would lose it while no pane
	// has the doc open. A minted doc is ready once its database has loaded.
	const handle = mintedDoc(id, title);
	void handle.whenReady.finally(() => handle.release());
	return note;
}
