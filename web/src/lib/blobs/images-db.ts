// `outbox` has an item for each image that must still reach a note or the
// server, and `bytes` has its plain bytes. `kept` has the plain image of each
// encrypted image that this device stored or drew. This file writes `bytes`
// and never reads it; `bytes.ts` does, in a worker when one starts.

import { dropRejection } from '$lib/app/errors';

import { BYTES, OUTBOX, openImages } from './images-schema';

type Bytes = Uint8Array<ArrayBuffer>;

const TEST = import.meta.env.MODE === 'test';
// Browser test files share one origin and run side by side.
export const IMAGES_DB = TEST ? `ashtwin:images:${Math.random()}` : 'ashtwin:images';
/** Where a build before this one kept the images that it hadn't uploaded. */
export const OLD_DB = TEST ? `ashtwin:blobs:${Math.random()}` : 'ashtwin:blobs';

export interface Answers {
	/** The time of the last paste of the image into the note on this device,
	    by its clock. Null for a note that only got a line of the image. */
	pasted: number | null;
	/** A pass can upload the image plain for the note, whether or not the
	    note's text has its line. */
	plain: boolean;
	/** The person deleted the note on this device. `listed`: its id was then
	    in the list of the notes that the device has as encrypted. */
	deleted: { listed: boolean } | null;
}

export interface Item {
	name: string;
	/** When the item was made, with a random part below a millisecond, so an
	    item that is deleted and made again is another item. */
	made: number;
	/** Raised by each write that no pass makes. */
	count: number;
	/** `bytes` has the plain bytes, from a paste or from a build before this one. */
	bytes: boolean;
	notes: Record<string, Answers>;
	/** The server has the plain bytes. */
	server: boolean;
	/** The device was done with an encrypted note of the item, at any time. */
	done: boolean;
	/** A build before this one pasted the image, and uploaded each image plain. */
	old: boolean;
}

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
	if (!opening) {
		opening = openImages(IMAGES_DB).then((db) => {
			// A wipe in another tab can't delete the database until this connection
			// closes.
			db.onversionchange = () => void closeImages();
			return db;
		});
		opening.catch(() => (opening = null));
	}
	return opening;
}

/** An open connection blocks the delete of the database. */
export async function closeImages(): Promise<void> {
	const db = await opening?.catch(() => null);
	opening = null;
	loaded = null;
	ready = false;
	mirror.clear();
	db?.close();
}

/** Resolves when the transaction has completed; only then is a write on disk. */
async function tx<T>(
	stores: string[],
	mode: IDBTransactionMode,
	run: (t: IDBTransaction) => () => T
): Promise<T> {
	const db = await open();
	return new Promise<T>((resolve, reject) => {
		const t = db.transaction(stores, mode);
		const read = run(t);
		t.oncomplete = () => resolve(read());
		t.onerror = () => reject(t.error);
		t.onabort = () => reject(t.error ?? new Error('a transaction of the images was aborted'));
	});
}

const mirror = new Map<string, Item>();
let loaded: Promise<ReadonlyMap<string, Item>> | null = null;
let ready = false;
const heard = new Set<(name: string, item: Item | undefined) => void>();
const channel =
	typeof window !== 'undefined' && typeof BroadcastChannel === 'function'
		? new BroadcastChannel(IMAGES_DB)
		: null;

function took(name: string, item: Item | undefined): void {
	if (item) mirror.set(name, item);
	else mirror.delete(name);
	for (const f of [...heard]) f(name, item);
}

if (channel)
	channel.onmessage = (e: MessageEvent<unknown>) => {
		const name = typeof e.data === 'string' ? e.data : null;
		if (name === null || !loaded) return;
		void readItem(name).then(
			(item) => took(name, item),
			dropRejection('the next change of the item tells the tab again')
		);
	};

/** Calls `f` with each item that this tab changed, and after a call of
    `items`, each item that another tab changed. */
export function onItems(f: (name: string, item: Item | undefined) => void): () => void {
	heard.add(f);
	return () => void heard.delete(f);
}

/** The tab's copy of the items, with no bytes. It follows each change of this
    tab, and of another tab where the browser has a `BroadcastChannel`. */
