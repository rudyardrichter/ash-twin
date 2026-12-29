// Until its doc's socket reaches the server, a minted note is only in
// IndexedDB, and after a reload the corpus has no row for it. Each such doc
// is kept open so that its socket creates the note when it reconnects.

import { ApiError } from '$lib/api/client';

import { acquireDoc, type NoteDoc, type NoteDocHandle } from './docs-chunk';
import { listed } from './listed';
import { forgetMinted, mintedIds, mintedPrivate, onMintedForgotten } from './minted';
import { notes } from './store.svelte';
import { docTags } from './tags';
import { heldTitle } from './taken.svelte';
import { docTitle, docTitled, heldLabel } from './title';
import { onUnsyncedChange, storedSaves, storedTags, taggedNotes, unsyncedIds } from './unsynced';

const held = new Map<string, NoteDocHandle>();
const asking = new Set<string>();

/** Put a note the server hasn't confirmed into the corpus, from its doc. */
export function adopt(id: string, doc: NoteDoc) {
	const given = doc.meta.get('title');
	const body = doc.content.toString();
	const tags = storedTags()[id]?.tags ?? docTags(doc.meta.get('tags')) ?? [];
	// A title still being typed has no row until it commits, and the pane that
	// reopens it requires one.
	if (
		body === '' &&
		typeof given !== 'string' &&
		typeof doc.meta.get('typing') !== 'string' &&
		!tags.length
	)
		return;
	const stamp = new Date().toISOString();
	const held = heldTitle(doc.meta, false, id) !== null;
	notes.insertLocal({
		id,
		title: held ? heldLabel(body, given) : docTitle(given, body),
		titled: !held && docTitled(given),
		body,
		tags,
		created_at: stamp,
		updated_at: stamp,
		...(listed(id) ? { encrypted: true, private: true } : mintedPrivate(id) && { private: true })
	});
}

/** Open a doc for every unconfirmed mint, and release the ones the server has
    acknowledged. Safe to call each time the corpus is fetched. Settles once
    each doc it opened has adopted its note or forgotten the id, and never if
    a doc never loads. */
export function holdUndelivered(): Promise<void> {
	const pending = new Set(mintedIds());
	const settled: Promise<void>[] = [];
	for (const id of pending) {
		// No listing has the tombstone of a note that another device deleted
		// before a listing here included it.
		if (!asking.has(id)) {
			asking.add(id);
			void notes
				.fetch(id)
				.catch((err: unknown) => {
					if (err instanceof ApiError && err.status === 410) notes.lost(id);
				})
				.finally(() => asking.delete(id));
		}
		if (held.has(id)) continue;
		const handle = acquireDoc(id);
		held.set(id, handle);
		const adopted = handle.whenReady.then((doc) => {
			if (held.get(id) !== handle) return;
			// iOS can evict the IndexedDB copy while localStorage still has the id.
			const titled = [doc.meta.get('title'), doc.meta.get('typing')].some(
				(t) => typeof t === 'string' && t.trim() !== ''
			);
			// The saves queue writes a stored list into the doc, and only while
			// the id is minted.
			const tagged = taggedNotes().has(id) || !!docTags(doc.meta.get('tags'))?.length;
			// `#keep` writes the text of a save into its draft once the draft loads.
			const kept = () => Object.values(storedSaves()).some((s) => s.draft === id);
			if (doc.content.length === 0 && !titled && !tagged && !kept()) {
				forgetMinted([id]);
				return;
			}
			adopt(id, doc);
		});
		settled.push(adopted);
	}
	release(pending);
	return Promise.all(settled).then(() => {});
}

function release(pending: Set<string>) {
	for (const [id, handle] of held) {
		if (pending.has(id)) continue;
		handle.release();
		held.delete(id);
	}
}

// A held doc keeps its socket's create intent, so a note deleted before the
// corpus listed it would be created again on the next reconnect.
onMintedForgotten(() => release(new Set(mintedIds())));

const heldUnsynced = new Map<string, NoteDocHandle>();

export function holdUnsynced(): () => void {
	const sync = () => {
		const pending = new Set(unsyncedIds());
		for (const id of pending) if (!heldUnsynced.has(id)) heldUnsynced.set(id, acquireDoc(id));
		for (const [id, handle] of heldUnsynced) {
			if (pending.has(id)) continue;
			handle.release();
			heldUnsynced.delete(id);
		}
	};
	sync();
	// Another tab's edits to a doc this tab hasn't opened.
	window.addEventListener('storage', sync);
	const stop = onUnsyncedChange(sync);
	return () => {
		window.removeEventListener('storage', sync);
		stop();
	};
}
