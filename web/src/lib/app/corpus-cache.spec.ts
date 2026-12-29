import { describe, expect, it } from 'vitest';

import { CACHED_HEADER, corpusResponse } from './corpus-cache';

const PATH = '/api/notes';

function fakeCache(seed?: Response): Cache {
	const store = new Map<string, Response>();
	if (seed) store.set(PATH, seed);
	return {
		async match(key: RequestInfo | URL) {
			return store.get(String(key))?.clone();
		},
		async put(key: RequestInfo | URL, res: Response) {
			store.set(String(key), res);
		}
	} as unknown as Cache;
}

function corpusOf(notes: string[]): Response {
	return new Response(JSON.stringify({ notes }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

async function notesOf(res: Response): Promise<string[]> {
	return ((await res.json()) as { notes: string[] }).notes;
}

const req = new Request('http://x/api/notes');

describe('corpusResponse', () => {
	it('marks a corpus served from the cache, and only that one', async () => {
		const cache = fakeCache(corpusOf(['kept']));
		const offline = await corpusResponse(req, cache, PATH, async () => {
			throw new TypeError('Failed to fetch');
		});
		expect(offline.headers.get(CACHED_HEADER)).toBe('1');
		const bad = await corpusResponse(
			req,
			cache,
			PATH,
			async () => new Response('', { status: 503 })
		);
		expect(bad.headers.get(CACHED_HEADER)).toBe('1');
		const fresh = await corpusResponse(req, cache, PATH, async () => corpusOf(['fresh']));
		expect(fresh.headers.has(CACHED_HEADER)).toBe(false);
	});

	it('caches and returns a healthy response (network-first when the server is up)', async () => {
		const cache = fakeCache();
		const res = await corpusResponse(req, cache, PATH, async () => corpusOf(['fresh']));
		expect(res.status).toBe(200);
		expect(await notesOf(res)).toEqual(['fresh']);
		const cached = await cache.match(PATH);
		expect(cached && (await notesOf(cached))).toEqual(['fresh']);
	});

	it('strips the encoding headers before caching (fetch decodes the body, keeps the headers)', async () => {
		const cache = fakeCache();
		await corpusResponse(
			req,
			cache,
			PATH,
			async () =>
				new Response(JSON.stringify({ notes: ['fresh'] }), {
					status: 200,
					headers: {
						'content-type': 'application/json',
						'content-encoding': 'gzip',
						'content-length': '99'
					}
				})
		);
		const cached = await cache.match(PATH);
		expect(cached?.headers.get('content-encoding')).toBeNull();
		expect(cached?.headers.get('content-length')).toBeNull();
		expect(cached && (await notesOf(cached))).toEqual(['fresh']);
	});

	it('serves the last-known corpus when the server answers non-ok', async () => {
		const cache = fakeCache(corpusOf(['kept']));
		const res = await corpusResponse(
			req,
			cache,
			PATH,
			async () => new Response('boom', { status: 500 })
		);
		expect(res.status).toBe(200);
		expect(await notesOf(res)).toEqual(['kept']);
	});

	it.each([401, 403])(
		'passes a %i through instead of serving the cached corpus',
		async (status) => {
			const cache = fakeCache(corpusOf(['previous user']));
			const res = await corpusResponse(
				req,
				cache,
				PATH,
				async () => new Response('{"error":"unauthenticated"}', { status })
			);
			expect(res.status).toBe(status);
			const cached = await cache.match(PATH);
			expect(cached && (await notesOf(cached))).toEqual(['previous user']);
		}
	);

	it('serves the last-known corpus on any other 4xx', async () => {
		const cache = fakeCache(corpusOf(['kept']));
		const res = await corpusResponse(
			req,
			cache,
			PATH,
			async () => new Response('gone', { status: 404 })
		);
		expect(await notesOf(res)).toEqual(['kept']);
	});

	it('never lets a non-ok response evict the good corpus', async () => {
		const cache = fakeCache(corpusOf(['kept']));
		await corpusResponse(req, cache, PATH, async () => new Response('boom', { status: 503 }));
		const cached = await cache.match(PATH);
		expect(cached && (await notesOf(cached))).toEqual(['kept']);
	});

	it('surfaces the failure when the server is unhealthy and nothing is cached', async () => {
		const cache = fakeCache();
		const res = await corpusResponse(
			req,
			cache,
			PATH,
			async () => new Response('boom', { status: 500 })
		);
		expect(res.status).toBe(500);
	});

	it('serves the last-known corpus when the fetch throws (offline)', async () => {
		const cache = fakeCache(corpusOf(['kept']));
		const res = await corpusResponse(req, cache, PATH, () =>
			Promise.reject(new TypeError('offline'))
		);
		expect(await notesOf(res)).toEqual(['kept']);
	});

	it('rethrows offline when nothing is cached (a genuine first-load failure)', async () => {
		const cache = fakeCache();
		await expect(
			corpusResponse(req, cache, PATH, () => Promise.reject(new TypeError('offline')))
		).rejects.toThrow('offline');
	});
});
