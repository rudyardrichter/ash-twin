/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

// A request this doesn't recognize passes through, so with a broken or
// evicted worker the app works as it does without one.
//
// Install must not call skipWaiting, because an open page loads its lazy
// chunks from the old worker. A page whose sync the server rejects sends
// SKIP_WAITING ($lib/app/pwa.ts), and then every open page reloads.

import { build, files, version } from '$service-worker';

import { CORPUS_CACHE, corpusResponse } from '$lib/app/corpus-cache';
import { BLOB_CACHE, cachesBlob } from '$lib/blobs/cache';

const sw = self as unknown as ServiceWorkerGlobalScope;

const SHELL_CACHE = `shell-${version}`;
/** Fonts from `build`, cached as they're fetched. They aren't precached,
    because `build` lists every subset of every family and a session uses a
    few. vite.config.ts keeps woff2 out of the inline limit for the same
    reason. */
const ASSET_CACHE = 'assets';

/** BLOB_CACHE must stay in this set, or a deploy deletes every image cached
    for offline. */
const KEEP = new Set([SHELL_CACHE, ASSET_CACHE, CORPUS_CACHE, BLOB_CACHE]);

const CORPUS_PATH = '/api/notes';

// '/' is the server's SPA fallback (index.html) for every client-side route,
// so it's the only navigation response cached.
const SHELL = '/';
const FONT = /\.(woff2?|ttf|otf)$/;
const PRECACHE = [SHELL, ...files, ...build.filter((p) => !FONT.test(p))];
const PRECACHE_SET = new Set(PRECACHE);
const ASSET_SET = new Set(build);

sw.addEventListener('install', (event) => {
	event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(PRECACHE)));
});

async function pruneOldCaches() {
	const names = await caches.keys();
	// Checked after the names are read, so a newer version's shell is never
	// among them.
	if (sw.registration.installing || sw.registration.waiting) return;
	for (const name of names) {
		if (!KEEP.has(name)) await caches.delete(name);
	}
	const assets = await caches.open(ASSET_CACHE);
	for (const req of await assets.keys()) {
		if (!ASSET_SET.has(new URL(req.url).pathname)) await assets.delete(req);
	}
}

sw.addEventListener('activate', (event) => {
	event.waitUntil(sw.clients.claim());
});

sw.addEventListener('message', (event) => {
	if (event.data === 'SKIP_WAITING') void sw.skipWaiting();
});

async function fromShellCache(key: string, req: Request): Promise<Response> {
	const cached = await caches.match(key, { cacheName: SHELL_CACHE });
	return cached ?? fetch(req);
}

/** Only for URLs whose content never changes: a hashed asset path, or a blob
    name that hashes its own bytes. A 404 isn't stored, since under such a
    URL it would be permanent. */
async function cacheFirst(name: string, req: Request): Promise<Response> {
	const cache = await caches.open(name);
	const cached = await cache.match(req);
	if (cached) return cached;
	const res = await fetch(req);
	// A blob of `MAX_BLOB_BYTES` ($lib/blobs/name.ts) can exceed the quota, so
	// the put can fail.
	// eslint-disable-next-line no-restricted-syntax -- a worker has no notice surface to import
	if (res.ok) void cache.put(req, res.clone()).catch(() => {});
	return res;
}

async function corpus(req: Request): Promise<Response> {
	const cache = await caches.open(CORPUS_CACHE);
	return corpusResponse(req, cache, CORPUS_PATH, (r) => fetch(r));
}

sw.addEventListener('fetch', (event) => {
	const req = event.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (url.origin !== sw.location.origin) return;

	// Address-bar visits to /api/* are mode:navigate too, and must get the
	// server's JSON, not the shell.
	if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/sync/')) {
		if (url.pathname === CORPUS_PATH && !url.search) event.respondWith(corpus(req));
		// A miss while offline rejects, and the img shows the note's placeholder.
		else if (cachesBlob(url.pathname)) event.respondWith(cacheFirst(BLOB_CACHE, req));
		return;
	}

	if (req.mode === 'navigate') {
		event.respondWith(fromShellCache(SHELL, req));
		// Don't move this to activate. After iOS kills the app, a waiting worker
		// can start as active without an activate event.
		event.waitUntil(pruneOldCaches());
	} else if (PRECACHE_SET.has(url.pathname)) {
		event.respondWith(fromShellCache(url.pathname, req));
	} else if (ASSET_SET.has(url.pathname)) {
		event.respondWith(cacheFirst(ASSET_CACHE, req));
	}
});
