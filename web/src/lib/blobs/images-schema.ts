// The page and the bytes worker both open the image database, so this file
// must import nothing that a worker can't load.

export const OUTBOX = 'outbox';
export const BYTES = 'bytes';
export const KEPT = 'kept';
/** The index of `kept` by the hash of the plain bytes. */
export const PLAIN = 'plain';

export function openImages(name: string): Promise<IDBDatabase> {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const req = indexedDB.open(name, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			db.createObjectStore(OUTBOX, { keyPath: 'name' });
			db.createObjectStore(BYTES);
			db.createObjectStore(KEPT, { keyPath: 'hash' }).createIndex(PLAIN, PLAIN);
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}
