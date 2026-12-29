// The rules for what is stored are in `sync.ts`.

import { KEYS_DB } from './state.svelte';

export { KEYS_DB };
const STORE = 'kv';

/** The times of the asks aren't in the database of the keys, because a sign-out
    deletes that database, and a sign-in by another person clears it. */
export const askedDb = (keys: string = KEYS_DB): string => `${keys}:asked`;

export interface Pair {
	/** Not extractable. */
	x25519: CryptoKey;
	/** Not extractable. */
	ecdsa: CryptoKey;
	/** The raw public keys, in base64url. */
	publicX25519: string;
	publicEcdsa: string;
}

export interface DeviceRecord extends Pair {
	user: string;
	id: string;
	/** Every recipient id that this device has had, `id` among them. */
	ids: string[];
}

export interface FormerRecord {
	user: string;
	ids: string[];
}

export interface StoredVersion {
	bytes: string;
	hash: string;
}

export interface ListRecord {
	/** From the device's first version to the newest that it verified. */
	versions: StoredVersion[];
	/** Two pages of the device verified two versions, or two records, with one number,
	    so the server is malicious. From then on, the device doesn't encrypt. */
	parted?: true;
}

export interface StoredSeriesRecord {
	bytes: string;
	sig: string;
	hash: string;
}

export interface SeriesRecordSet {
	/** From record 1, in order. */
	records: StoredSeriesRecord[];
}

export interface KeyRecordStored {
	id: string;
	/** HKDF, not extractable. */
	key: CryptoKey;
	/** This device's wrap of the key, which gives the bytes again. */
	wrap: string;
	to: string;
	made: boolean;
	/** A wrap of the series for this device, or for an anchor that it had open,
	    gave the key. A key that only a link gave isn't opened. */
	opened: boolean;
	/** Another recipient can open the key. */
	shared: boolean;
}

export interface RootRecord {
	key: string;
	list: number;
}

export interface SentRecord {
	route: 'first' | 'list' | 'user';
	body: unknown;
	/** The hash of the version or the record that the request stores. */
	hash: string;
	/** The server's time of the read that gave the nonce, in seconds. */
	time: number;
	/** The request sets this device up. `fresh` is true when the device had no list
	    before it. `root` is the root that the setup replaced. */
	setup?: { fresh: boolean; root: RootRecord | null };
}

/** Facts from the last read that `sync.ts` uses with no network. */
export interface FactsRecord {
	links: [newer: string, older: string][];
	/** `at` is the server's time of the read that found the wraps, in seconds. */
	stored: { key: string; to: string[]; at?: number } | null;
}

interface Records {
	device: DeviceRecord;
	former: FormerRecord;
	list: ListRecord;
	series: SeriesRecordSet;
	root: RootRecord;
	sent: SentRecord;
	/** The user id for which encryption is on. */
	on: string;
	facts: FactsRecord;
	ask: unknown;
	/** In the `askedDb` database. The time of each ask of the last 24 hours, in
	    milliseconds. */
	asked: number[];
}

/** Every page of the device has the list and the series in memory, so a write of
    either must go through `change` or `dropIf`, which read what another page stored. */
type Chained = 'list' | 'series';
type Plain = Exclude<keyof Records, Chained>;

/** A write of one of these, or of a user key, notifies the other pages of the
    device. */
const LOADED: readonly string[] = ['device', 'former', 'list', 'series', 'root', 'on', 'facts'];
type Loaded = 'device' | 'former' | 'list' | 'series' | 'root' | 'on' | 'facts';

export type Heard = 'stored' | 'cleared';

export type Snapshot = { [K in Loaded]: Records[K] | null } & { keys: KeyRecordStored[] };

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
	});
}

/** Resolves after the commit, because an abort undoes a write whose request
    succeeded. */
function committed(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () =>
			reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
	});
}

function open(name: string): Promise<IDBDatabase> {
	const req = indexedDB.open(name, 1);
	req.onupgradeneeded = () => req.result.createObjectStore(STORE);
	return request(req);
}

const KEY_PREFIX = 'keys/';

export class KeyDb {
	#db: IDBDatabase;
	#pages: BroadcastChannel | null;
	#closed = false;
	#writes = 0;

	private constructor(db: IDBDatabase) {
		this.#db = db;
		// A wipe in another tab deletes the database, and waits for this.
		db.onversionchange = () => this.close();
		this.#pages = typeof BroadcastChannel === 'function' ? new BroadcastChannel(db.name) : null;
	}

	static async open(name = KEYS_DB): Promise<KeyDb> {
		return new KeyDb(await open(name));
	}

	get name(): string {
		return this.#db.name;
	}

	/** `f` runs after the commit of each write that it hears. */
	onOther(f: (heard: Heard) => void): void {
		if (this.#pages) this.#pages.onmessage = (e: MessageEvent<Heard>) => f(e.data);
	}

	/** Counts the writes of this page. A snapshot read before a write doesn't have
	    it. */
	get writes(): number {
		return this.#writes;
	}

	#store(mode: IDBTransactionMode): IDBObjectStore {
		if (mode === 'readwrite') this.#writes++;
		return this.#db.transaction(STORE, mode).objectStore(STORE);
	}

