// A typed title that another note has stays in the doc and never reaches the
// row; the server writes the holder to `meta.taken`.

import { ApiError } from '$lib/api/client';

import { createPrivate } from './create';
import { typingHere, type NoteDocHandle } from './docs-chunk';
import { notes } from './store.svelte';
import { docTitled, liveTaken, type Taken } from './title';
import type { Note } from './types';

interface Meta {
	get(key: string): unknown;
}

/** Only pass `marked` true when the socket has synced and the note isn't
    shared; then the marker alone is the result. */
export function heldTitle(meta: Meta, marked: boolean, id: string): Taken | null {
	const live = liveTaken(meta);
	if (live || marked) return live;
	const given = meta.get('title');
	return docTitled(given) ? notes.holderOf(given, id) : null;
}

/** The owner's other private note that keeps `title` out of the doc of a shared
    note. The server doesn't write a marker for it, so the note's readers
    would see a typed title that never reached the row. */
export function barredBy(
	note: Pick<Note, 'id' | 'shared'> | undefined,
	title: string
): Taken | null {
	return note?.shared ? notes.holderOf(title.trim(), note.id) : null;
}

type Snapshot = Partial<Record<'title' | 'typing' | 'taken', unknown>>;

export class TakenTitle {
	#id: string;
	#meta = $state.raw<Snapshot>({});
	#synced = $state(false);
	#gone = false;
	#unobserve: (() => void) | null = null;
	/** A title typed on this device that its field wouldn't commit. */
	#kept = $state<string | null>(null);
	/** A title was committed in this view, so the line describes that commit
	    rather than the note's standing. */
	moment = $state(false);

	readonly holder = $derived.by((): Taken | null => {
		const kept = this.#kept === null ? null : this.#barred(this.#kept);
		const m = this.#meta;
		if (kept || typeof m.typing === 'string') return kept;
		const n = notes.byId(this.#id);
		// No server writes a marker into an encrypted note.
		const marked = this.#synced && n?.shared !== true && n?.encrypted !== true;
		return heldTitle({ get: (k) => m[k as keyof Snapshot] }, marked, this.#id);
	});

	constructor(id: string, handle: NoteDocHandle) {
		this.#id = id;
		void handle.whenReady.then((doc) => {
			if (this.#gone) return;
			const read = () =>
				(this.#meta = {
					title: doc.meta.get('title'),
					typing: doc.meta.get('typing'),
					taken: doc.meta.get('taken')
				});
			read();
			// The phone reopens no title field, so the line alone shows a barred
			// title that an earlier view left typed.
			this.#kept = typingHere(id);
			doc.meta.observe(read);
			this.#unobserve = () => doc.meta.unobserve(read);
			void doc.whenSynced.then(() => {
				if (!this.#gone) this.#synced = true;
			});
		});
	}

	/** The socket has synced once, so the server has this note's row. */
	get synced(): boolean {
		return this.#synced;
	}

	#barred(title: string): Taken | null {
		return barredBy(notes.byId(this.#id), title);
	}

	/** Call before the field commits `title`. True when the field must keep it. */
	bars(title: string): boolean {
		this.#kept = this.#barred(title) ? title : null;
		return this.#kept !== null;
	}

	/** The field's text changed, or its title was linked instead. */
	typed() {
		this.moment = true;
		this.#kept = null;
	}

	destroy() {
		this.#gone = true;
		this.#unobserve?.();
	}
}

/** A draft with nothing but its typed title is deleted once the holder's
    page opens. */
export function emptyDraft(note: { body: string; titled?: boolean; tags: string[] }): boolean {
	return note.titled === false && !note.body.trim() && note.tags.length === 0;
}

/** Whether note `id` may be deleted once `page` opens. A page other than the
    holder means the marker was stale, and the note may be about to take the
    title. Before the socket syncs, the server may not have the note yet, and
    its socket would create it after the delete. */
export function givesWay(
	id: string,
	holder: Taken,
	page: { id: string },
	synced: boolean
): boolean {
	return synced && page.id === holder.id && page.id !== id;
}

/** The page that has the title typed in note `from`. A create uses the
    namespace of `from`, since a public create would make a public note of the
    viewer's private title. No create runs from an encrypted note, which would
    show the server its title. */
export async function openHolder(holder: Taken, from: string): Promise<{ id: string }> {
	const held = notes.byId(holder.id);
	const title = holder.title;
	if (notes.form(from) !== 'plain') {
		if (held) return Promise.resolve(holder);
		return notes.discoverTitle(title).then((page) => page ?? Promise.reject(new Error('no page')));
	}
	const mine =
		held !== undefined &&
		notes.owns(held) &&
		held.titled !== false &&
		held.title.toLowerCase() === title.toLowerCase();
	if (mine) return Promise.resolve(holder);
	if (!notes.byId(from)?.private) return notes.create({ title });
	// An encrypted create makes a new note, where the REST create returns the holder.
	const has = (n: Note | null) =>
		n !== null && n.titled !== false && n.title.toLowerCase() === title.toLowerCase();
	try {
		if (has(await notes.refetch(holder.id))) return holder;
	} catch (err) {
		if (!(err instanceof ApiError && (err.status === 404 || err.status === 410))) throw err;
	}
	return createPrivate(title);
}
