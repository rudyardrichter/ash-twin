// The caching policy for the corpus (`GET /api/notes`), kept out of the
// service worker so it can be tested without a ServiceWorkerGlobalScope.

/** Unversioned; a shell upgrade must not delete the only offline copy of the
    notes. */
export const CORPUS_CACHE = 'corpus';

/** The next user on this device must not be served this one's notes offline. */
export async function clearCorpus(): Promise<void> {
	// Absent outside a secure context, where the worker never ran either.
	await globalThis.caches?.delete(CORPUS_CACHE);
}

/** Without the cached fallback, the store would show its load-error screen.
    A 401 or 403 must reach the page, and the cached corpus may be another
    user's. */
export async function corpusResponse(
	req: Request,
	cache: Cache,
	path: string,
	doFetch: (req: Request) => Promise<Response>
): Promise<Response> {
	try {
		const res = await doFetch(req);
		if (res.ok) {
			void cache.put(path, decodedForCache(res.clone()));
			return res;
		}
		if (res.status === 401 || res.status === 403) return res;
		return (await cachedCorpus(cache, path)) ?? res;
	} catch (err) {
		const cached = await cachedCorpus(cache, path);
		if (cached) return cached;
		throw err;
	}
}

/** A corpus served from the cache can list a note the server has since
    deleted, or miss one created since. */
export const CACHED_HEADER = 'x-ashtwin-cached';

async function cachedCorpus(cache: Cache, path: string): Promise<Response | undefined> {
	const hit = await cache.match(path);
	if (!hit) return undefined;
	const headers = new Headers(hit.headers);
	headers.set(CACHED_HEADER, '1');
	return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

/** A fetched gzipped response has a decoded body but the original
    Content-Encoding and Content-Length; iOS Safari reads that as corrupt. */
function decodedForCache(res: Response): Response {
	const headers = new Headers(res.headers);
	headers.delete('content-encoding');
	headers.delete('content-length');
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
