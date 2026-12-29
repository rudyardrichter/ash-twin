// The service worker's image cache. It only has images that the server has
// plain, so a hit says nothing about an encrypted note. The worker imports
// this file, so it must import nothing that a worker can't load.

import { MIME, isEncryptedName, parseBlobName } from './name';

// Browser test files share one origin and run side by side.
export const BLOB_CACHE = import.meta.env.MODE === 'test' ? `blobs:${Math.random()}` : 'blobs';
export const BLOB_ROUTE = '/api/blobs/';

/** Whether the worker serves a request for `pathname` from the cache, and
    stores the server's response there. */
export function cachesBlob(pathname: string): boolean {
	return pathname.startsWith(BLOB_ROUTE) && !isEncryptedName(pathname);
}

/** Only call this for an image that the server has taken plain. Cache Storage is
    evictable, so this is no durable copy. */
export async function seedCache(name: string, image: Blob): Promise<void> {
	const ext = parseBlobName(name)?.ext;
	if (!ext || typeof caches === 'undefined') return;
	const cache = await caches.open(BLOB_CACHE);
	await cache.put(
		`${BLOB_ROUTE}${name}`,
		new Response(image, {
			headers: {
				'content-type': MIME[ext],
				'cache-control': 'private, max-age=31536000, immutable',
				'x-content-type-options': 'nosniff'
			}
		})
	);
}
