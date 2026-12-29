// The fake must pass the cases in `docs/blob.contract.json`, as `put_blob` and
// `get_blob` in server/src/api.rs do.

import vectorFile from '../../../../docs/blob-name.vectors.json';

import { encrypt, imageKey } from '$lib/keys/aead';
import type { UserKey } from '$lib/notes/log-transport';

import { BLOB_CACHE, BLOB_ROUTE } from './cache';
import { IMAGES_DB, OLD_DB, closeImages } from './images-db';
import { BYTES, KEPT, openImages } from './images-schema';
import {
	MAX_BLOB_BYTES,
	encryptedName,
	hashPrefix,
	isEncryptedName,
	parseBlobName,
	sniffImage,
	MIME
} from './name';

type Bytes = Uint8Array<ArrayBuffer>;

const OVERHEAD = 37;
const FORMAT = 0x01;
const HASH = /^[0-9a-f]{32}$/;

const json = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export interface BlobCall {
	method: string;
	name: string;
	bytes: Bytes | null;
}

export class FakeBlobs {
	/** One object for each hash, as in the bucket. */
	readonly objects = new Map<string, Bytes>();
	readonly asked: BlobCall[] = [];
	/** The id of the caller's newest user key. */
	newest: string | null = null;
	max = MAX_BLOB_BYTES;
	/** Whether the caller can read a note with a line that has the hash. */
	shows: (hash: string) => boolean = () => true;
	/** A throw fails the request as with no network, a `Response` is the answer, and
	    a promise delays it. */
	before: ((call: BlobCall) => void | Response | Promise<void | Response>) | null = null;
	offline = false;

	get puts(): BlobCall[] {
		return this.asked.filter((c) => c.method === 'PUT');
	}

	get gets(): BlobCall[] {
		return this.asked.filter((c) => c.method === 'GET');
	}

	install(): () => void {
		const was = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (!url.pathname.startsWith(BLOB_ROUTE)) return was(input, init);
			const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
			const sent = init?.body ?? null;
			const bytes = sent === null ? null : new Uint8Array(await new Response(sent).arrayBuffer());
			return this.answer(method, decodeURIComponent(url.pathname.slice(BLOB_ROUTE.length)), bytes);
		};
		return () => void (globalThis.fetch = was);
	}

	async answer(method: string, name: string, bytes: Bytes | null): Promise<Response> {
		const call = { method, name, bytes };
		this.asked.push(call);
		if (this.offline) throw new TypeError('Failed to fetch');
		const early = await this.before?.(call);
		if (early instanceof Response) return early;
		if (method === 'PUT') return this.put(name, bytes ?? new Uint8Array(0));
		if (method === 'GET') return this.get(name);
		return json(405, { error: 'method not allowed' });
	}

	async put(name: string, bytes: Bytes): Promise<Response> {
		const refuse = (message: string) => json(422, { error: message });
		let hash = isEncryptedName(name) ? name.slice(0, -'.enc'.length) : '';
		// The server only treats a name as encrypted when its hash parses, so a
		// malformed one gets the cap of a plain image.
		if (HASH.test(hash)) {
			if (bytes.length > this.max + OVERHEAD)
				return json(413, { error: `blob exceeds the ${this.max + OVERHEAD} byte cap` });
			if ((await hashPrefix(bytes)) !== hash) return refuse('bytes do not hash to the name');
			if (bytes.length < OVERHEAD || bytes[0] !== FORMAT)
				return refuse('an encrypted value starts with the byte 0x01 and has at least 37 bytes');
			if (hex(bytes.subarray(1, 9)) !== this.newest)
				return json(409, {
					error: 'the value is not under your newest user key',
					key: this.newest
				});
		} else {
			if (bytes.length > this.max)
				return json(413, { error: `blob exceeds the ${this.max} byte cap` });
			const parsed = parseBlobName(name);
			if (!parsed) return refuse('malformed blob name');
			if ((await hashPrefix(bytes)) !== parsed.hash) return refuse('bytes do not hash to the name');
			if (sniffImage(bytes) !== parsed.ext) return refuse(`bytes are not a ${parsed.ext} image`);
			hash = parsed.hash;
		}
		const had = this.objects.has(hash);
		if (!had) this.objects.set(hash, bytes.slice());
		return json(had ? 200 : 201, { name });
	}

	get(name: string): Response {
		const absent = () => json(404, { error: 'not found' });
		const headers = (type: string) => ({
			'content-type': type,
			'cache-control': 'private, max-age=31536000, immutable',
			'x-content-type-options': 'nosniff'
		});
		if (isEncryptedName(name)) {
			const hash = name.slice(0, -'.enc'.length);
			if (!HASH.test(hash)) return json(422, { error: 'malformed blob name' });
			const object = this.objects.get(hash);
			if (object?.[0] !== FORMAT) return absent();
			return new Response(object.slice(), { headers: headers('application/octet-stream') });
		}
		const parsed = parseBlobName(name);
		if (!parsed) return json(422, { error: 'malformed blob name' });
		const object = this.shows(parsed.hash) ? this.objects.get(parsed.hash) : undefined;
		const ext = object && sniffImage(object);
		if (!object || !ext) return absent();
		return new Response(object.slice(), { headers: headers(MIME[ext]) });
	}

	encrypted(): Bytes[] {
		return [...this.objects.values()].filter((o) => o[0] === FORMAT);
	}

	hasPlain(name: string): boolean {
		const hash = parseBlobName(name)?.hash;
		const object = hash === undefined ? undefined : this.objects.get(hash);
		return object !== undefined && sniffImage(object) !== null;
	}
}

