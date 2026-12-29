// Runs in a worker, or on the main thread where no worker starts. The page
// makes each request and passes blobs in and out. This file must import
// nothing that a worker can't load.

import { decrypt, encrypt, keyIdOf } from '$lib/keys/aead';

import { BYTES, KEPT, PLAIN, openImages } from './images-schema';
import { MIME, hashPrefix, isImageOf, parseBlobName } from './name';

type Bytes = Uint8Array<ArrayBuffer>;

/** The names of the database and of the cache, and the prefix of the cache's
    keys. A spec passes its own. */
export interface Where {
	db: string;
	cache: string;
	route: string;
}

interface Kept {
	hash: string;
	plain: string;
	bytes: Bytes;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

/** A connection for one job; an open connection blocks a wipe of the device. */
async function withDb<T>(w: Where, f: (db: IDBDatabase) => Promise<T>): Promise<T> {
	const db = await openImages(w.db);
	try {
		return await f(db);
	} finally {
		db.close();
	}
}

const read = <T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> =>
	request(db.transaction(store).objectStore(store).get(key) as IDBRequest<T | undefined>);

function keep(db: IDBDatabase, kept: Kept): Promise<void> {
	return new Promise((resolve, reject) => {
		const t = db.transaction(KEPT, 'readwrite');
		t.objectStore(KEPT).put(kept);
		t.oncomplete = () => resolve();
		t.onerror = t.onabort = () => reject(t.error ?? new Error('the plain image was not kept'));
	});
}

async function cached(w: Where, name: string): Promise<Bytes | null> {
	if (typeof caches === 'undefined') return null;
	const hit = await (await caches.open(w.cache)).match(`${w.route}${name}`);
	return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
}

const blobOf = (name: string, bytes: Bytes): Blob => {
	const ext = parseBlobName(name)?.ext;
	return new Blob([bytes], ext ? { type: MIME[ext] } : {});
};

/** A failed read rejects; it must not count as a store with no bytes. */
async function taken(w: Where, name: string): Promise<Bytes | null> {
	const parsed = parseBlobName(name);
	if (!parsed) return null;
	const sources = [
		() => withDb(w, (db) => read<Bytes>(db, BYTES, name)),
		() =>
			withDb(w, async (db) => {
				const index = db.transaction(KEPT).objectStore(KEPT).index(PLAIN);
				return (await request(index.get(parsed.hash) as IDBRequest<Kept | undefined>))?.bytes;
			}),
		() => cached(w, name)
	];
	for (const source of sources) {
		const bytes = await source();
		if (bytes && (await isImageOf(name, bytes))) return bytes;
	}
	return null;
}

export async function own(w: Where, name: string): Promise<Blob | null> {
	const bytes = await withDb(w, (db) => read<Bytes>(db, BYTES, name));
	return bytes ? blobOf(name, bytes) : null;
}

export async function plain(w: Where, name: string): Promise<Blob | null> {
	const bytes = await taken(w, name);
	return bytes && blobOf(name, bytes);
}

/** Only reads the cache. A request would reveal the hash of the plain bytes
    to the server. */
export async function cachedPlain(w: Where, name: string): Promise<Blob | null> {
	const bytes = await cached(w, name).catch(() => null);
	return bytes && (await isImageOf(name, bytes)) ? blobOf(name, bytes) : null;
}

export interface Seal {
	/** The name of the line. */
	name: string;
	/** Plain bytes from the server. With null, the bytes that the device has. */
	from: Blob | null;
	/** The image key of the user key with the id `keyId`. */
	key: CryptoKey;
	keyId: string;
}

export interface Sealed {
	blob: Blob;
	/** The hash of the encrypted image. */
	hash: string;
}

/** The plain bytes of each image that `seal` encrypted, until `keepSealed` or
    `forgetSealed`. */
const sealed = new Map<string, Omit<Kept, 'hash'>>();

export async function seal(w: Where, job: Seal): Promise<Sealed | null> {
	const parsed = parseBlobName(job.name);
	const given = job.from && new Uint8Array(await job.from.arrayBuffer());
	const checked = given && (await isImageOf(job.name, given)) ? given : null;
	const bytes = job.from ? checked : await taken(w, job.name);
	if (!bytes || !parsed) return null;
	const value = await encrypt(job.key, job.keyId, { kind: 'image' }, bytes);
	const hash = await hashPrefix(value);
	sealed.set(hash, { plain: parsed.hash, bytes });
	return { blob: new Blob([value]), hash };
}

/** Only call this once the server took the encrypted image. */
export async function keepSealed(w: Where, hash: string): Promise<void> {
	const kept = sealed.get(hash);
	sealed.delete(hash);
	if (kept) await withDb(w, (db) => keep(db, { hash, ...kept }));
}

export async function forgetSealed(_w: Where, hash: string): Promise<void> {
	sealed.delete(hash);
}

/** `wrong`: `kept` has that encrypted image with another plain hash, or with
    bytes that aren't the line's image. A fetch of it would give the same. */
export type KeptAs = 'wrong' | 'absent';

/** The first image in `kept`, under one of `hashes`, that is the line's image;
    else what `kept` has under each hash. */
export async function keptFor(w: Where, name: string, hashes: string[]): Promise<Blob | KeptAs[]> {
	const parsed = parseBlobName(name);
	if (!parsed) return hashes.map(() => 'absent');
	return withDb(w, async (db) => {
		const store = () => db.transaction(KEPT).objectStore(KEPT);
		const right = new Set(await request(store().index(PLAIN).getAllKeys(parsed.hash)));
		const states: KeptAs[] = [];
		for (const hash of hashes) {
			const kept = right.has(hash) ? await read<Kept>(db, KEPT, hash) : undefined;
			if (kept && (await isImageOf(name, kept.bytes))) return blobOf(name, kept.bytes);
			const there = kept !== undefined || (await request(store().count(hash))) > 0;
			states.push(there ? 'wrong' : 'absent');
		}
		return states;
	});
}

export interface Open {
	/** The server's response for `<hash>.enc`. */
	blob: Blob;
	/** The hash that the field gives. */
	hash: string;
	/** The name of the line. */
	name: string;
	/** The image key of the user key whose id the bytes have. */
	key: CryptoKey;
}

/** `hash`: the bytes aren't the encrypted image of the field. `tag`: they
    don't decrypt under the key. `plain`: they aren't the image of the line. */
export type Opened = Blob | 'hash' | 'tag' | 'plain';

/** Null for bytes that aren't the encrypted image of the field, by their hash
    or their format. A malicious server must not choose which key the device
    reads. */
export async function keyOf(_w: Where, blob: Blob, hash: string): Promise<string | null> {
	const value = new Uint8Array(await blob.arrayBuffer());
	return (await hashPrefix(value)) === hash ? keyIdOf(value) : null;
}

export async function open(w: Where, job: Open): Promise<Opened> {
	const parsed = parseBlobName(job.name);
	const value = new Uint8Array(await job.blob.arrayBuffer());
	if ((await hashPrefix(value)) !== job.hash) return 'hash';
	const bytes = await decrypt(job.key, { kind: 'image' }, value);
	if (!bytes) return 'tag';
	if (!parsed || !(await isImageOf(job.name, bytes))) return 'plain';
	try {
		await withDb(w, (db) => keep(db, { hash: job.hash, plain: parsed.hash, bytes }));
	} catch {
		// If the keep fails, the next read fetches the encrypted image again.
	}
	return blobOf(job.name, bytes);
}
