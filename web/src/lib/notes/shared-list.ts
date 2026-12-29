// A tab that wrote the whole list from its own copy would drop the ids that
// another tab added.

import { browser } from '$app/environment';

export interface ListChange {
	added: string[];
	removed: string[];
	/** False for what another tab wrote. */
	own: boolean;
}

function get(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

/** The list as one JSON array under the list's key, the only form that
    a tab of an earlier release reads and writes. localStorage is
    user-writable. */
function arrayIds(text: string | null): Set<string> {
	let saved: unknown;
	try {
		saved = JSON.parse(text || '[]');
	} catch {
		saved = [];
	}
	return new Set(Array.isArray(saved) ? saved.filter((v) => typeof v === 'string') : []);
}

export class SharedList {
	readonly key: string;
	readonly #prefix: string;
	readonly #strict: boolean;
	/** Ids that storage has in either form, by this tab's last read or write. */
	#stored = new Set<string>();
	#array = new Set<string>();
	/** Ids that storage refused, which only this tab has. */
	#unstored = new Set<string>();
	#heard = new Set<(change: ListChange) => void>();

	/** With `strict`, an id that storage refuses isn't in the list. */
	constructor(key: string, strict = false) {
		this.key = key;
		this.#prefix = `${key}/`;
		this.#strict = strict;
		if (!browser) return;
		this.#array = arrayIds(get(key));
		this.#stored = new Set([...this.#keyed(), ...this.#array]);
		window.addEventListener('storage', (e) => {
			if (e.key === key) this.#arrayWritten(e.oldValue, e.newValue);
			else if (e.key?.startsWith(this.#prefix)) this.#sync([e.key.slice(this.#prefix.length)]);
			else if (e.key === null) {
				this.#array = arrayIds(get(key));
				this.#sync([...this.#stored, ...this.#keyed(), ...this.#array]);
			}
		});
	}

	#keyed(): string[] {
		try {
			return Object.keys(localStorage)
				.filter((k) => k.startsWith(this.#prefix))
				.map((k) => k.slice(this.#prefix.length));
		} catch {
			return [];
		}
	}

	#sync(ids: Iterable<string>): void {
		const added: string[] = [];
		const removed: string[] = [];
		for (const id of new Set(ids)) {
			const now = get(this.#prefix + id) !== null || this.#array.has(id);
			if (now === this.#stored.has(id)) continue;
			if (now) this.#stored.add(id);
			else this.#stored.delete(id);
			if (!this.#unstored.has(id)) (now ? added : removed).push(id);
		}
		if (added.length > 0 || removed.length > 0) this.#tell({ added, removed, own: false });
	}

	#readArray(also: string[] = []): void {
		const was = this.#array;
		this.#array = arrayIds(get(this.key));
		this.#sync([...was, ...this.#array, ...also]);
	}

	/** An id that a tab of an earlier release adds gets a key of its own, since
	    this tab's next write of the array can be from a copy that lacks it. */
	#arrayWritten(was: string | null, now: string | null): void {
		const before = arrayIds(was);
		const added = [...arrayIds(now)].filter((id) => !before.has(id));
		for (const id of added) this.#put(id);
		this.#readArray(added);
	}

	/** A tab of an earlier release only reads the array, so each change goes
	    into the array while it exists. It's kept even when empty, since that
	    tab reads its removal as a sign-out. */
	#writeArray(change: (ids: Set<string>) => boolean): void {
		const text = get(this.key);
		if (text === null) return;
		const ids = arrayIds(text);
		if (!change(ids)) return;
		try {
			localStorage.setItem(this.key, JSON.stringify([...ids]));
		} catch {
			// The array keeps what it had, and the read below lists that again.
		}
		this.#readArray();
	}

	#put(id: string): boolean {
		if (!browser) return true;
		try {
			localStorage.setItem(this.#prefix + id, '');
			return true;
		} catch {
			return false;
		}
	}

	#tell(change: ListChange): void {
		for (const f of this.#heard) f(change);
	}

	has(id: string): boolean {
		return this.#stored.has(id) || this.#unstored.has(id);
	}

	/** Whether storage has the id now. A `storage` event with another tab's
	    write can still be on its way. */
	hasNow(id: string): boolean {
		this.#readArray();
		this.#sync([id]);
		return this.has(id);
	}

	get size(): number {
		return this.#stored.size + this.#unstored.size;
	}

	ids(): string[] {
		return [...new Set([...this.#stored, ...this.#unstored])];
	}

	/** False when storage refused the id and the list is strict. */
	add(id: string): boolean {
		const known = this.has(id);
		if (get(this.#prefix + id) !== null || this.#put(id)) {
			this.#stored.add(id);
			this.#unstored.delete(id);
			this.#writeArray((ids) => !ids.has(id) && ids.add(id).has(id));
		} else if (this.#strict) return false;
		else this.#unstored.add(id);
		if (!known) this.#tell({ added: [id], removed: [], own: true });
		return true;
	}

	/** Whether storage has the id, by this tab's last read or write. */
	stored(id: string): boolean {
		return this.#stored.has(id);
	}

	/** True when an id left the list. Keeps an id that this tab hasn't read
	    yet. */
	delete(gone: Iterable<string>): boolean {
		if (this.size === 0) return false;
		const removed = [...new Set(gone)].filter((id) => this.has(id));
		if (removed.length === 0) return false;
		for (const id of removed) {
			try {
				localStorage.removeItem(this.#prefix + id);
			} catch {
				// When storage is blocked, only this tab had the id.
			}
			this.#stored.delete(id);
			this.#unstored.delete(id);
		}
		this.#writeArray((ids) => removed.filter((id) => ids.delete(id)).length > 0);
		this.#tell({ added: [], removed, own: true });
		return true;
	}

	onChange(f: (change: ListChange) => void): () => void {
		this.#heard.add(f);
		return () => void this.#heard.delete(f);
	}
}
