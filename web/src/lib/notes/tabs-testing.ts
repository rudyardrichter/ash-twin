// Chromium gives each renderer process its own copy of localStorage, and a
// write of one process reaches the others later.

interface Write {
	key: string;
	oldValue: string | null;
	newValue: string | null;
	seq: number;
}

export interface Stored {
	get(key: string): string | undefined;
	set(key: string, value: string): void;
	delete(key: string): void;
	keys(): Iterable<string>;
}

const page = window.localStorage;

export const pageStorage: Stored = {
	get: (key) => page.getItem(key) ?? undefined,
	set: (key, value) => page.setItem(key, value),
	delete: (key) => page.removeItem(key),
	keys: () => Object.keys(page)
};

/** A test build gives some lists a key of their own in each spec file. */
export const keysOf = (prefix: string, id: string): string[] =>
	Object.keys(page).filter((key) => key.startsWith(prefix) && key.endsWith(`/${id}`));

/** Each key of the lists that have one of these keys. */
export const listsOf = (keys: string[]): string[] =>
	Object.keys(page).filter((key) =>
		keys.some((of) => key.startsWith(of.slice(0, of.lastIndexOf('/') + 1)))
	);

export function removedElsewhere(keys: Iterable<string>): void {
	for (const key of keys) {
		page.removeItem(key);
		window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
	}
}

export class Device {
	full = false;
	refused = 0;
	readonly #tabs = new Set<Tab>();
	#seq = 0;

	constructor(readonly stored: Stored = new Map<string, string>()) {}

	open(): Tab {
		const copy = new Map<string, string>();
		for (const key of this.stored.keys()) {
			const value = this.stored.get(key);
			if (value !== undefined) copy.set(key, value);
		}
		const tab = new Tab(this, copy);
		this.#tabs.add(tab);
		return tab;
	}

	wrote(from: Tab, key: string, newValue: string | null): number {
		const write = { key, oldValue: this.stored.get(key) ?? null, newValue, seq: ++this.#seq };
		if (newValue === null) this.stored.delete(key);
		else this.stored.set(key, newValue);
		for (const tab of this.#tabs) if (tab !== from) tab.inbox.push(write);
		return write.seq;
	}

	closed(tab: Tab): void {
		this.#tabs.delete(tab);
	}

	settle(): void {
		for (let busy = true; busy;) {
			busy = false;
			for (const tab of this.#tabs) while (tab.arrive() || tab.hear()) busy = true;
		}
	}
}

type Heard = (e: StorageEvent) => void;

export class Tab {
	readonly inbox: Write[] = [];
	readonly #due: Write[] = [];
	readonly #heard: Heard[] = [];
	readonly #storage: Storage;
	readonly written = new Map<string, number>();

	constructor(
		readonly device: Device,
		readonly copy: Map<string, string>
	) {
		this.#storage = storageOver(this);
	}

	/** Runs `f` as this tab: `localStorage` is this tab's copy, and a `storage`
	    listener that `f` adds hears this tab's events. */
	run<T>(f: () => T): T {
		const own = Object.getOwnPropertyDescriptor(window, 'localStorage');
		Object.defineProperty(window, 'localStorage', { value: this.#storage, configurable: true });
		const listen = window.addEventListener;
		const other = EventTarget.prototype.addEventListener.bind(window);
		window.addEventListener = ((type: string, heard: Heard, options?: AddEventListenerOptions) => {
			if (type === 'storage') this.#heard.push(heard);
			else other(type, heard as EventListener, options);
		}) as typeof window.addEventListener;
		try {
			return f();
		} finally {
			window.addEventListener = listen;
			if (own) Object.defineProperty(window, 'localStorage', own);
			else delete (window as { localStorage?: Storage }).localStorage;
		}
	}

	/** The copy takes the next write of another tab. Chromium keeps a value
	    that this tab wrote after it, and still sends the event. */
	arrive(): boolean {
		const write = this.inbox.shift();
		if (!write) return false;
		if ((this.written.get(write.key) ?? 0) < write.seq) {
			if (write.newValue === null) this.copy.delete(write.key);
			else this.copy.set(write.key, write.newValue);
		}
		this.#due.push(write);
		return true;
	}

	hear(): boolean {
		const write = this.#due.shift();
		if (!write) return false;
		const e = new StorageEvent('storage', write);
		this.run(() => {
			for (const f of this.#heard) f(e);
		});
		return true;
	}

	close(): void {
		this.device.closed(this);
		this.inbox.length = 0;
		this.#due.length = 0;
	}
}

function storageOver(tab: Tab): Storage {
	const { copy, device } = tab;
	const write = (key: string, newValue: string | null) => {
		if (newValue === null) copy.delete(key);
		else copy.set(key, newValue);
		tab.written.set(key, device.wrote(tab, key, newValue));
	};
	const api = {
		getItem: (key: string) => copy.get(key) ?? null,
		setItem(key: string, value: string) {
			// Chromium sends nothing for a value that its copy has already.
			if (copy.get(key) === value) return;
			if (device.full) {
				device.refused++;
				throw new DOMException('full', 'QuotaExceededError');
			}
			write(key, value);
		},
		removeItem(key: string) {
			if (copy.has(key)) write(key, null);
		},
		key: (i: number) => [...copy.keys()][i] ?? null,
		get length() {
			return copy.size;
		}
	};
	return new Proxy(api, {
		ownKeys: () => [...copy.keys()],
		getOwnPropertyDescriptor: (_, key) =>
			typeof key === 'string' && copy.has(key)
				? { enumerable: true, configurable: true, value: copy.get(key) }
				: undefined
	}) as unknown as Storage;
}