export function items(): Promise<ReadonlyMap<string, Item>> {
	loaded ??= readItems().then((all) => {
		for (const item of all) mirror.set(item.name, item);
		ready = true;
		return mirror;
	});
	loaded.catch(() => (loaded = null));
	return loaded;
}

export function itemsNow(): ReadonlyMap<string, Item> | null {
	return ready ? mirror : null;
}

export function readItems(): Promise<Item[]> {
	return tx([OUTBOX], 'readonly', (t) => {
		const all = t.objectStore(OUTBOX).getAll() as IDBRequest<Item[]>;
		return () => all.result;
	});
}

export function readItem(name: string): Promise<Item | undefined> {
	return tx([OUTBOX], 'readonly', (t) => {
		const one = t.objectStore(OUTBOX).get(name) as IDBRequest<Item | undefined>;
		return () => one.result;
	});
}

export interface Io {
	putBytes(bytes: Bytes): void;
	dropBytes(): void;
}

/** A read and a write of an item in one transaction, so two tabs don't write
    over each other. `f` returns the item to store, null to delete it with its
    bytes, or undefined to leave the item unchanged, and the result for the
    caller. */
export async function change<T>(
	name: string,
	f: (item: Item | undefined, io: Io) => readonly [Item | null | undefined, T]
): Promise<T> {
	let next: Item | null | undefined;
	let thrown: { err: unknown } | null = null;
	const result = await tx([OUTBOX, BYTES], 'readwrite', (t) => {
		const outbox = t.objectStore(OUTBOX);
		const bytes = t.objectStore(BYTES);
		const was = outbox.get(name) as IDBRequest<Item | undefined>;
		let out!: T;
		was.onsuccess = () => {
			try {
				[next, out] = f(was.result, {
					putBytes: (b) => void bytes.put(b, name),
					dropBytes: () => void bytes.delete(name)
				});
				if (next === null) {
					outbox.delete(name);
					bytes.delete(name);
				} else if (next) outbox.put(next);
			} catch (err) {
				thrown = { err };
				t.abort();
			}
		};
		return () => out;
	}).catch((err: unknown) => {
		throw thrown ? thrown.err : err;
	});
	if (next !== undefined) {
		took(name, next ?? undefined);
		channel?.postMessage(name);
	}
	return result;
}

/** Null when the browser lists its databases and the old one isn't there, so
    that a read doesn't create it. */
async function openOld(): Promise<IDBDatabase | null> {
	if (typeof indexedDB.databases === 'function') {
		const names = (await indexedDB.databases()).map((d) => d.name);
		if (!names.includes(OLD_DB)) return null;
	}
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(OLD_DB, 1);
		req.onupgradeneeded = () => req.result.createObjectStore(OUTBOX);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

async function old<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => () => T, none: T) {
	const db = await openOld();
	if (!db) return none;
	try {
		return await new Promise<T>((resolve, reject) => {
			const t = db.transaction(OUTBOX, mode);
			const read = run(t.objectStore(OUTBOX));
			t.oncomplete = () => resolve(read());
			t.onerror = t.onabort = () => reject(t.error ?? new Error('the old outbox was not read'));
		});
	} finally {
		db.close();
	}
}

export function oldNames(): Promise<string[]> {
	return old<string[]>(
		'readonly',
		(store) => {
			const keys = store.getAllKeys();
			return () => keys.result.map(String);
		},
		[]
	);
}

/** One row at a time; a read of every row would put each image in memory. */
export function oldBytes(name: string): Promise<Bytes | null> {
	return old<Bytes | null>(
		'readonly',
		(store) => {
			const row = store.get(name) as IDBRequest<{ bytes: Bytes } | undefined>;
			return () => row.result?.bytes ?? null;
		},
		null
	);
}

export function oldCount(): Promise<number> {
	return old<number>(
		'readonly',
		(store) => {
			const n = store.count();
			return () => n.result;
		},
		0
	);
}

export function oldDelete(name: string): Promise<void> {
	return old<void>(
		'readwrite',
		(store) => {
			store.delete(name);
			return () => undefined;
		},
		undefined
	);
}