export interface Image {
	name: string;
	bytes: Bytes;
}

const fromBase64 = (b64: string): Bytes => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** The images of the shared vectors, which decode. */
export const VECTORS: (Image & { type: string; dpr: number })[] = vectorFile.vectors.map((v) => ({
	name: v.expected_name,
	bytes: fromBase64(v.bytes_b64),
	type: v.type,
	dpr: v.dpr
}));

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bytes that sniff as a PNG and decode as nothing. */
export async function image(seed: string, size = 64): Promise<Image> {
	const bytes = new Uint8Array(Math.max(size, PNG.length + 1));
	bytes.set(PNG);
	bytes.set(new TextEncoder().encode(seed).subarray(0, bytes.length - PNG.length), PNG.length);
	return { name: `${await hashPrefix(bytes)}-4x2.png`, bytes };
}

export const lineOf = (name: string): string => `![](${name})`;

export const encryptedNameOf = async (bytes: Bytes): Promise<string> =>
	encryptedName(await hashPrefix(bytes));

function dropDatabase(name: string): Promise<void> {
	return new Promise((resolve) => {
		const req = indexedDB.deleteDatabase(name);
		req.onsuccess = req.onerror = req.onblocked = () => resolve();
	});
}

export async function wipeImages(): Promise<void> {
	await closeImages();
	await Promise.all([dropDatabase(IMAGES_DB), dropDatabase(OLD_DB), caches.delete(BLOB_CACHE)]);
}

/** A row as a build before this one stored it at a paste. */
export function oldRow(image: Image): Promise<void> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(OLD_DB, 1);
		req.onupgradeneeded = () => req.result.createObjectStore('outbox');
		req.onerror = () => reject(req.error);
		req.onsuccess = () => {
			const db = req.result;
			const t = db.transaction('outbox', 'readwrite');
			t.objectStore('outbox').put({ bytes: image.bytes, mime: 'image/png' }, image.name);
			t.oncomplete = () => {
				db.close();
				resolve();
			};
			t.onerror = () => reject(t.error);
		};
	});
}

export async function cacheHas(name: string): Promise<boolean> {
	return (await caches.match(`${BLOB_ROUTE}${name}`, { cacheName: BLOB_CACHE })) !== undefined;
}

export interface Kept {
	hash: string;
	plain: string;
	bytes: Bytes;
}

/** One request over a connection of its own, as the bytes worker makes it. */
async function stored<T>(
	store: string,
	mode: IDBTransactionMode,
	ask: (s: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const db = await openImages(IMAGES_DB);
	try {
		return await new Promise<T>((resolve, reject) => {
			const t = db.transaction(store, mode);
			const req = ask(t.objectStore(store));
			t.oncomplete = () => resolve(req.result);
			t.onerror = t.onabort = () => reject(t.error);
		});
	} finally {
		db.close();
	}
}

export async function itemBytes(name: string): Promise<Bytes | null> {
	const get = (s: IDBObjectStore) => s.get(name) as IDBRequest<Bytes | undefined>;
	return (await stored(BYTES, 'readonly', get)) ?? null;
}

export async function keptAt(hash: string): Promise<Kept | null> {
	const get = (s: IDBObjectStore) => s.get(hash) as IDBRequest<Kept | undefined>;
	return (await stored(KEPT, 'readonly', get)) ?? null;
}

export async function keptAll(): Promise<Kept[]> {
	return stored(KEPT, 'readonly', (s) => s.getAll() as IDBRequest<Kept[]>);
}

export async function putKept(kept: Kept): Promise<void> {
	await stored(KEPT, 'readwrite', (s) => s.put(kept));
}

export async function sealedImage(key: UserKey, plain: Bytes): Promise<Bytes> {
	return encrypt(await imageKey(key.key), key.id, { kind: 'image' }, plain);
}

export const bytesOf = async (blob: Blob): Promise<Bytes> =>
	new Uint8Array(await blob.arrayBuffer());
