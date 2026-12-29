import { afterEach, describe, expect, it, vi } from 'vitest';

import { notice } from '$lib/app/notice.svelte';
import { rng } from '$lib/bench/corpus';
import { carriesAll, classify, freeText, tagsOf } from './query';
import { NotesStore } from './store.svelte';
import type { Delta, Note, NotesSource } from './types';
import { REBUILD_SIZE, workerBuild } from './word-index';
import { deferred, reference, swapped, tick } from './word-index-testing';

// A delete drops the note's stored doc, and node has no IndexedDB.
vi.mock('./docs-chunk', async (original) => ({
	...(await original<typeof import('./docs-chunk')>()),
	dropDoc: () => {}
}));

const VOCAB = ['garden', 'Gardens', 'gar', 'lantern', 'lan', 'Café', 'cafe', 'note', 'x', 'moss'];
const TAGS = [[], ['a'], ['a', 'b'], ['b']];
const QUERIES = [
	...['garden', 'GAR', 'lan', 'cafe note', 'note cafe', '"garden lantern"', 'ard', 'x', 'zzz'],
	...['tag:a garden', 'tag:a tag:b lan', 'tag:- note', 'tag:b "x']
];

function server(rows: Note[]) {
	let cursor = 1;
	let ring: (cursor: number) => void = () => {};
	let delta: Delta = { notes: [], tombstones: [], cursor };
	const source: NotesSource = {
		list: async () => ({ notes: rows.map((n) => ({ ...n })), cached: false, cursor }),
		get: () => Promise.reject(new Error('unused')),
		create: () => Promise.reject(new Error('unused')),
		async update(id, patch) {
			rows = rows.map((n) => (n.id === id ? { ...n, ...patch } : n));
			return { ...rows.find((n) => n.id === id)! };
		},
		async delete(id) {
			rows = rows.filter((n) => n.id !== id);
		},
		neighbors: () => Promise.reject(new Error('no graph')),
		discover: () => Promise.reject(new Error('no graph')),
		discoverTitle: () => Promise.reject(new Error('no graph')),
		titles: async () => ({ titles: [], people: [] }),
		people: async () => [],
		delta: async () => delta,
		follow: (moved) => {
			ring = moved;
			return () => {};
		}
	};
	return {
		source,
		rows: () => rows,
		/** The next listing has these rows. */
		set(next: Note[]) {
			rows = next;
			cursor++;
		},
		/** The feed says the corpus moved, and the pull gets this answer. */
		async push(notes: Note[], tombstones: string[]) {
			const gone = new Set(tombstones);
			const changed = new Map(notes.map((n) => [n.id, n]));
			rows = [
				...notes.filter((n) => !rows.some((r) => r.id === n.id)),
				...rows.filter((r) => !gone.has(r.id)).map((r) => changed.get(r.id) ?? r)
			];
			delta = { notes: notes.map((n) => ({ ...n })), tombstones, cursor: ++cursor };
			ring(cursor);
			await tick();
		}
	};
}

function expected(store: NotesStore, q: string): Note[] {
	const parsed = classify(q);
	const tags = tagsOf(parsed);
	return reference(store.all, freeText(parsed)!).filter((n) => carriesAll(n, tags, store.me));
}

describe('free text against a plain scan', () => {
	for (const seed of [1, 2, 3]) {
		it(`follows random writes, with builds in flight (seed ${seed})`, async () => {
			const rand = rng(seed);
			const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
			const text = (min: number, max: number) =>
				Array.from({ length: min + Math.floor(rand() * (max - min + 1)) }, () => pick(VOCAB)).join(
					pick([' ', ' ', '-', '\n'])
				);
			let made = 0;
			const make = (): Note => {
				const stamp = `2026-01-01T00:00:${String(Math.floor(rand() * 60)).padStart(2, '0')}.000Z`;
				return {
					id: `n${String(made++).padStart(4, '0')}`,
					title: text(1, 3),
					body: text(0, 10),
					tags: pick(TAGS),
					created_at: stamp,
					updated_at: stamp
				};
			};

			const { build, queue, drain } = deferred();
			const srv = server(Array.from({ length: REBUILD_SIZE + 40 }, make));
			const store = new NotesStore(srv.source, build);
			store.me = 'u1';
			await store.load();
			store.follow();
			expect(queue).toHaveLength(1);
			expect(store.indexed).toBe(false);

			let exact = 0;
			let stale = 0;
			let rebuilds = 0;
			for (let step = 0; step < 120; step++) {
				const all = store.all;
				const op = rand();
				const some = () => pick(all);
				if (all.length === 0 || op < 0.12) store.insertLocal(make());
				else if (op < 0.3) store.patchLocal(some().id, text(0, 10), pick(['edit', 'copy']));
				else if (op < 0.45) {
					const meta = pick([{ title: text(1, 3) }, { tags: pick(TAGS) }, { titled: false }]);
					store.patchMeta(some().id, meta, pick(['edit', 'copy']));
				} else if (op < 0.57) {
					const n = pick(
						srv
							.rows()
							.flatMap((r) => store.byId(r.id) ?? [])
							.concat(some())
					);
					if (srv.rows().some((r) => r.id === n.id))
						await store.update(n.id, { body: n.body, tags: n.tags });
				} else if (op < 0.67) await store.delete(some().id);
				else if (op < 0.75) {
					const rows = srv.rows();
					srv.set([
						make(),
						...rows.slice(1).map((n) => (rand() < 0.05 ? { ...n, body: text(0, 10) } : n))
					]);
					await store.refresh();
				} else if (op < 0.8) {
					// more rows change than the index applies at a read
					srv.set(srv.rows().map((n) => ({ ...n, body: text(0, 10) })));
					await store.refresh();
				} else if (op < 0.92) {
					const rows = srv.rows();
					const edited = rows.length > 0 ? [{ ...pick(rows), title: text(1, 3) }] : [];
					const gone = rows.length > 1 ? [pick(rows.filter((r) => r.id !== edited[0]?.id)).id] : [];
					await srv.push([make(), ...edited], gone);
				} else await drain();

				for (let k = 0; k < 3; k++) {
					const q = pick(QUERIES);
					// the read comes first, because a read is what starts a build
					let got = store.match(q);
					if (queue.length > 0) {
						stale++;
						for (const n of got) expect(store.byId(n.id), q).toBe(n);
						if (!store.indexed) {
							expect(got, q).toEqual([]);
							expect(store.count(q), q).toBeNull();
						}
						if (rand() < 0.6) continue;
						for (let tries = 0; queue.length > 0 && tries < 5; tries++) {
							await drain();
							got = store.match(q);
							rebuilds++;
						}
						if (queue.length > 0) continue;
					}
					exact++;
					const want = expected(store, q);
					expect(store.indexed).toBe(true);
					expect(got, q).toEqual(want);
					expect(store.count(q), q).toBe(want.length);
				}
			}
			expect(exact).toBeGreaterThan(100);
			expect(stale).toBeGreaterThan(10);
			expect(rebuilds).toBeGreaterThan(1);
		});
	}
});

