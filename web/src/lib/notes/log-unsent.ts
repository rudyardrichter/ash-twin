// The id of a doc on the log transport, in the list of unsent docs that every
// tab of the device shares. Two tabs of a note share one IndexedDB database,
// but no channel gives one tab the other's typing.

import { fetchUpdates, type IndexeddbPersistence } from 'y-indexeddb';

import { forgetUnsynced, isUnsynced, markUnsynced } from './unsynced';

export interface UnsentDoc {
	id: string;
	idb: IndexeddbPersistence;
	pace: { leave: number; quiet: number };
	delivered(): boolean;
	/** The transport is destroyed. */
	ended(): boolean;
	/** The note is discarded, and its id must not go back into the list. */
	released(): boolean;
	/** Keeps the doc open until the returned function is called. */
	keep(): () => void;
}

export class LogUnsent {
	readonly #doc: UnsentDoc;
	/** This tab put the id in the list since the doc left it. */
	#marked = false;
	#checking = false;
	#checkAgain = false;
	#leaving = false;
	#loaded = 0;
	#takeOver: ReturnType<typeof setTimeout> | null = null;
	#changedAt = 0;
	#quiet: ReturnType<typeof setTimeout> | null = null;

	constructor(doc: UnsentDoc) {
		this.#doc = doc;
	}

	mark(): void {
		if (this.#doc.released()) return;
		markUnsynced(this.#doc.id);
		this.#marked = true;
	}

	/** IndexedDB loaded another tab's change into the doc. */
	loaded(): void {
		this.#loaded++;
	}

	/** Call after each change that this tab makes. Another tab can take the id
	    out of the list between two edits, so this tab checks again once the
	    edit is in IndexedDB. */
	changed(): void {
		this.#changedAt = Date.now();
		if (!this.#marked) this.mark();
		if (this.#checking) return void (this.#checkAgain = true);
		this.#checking = true;
		void this.#written().then(() => {
			this.#checking = false;
			if (!this.#doc.delivered()) this.mark();
			if (!this.#checkAgain) return;
			this.#checkAgain = false;
			this.changed();
		});
	}

	/** Another tab changed the list of unsent docs. A tab that put the id in
	    can close before it sends its typing, and this tab then sends it. */
	listChanged(): void {
		if (this.#doc.ended()) return;
		if (isUnsynced(this.#doc.id)) {
			this.#takeOver ??= setTimeout(() => {
				this.#takeOver = null;
				this.leaveSoon();
			}, this.#doc.pace.leave);
			return;
		}
		this.#marked = false;
		if (!this.#doc.delivered()) this.mark();
	}

	leaveSoon(): void {
		if (this.#leaving || this.#doc.ended() || !this.#doc.delivered()) return;
		const wait = this.#changedAt + this.#doc.pace.quiet - Date.now();
		if (wait > 0) {
			this.#quiet ??= setTimeout(() => {
				this.#quiet = null;
				this.leaveSoon();
			}, wait);
			return;
		}
		if (this.#marked || isUnsynced(this.#doc.id)) void this.#leave();
	}

	end(): void {
		if (this.#takeOver !== null) clearTimeout(this.#takeOver);
		this.#takeOver = null;
		if (this.#quiet !== null) clearTimeout(this.#quiet);
		this.#quiet = null;
	}

	/** Resolves once y-indexeddb has made the writes that it began before this call. */
	async #written(): Promise<void> {
		const { idb } = this.#doc;
		try {
			const db = idb.db ?? (await idb._db);
			await new Promise<void>((resolve) => {
				const txn = db.transaction('updates', 'readonly');
				txn.oncomplete = txn.onabort = txn.onerror = () => resolve();
			});
		} catch {
			// The database is closed, and the doc with it.
		}
	}

	async #load(): Promise<void> {
		if (this.#doc.idb.db === null || this.#doc.ended()) return;
		try {
			await fetchUpdates(this.#doc.idb);
		} catch {
			// The database is closed, and the doc with it.
		}
	}

	/** Before the id leaves the list, this tab loads what other tabs stored,
	    which queues it. It loads once more after, for a write that came in
	    between. */
	async #leave(): Promise<void> {
		this.#leaving = true;
		// Removing the id can close a doc that only the list kept open, and the
		// second load requires the doc.
		const drop = this.#doc.keep();
		try {
			await this.#load();
			if (!this.#doc.delivered()) return;
			forgetUnsynced(this.#doc.id);
			this.#marked = false;
			const before = this.#loaded;
			await this.#load();
			if (this.#loaded !== before || !this.#doc.delivered()) this.mark();
		} finally {
			this.#leaving = false;
			drop();
		}
	}
}