	async #write(name: keyof Records | null, run: (store: IDBObjectStore) => void): Promise<void> {
		const store = this.#store('readwrite');
		run(store);
		await committed(store.transaction);
		this.#tell(name);
	}

	/** Null for a write of the user keys. */
	#tell(name: keyof Records | null): void {
		if (name === null || LOADED.includes(name)) this.#pages?.postMessage('stored' satisfies Heard);
	}

	async get<K extends keyof Records>(name: K): Promise<Records[K] | null> {
		return ((await request(this.#store('readonly').get(name))) as Records[K] | undefined) ?? null;
	}

	async heads(): Promise<{ list: Records['list'] | null; series: Records['series'] | null }> {
		const store = this.#store('readonly');
		const [list, series] = await Promise.all([
			request(store.get('list')),
			request(store.get('series'))
		]);
		return {
			list: (list as Records['list'] | undefined) ?? null,
			series: (series as Records['series'] | undefined) ?? null
		};
	}

	/** Each record that a keychain loads, in one transaction, so that a write of
	    another page doesn't fall between two of its reads. */
	async snapshot(): Promise<Snapshot> {
		const store = this.#store('readonly');
		const [names, values] = await Promise.all([
			request(store.getAllKeys()),
			request(store.getAll())
		]);
		const stored = new Map(names.map((name, i) => [name, values[i]]));
		const get = <K extends Loaded>(name: K) => (stored.get(name) as Records[K] | undefined) ?? null;
		return {
			device: get('device'),
			former: get('former'),
			list: get('list'),
			series: get('series'),
			root: get('root'),
			on: get('on'),
			facts: get('facts'),
			keys: names.flatMap((name, i) =>
				typeof name === 'string' && name.startsWith(KEY_PREFIX)
					? [values[i] as KeyRecordStored]
					: []
			)
		};
	}

	put<K extends Plain>(name: K, value: Records[K]): Promise<void> {
		return this.#write(name, (store) => store.put(value, name));
	}

	drop(name: Plain): Promise<void> {
		return this.#write(name, (store) => store.delete(name));
	}

	async owner(): Promise<string | null> {
		const [device, former] = [await this.get('device'), await this.get('former')];
		return device?.user ?? former?.user ?? (await this.get('on'));
	}

	/** `next` returns null to leave the record unchanged. */
	async change<K extends keyof Records>(
		name: K,
		next: (was: Records[K] | null) => Records[K] | null
	): Promise<boolean> {
		let wrote = false;
		const store = this.#store('readwrite');
		const read = store.get(name);
		read.onsuccess = () => {
			const value = next((read.result as Records[K] | undefined) ?? null);
			wrote = value !== null;
			if (wrote) store.put(value, name);
		};
		await committed(store.transaction);
		if (wrote) this.#tell(name);
		return wrote;
	}

	async dropIf<K extends keyof Records>(
		name: K,
		drops: (was: Records[K] | null) => boolean
	): Promise<boolean> {
		let dropped = false;
		const store = this.#store('readwrite');
		const read = store.get(name);
		read.onsuccess = () => {
			dropped = drops((read.result as Records[K] | undefined) ?? null);
			if (dropped) store.delete(name);
		};
		await committed(store.transaction);
		if (dropped) this.#tell(name);
		return dropped;
	}

	async userKeys(): Promise<KeyRecordStored[]> {
		const range = IDBKeyRange.bound(KEY_PREFIX, `${KEY_PREFIX}￿`);
		return (await request(this.#store('readonly').getAll(range))) as KeyRecordStored[];
	}

	putKey(key: KeyRecordStored): Promise<void> {
		return this.#write(null, (store) => store.put(key, KEY_PREFIX + key.id));
	}

	dropKey(id: string): Promise<void> {
		return this.#write(null, (store) => store.delete(KEY_PREFIX + id));
	}

	async clear(): Promise<void> {
		const store = this.#store('readwrite');
		store.clear();
		await committed(store.transaction);
		this.#pages?.postMessage('cleared' satisfies Heard);
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** A write that started before the close still notifies the other pages. */
	close(): void {
		this.#closed = true;
		this.#db.close();
		if (this.#pages) this.#pages.onmessage = null;
	}
}

async function stored<T>(name: string, read: (db: KeyDb) => Promise<T>): Promise<T | null> {
	// Opening a database that doesn't exist would create one.
	const names = await indexedDB.databases?.();
	if (names && !names.some((d) => d.name === name)) return null;
	const db = await KeyDb.open(name);
	try {
		return await read(db);
	} finally {
		db.close();
	}
}

export async function unsharedKey(name = KEYS_DB): Promise<boolean> {
	return (await stored(name, async (db) => (await db.userKeys()).some((k) => !k.shared))) ?? false;
}

export function keysOwner(name = KEYS_DB): Promise<string | null> {
	return stored(name, (db) => db.owner());
}

export async function clearKeys(name = KEYS_DB): Promise<void> {
	await stored(name, (db) => db.clear());
}
