// A set() during a send replaces the key's value, so a completed send must not
// clear the key without checking its rev, or the new value is dropped with no
// error.

export interface WriteQueueHooks<K> {
	sent?(key: K): void;
	/** The value stays queued; the next drain retries it. */
	failed?(key: K, err: unknown): void;
}

interface Held<V> {
	value: V;
	rev: number;
}

export class WriteQueue<K, V> {
	#send: (key: K, value: V) => Promise<void>;
	#hooks: WriteQueueHooks<K>;
	#pending = new Map<K, Held<V>>();
	#rev = 0;
	#running: Promise<void> | null = null;

	constructor(send: (key: K, value: V) => Promise<void>, hooks: WriteQueueHooks<K> = {}) {
		this.#send = send;
		this.#hooks = hooks;
	}

	set(key: K, value: V): void {
		this.#pending.set(key, { value, rev: ++this.#rev });
	}

	get(key: K): V | undefined {
		return this.#pending.get(key)?.value;
	}

	/** A send already in flight still reaches the server. */
	delete(key: K): void {
		this.#pending.delete(key);
	}

	has(key: K): boolean {
		return this.#pending.has(key);
	}

	keys(): K[] {
		return [...this.#pending.keys()];
	}

	get busy(): boolean {
		return this.#running !== null;
	}

	get settled(): boolean {
		return this.#running === null && this.#pending.size === 0;
	}

	/** Joins the drain already running instead of starting a second. */
	drain(): Promise<void> {
		if (this.#running) return this.#running;
		// Set before the pass starts, which may end in this tick and clear it.
		let done!: () => void;
		const running = new Promise<void>((r) => (done = r));
		this.#running = running;
		void this.#pass().then(done);
		return running;
	}

	// A failure ends the pass, or a server that is down would get one request per
	// queued key, back to back.
	async #pass(): Promise<void> {
		try {
			for (;;) {
				const next = this.#pending.entries().next();
				if (next.done) return;
				const [key, held] = next.value;
				try {
					await this.#send(key, held.value);
				} catch (err) {
					this.#rotate(key);
					this.#hooks.failed?.(key, err);
					return;
				}
				if (this.#owns(key, held)) this.#pending.delete(key);
				else this.#rotate(key);
				this.#hooks.sent?.(key);
			}
		} finally {
			// Cleared in the same tick as the empty check, so a value set after it
			// starts a new pass instead of joining one that has finished.
			this.#running = null;
		}
	}

	#owns(key: K, held: Held<V>): boolean {
		return this.#pending.get(key)?.rev === held.rev;
	}

	// Moves the key to the back, or a key the caller keeps rewriting would stay
	// at the head and starve the other keys.
	#rotate(key: K): void {
		const held = this.#pending.get(key);
		if (!held) return;
		this.#pending.delete(key);
		this.#pending.set(key, held);
	}
}