describe('before the first base', () => {
	const source = () => server([]).source;
	const note = (id: string, body: string): Note => ({
		id,
		title: id,
		body,
		tags: ['t'],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z'
	});

	it('answers nothing for free text, and null for its count, until the swap', async () => {
		const { build, drain } = deferred();
		const store = new NotesStore(source(), build);
		store.all = [note('a', 'kelp'), note('b', 'moss')];
		expect(store.indexed).toBe(false);
		expect(store.match('kelp')).toEqual([]);
		expect(store.count('kelp')).toBeNull();
		expect(store.count('tag:t kelp')).toBeNull();
		expect(store.count('tag:t')).toBe(2);
		expect(store.match('').map((n) => n.id)).toEqual(['b', 'a']);
		await drain();
		expect(store.indexed).toBe(true);
		expect(store.match('kelp').map((n) => n.id)).toEqual(['a']);
		expect(store.count('kelp')).toBe(1);
		expect(store.count('tag:t kelp')).toBe(1);
	});

	it('has an answer for a corpus that loaded empty, and builds when a note arrives', async () => {
		const { build, drain } = deferred();
		const store = new NotesStore(source(), build);
		expect(store.indexed).toBe(false);
		await store.load();
		expect(store.indexed).toBe(true);
		expect(store.count('kelp')).toBe(0);
		expect(build).not.toHaveBeenCalled();
		store.insertLocal(note('a', 'kelp'));
		expect(store.indexed).toBe(false);
		expect(store.count('kelp')).toBeNull();
		expect(build).toHaveBeenCalledTimes(1);
		await drain();
		expect(store.count('kelp')).toBe(1);
	});

	it('is one lookup by id, also for a note put in front', () => {
		const store = new NotesStore(source());
		store.all = [note('a', ''), note('b', '')];
		store.insertLocal(note('c', ''));
		expect(['a', 'b', 'c', 'd'].map((id) => store.byId(id)?.id)).toEqual([
			'a',
			'b',
			'c',
			undefined
		]);
		store.patchLocal('b', 'new', 'copy');
		expect(store.byId('b')).toBe(store.all[2]);
	});
});

describe('a build that fails', () => {
	afterEach(() => notice.clear());

	it('says search is unavailable once when the worker and the main thread both fail', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const flash = vi.spyOn(notice, 'flash');
		const build = workerBuild(() => {
			throw new Error('no worker');
		});
		const store = new NotesStore(server([]).source, build);
		const good: Note = {
			id: 'a',
			title: 'a',
			body: 'kelp',
			tags: [],
			created_at: '2026-01-01T00:00:00.000Z',
			updated_at: '2026-01-01T00:00:00.000Z'
		};
		// the build on the main thread can't read a row with no title
		const bad = { ...good, id: 'b', title: undefined as unknown as string };
		store.all = [good, bad];
		await tick();
		expect(flash).toHaveBeenCalledExactlyOnceWith('search unavailable');
		expect(store.indexed).toBe(false);
		expect(store.count('kelp')).toBeNull();

		store.all = [bad, good];
		await tick();
		expect(flash).toHaveBeenCalledTimes(1);

		store.all = [good];
		await tick();
		expect(store.indexed).toBe(true);
		expect(store.count('kelp')).toBe(1);
		// one line for the worker, and one for each build that failed
		expect(error).toHaveBeenCalledTimes(3);
		error.mockRestore();
		flash.mockRestore();
	});
});

describe('swapped', () => {
	it('waits for the base of a store on the default build', async () => {
		const store = new NotesStore(server([]).source);
		store.all = Array.from({ length: 3 }, (_, i) => ({
			id: `n${i}`,
			title: `t${i}`,
			body: 'kelp',
			tags: [],
			created_at: '2026-01-01T00:00:00.000Z',
			updated_at: '2026-01-01T00:00:00.000Z'
		}));
		expect(store.count('kelp')).toBeNull();
		await swapped(store);
		expect(store.count('kelp')).toBe(3);
	});
});
