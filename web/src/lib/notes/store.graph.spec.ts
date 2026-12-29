import { afterEach, describe, expect, it, vi } from 'vitest';

import { titleOptions } from '$lib/app/complete';
import { linkTargets, rankTargets } from '$lib/app/link-complete';
import { ApiError } from '$lib/api/client';

import { NotesStore } from './store.svelte';
import type { Listing, Neighbors, Note, NotesSource, Person, Stub, TitleMatch } from './types';

const ME = 'u-dev';
/** Must match the store's debounce before a fresh-link lookup. */
const FRESH_MS = 300;
const MIRA = 'u-mira';

function note(id: string, over: Partial<Note> = {}): Note {
	return {
		id,
		owner: ME,
		title: id,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		...over
	};
}

const tidepools: Stub = { id: 'tp', title: 'Tidepools', owner: MIRA, to: ['walk'] };
const mira: Person = { id: MIRA, handle: 'mira', hue: 330 };
const graph = (stubs: Stub[] = [tidepools]): Neighbors => ({
	me: ME,
	stubs,
	people: [{ id: ME, handle: 'dev', hue: null }, mira]
});

interface Fake extends NotesSource {
	calls: string[];
	listing: () => Listing;
	graph: () => Neighbors;
}

function source(corpus: Note[] = []): Fake {
	const calls: string[] = [];
	const src: Fake = {
		calls,
		listing: (): Listing => ({ notes: corpus.map((n) => ({ ...n })), cached: false, cursor: 0 }),
		graph: (): Neighbors => graph(),
		async list() {
			calls.push('list');
			return src.listing();
		},
		async get(id: string): Promise<Note> {
			calls.push(`get ${id}`);
			return note(id, { owner: MIRA, title: 'Sandbar', body: 'gulls' });
		},
		async create() {
			calls.push('create');
			return note('made');
		},
		async update(): Promise<Note> {
			throw new Error('unused');
		},
		async delete() {},
		async neighbors() {
			calls.push('neighbors');
			return src.graph();
		},
		async discover(id: string, from: string): Promise<Note> {
			calls.push(`discover ${id} ${from}`);
			return note(id, { owner: MIRA, title: 'Tidepools', body: 'anemones' });
		},
		async discoverTitle(title: string): Promise<Note> {
			calls.push(`discoverTitle ${title}`);
			return note('found', { owner: MIRA, title, body: 'anemones' });
		},
		async titles(ts: string[]) {
			calls.push(`titles ${ts.join(',')}`);
			return { titles: [], people: [] as Person[] };
		},
		async people(ids: string[]) {
			calls.push(`people ${ids.join(',')}`);
			return [mira].filter((p) => ids.includes(p.id));
		},
		delta: async (since) => ({ notes: [], tombstones: [], cursor: since }),
		follow: () => () => {}
	};
	return src;
}

async function loaded(src: Fake): Promise<NotesStore> {
	const store = new NotesStore(src);
	await store.load();
	await vi.waitFor(() => expect(store.me).toBe(ME));
	return store;
}

const walk = note('walk', { title: 'Beach walk', body: 'down to the [[Tidepools]]' });

describe('linkState', () => {
	it('is own, friend, stub or dangling by the target, never by the writer', async () => {
		const herons = note('nh', { owner: MIRA, title: 'Night herons' });
		const store = await loaded(source([walk, herons]));
		expect(store.linkState('beach walk')).toEqual({ kind: 'own', note: store.byId('walk') });
		expect(store.linkState('Night herons')).toEqual({ kind: 'friend', note: store.byId('nh') });
		expect(store.linkState('tidepools')).toEqual({ kind: 'stub', stub: tidepools });
		expect(store.linkState('Sandbar')).toEqual({ kind: 'dangling' });
	});

	it('counts every note as the viewer’s own until `me` is known', () => {
		const store = new NotesStore(source());
		store.all = [note('nh', { owner: MIRA, title: 'Night herons' })];
		expect(store.linkState('Night herons').kind).toBe('own');
	});

	it('counts a minted note with no owner yet as the viewer’s own', async () => {
		const store = await loaded(source());
		store.insertLocal({ ...note('fresh', { title: 'Fresh' }), owner: undefined });
		expect(store.linkState('Fresh').kind).toBe('own');
	});
});

describe('holderOf', () => {
	it('is another titled note, else a stub, never the asking note or a draft', async () => {
		const mine = note('mine', { title: 'Tidepools' });
		const scrap = note('scrap', { title: 'Sandbar', titled: false });
		const herons = note('nh', { owner: MIRA, title: 'Night herons' });
		const store = await loaded(source([mine, scrap, herons]));
		expect(store.holderOf('night herons', 'mine')).toEqual({
			title: 'Night herons',
			id: 'nh',
			owner: MIRA
		});
		expect(store.holderOf('Tidepools', 'other')).toEqual({
			title: 'Tidepools',
			id: 'mine',
			owner: ME
		});
		expect(store.holderOf('Tidepools', 'mine')).toEqual({
			title: 'Tidepools',
			id: 'tp',
			owner: MIRA
		});
		expect(store.holderOf('Sandbar', 'other')).toBeNull();
	});

	it('only looks in the namespace of the note that asks', async () => {
		// The title's ids are in corpus order, so for each asker the first note of
		// the title is in another namespace.
		const store = await loaded(
			source([
				note('hers', { owner: MIRA, title: 'Journal', private: true, shared: true }),
				note('mine', { title: 'Journal', private: true }),
				note('pub', { owner: MIRA, title: 'Journal' }),
				note('herons', { owner: MIRA, title: 'Night herons' }),
				note('scrap', { title: 'a line', titled: false, private: true }),
				note('lent', { owner: MIRA, title: 'a line', titled: false, private: true, shared: true }),
				note('open', { title: 'a line', titled: false })
			])
		);
		const mine = { title: 'Journal', id: 'mine', owner: ME };
		expect(store.holderOf('journal', 'scrap')).toEqual(mine);
		expect(store.holderOf('Journal', 'mine')).toBeNull();
		expect(store.holderOf('Night herons', 'scrap')).toBeNull();
		expect(store.holderOf('Tidepools', 'scrap')).toBeNull();
		expect(store.holderOf('Journal', 'lent')).toBeNull();
		expect(store.holderOf('Journal', 'open')).toEqual({ title: 'Journal', id: 'pub', owner: MIRA });
		expect(store.holderOf('Tidepools', 'open')).toEqual({
			title: 'Tidepools',
			id: 'tp',
			owner: MIRA
		});
	});
});

describe('byTitle', () => {
	const pub = note('pub', { owner: MIRA, title: 'Journal' });
	const hers = note('hers', { owner: MIRA, title: 'Journal', private: true, shared: true });

	it('returns the viewer’s own private note before a public note of the title', async () => {
		const mine = note('mine', { title: 'journal', private: true });
		const store = await loaded(source([hers, pub, mine]));
		expect(store.byTitle('Journal')?.id).toBe('mine');
		expect(store.linkState('JOURNAL')).toEqual({ kind: 'own', note: store.byId('mine') });
	});

	it('never returns a private note someone else owns', async () => {
		expect((await loaded(source([hers, pub]))).byTitle('Journal')?.id).toBe('pub');
		const store = await loaded(source([hers]));
		expect(store.byTitle('Journal')).toBeUndefined();
		expect(store.linkState('Journal')).toEqual({ kind: 'dangling' });
	});
});

describe('drafts', () => {
	it('are no link’s target, own or not, and no completion', async () => {
		const scrap = note('scrap', { title: 'Tidepools', titled: false, body: 'low tide' });
		const lit = note('lit', { owner: MIRA, title: 'Low tide', titled: false });
		const linker = note('linker', { title: 'Log', body: 'see [[Tidepools]] and [[Low tide]]' });
		const store = await loaded(source([walk, scrap, lit, linker]));
		expect(store.byTitle('tidepools')).toBeUndefined();
		expect(store.isDraft('scrap')).toBe(true);
		expect(store.isDraft('walk')).toBe(false);
		expect(store.linkState('Tidepools')).toEqual({ kind: 'stub', stub: tidepools });
		expect(store.linkState('Low tide')).toEqual({ kind: 'dangling' });
		expect(store.backlinksOf(store.byId('lit')!)).toEqual([]);
		expect(rankTargets('t', linkTargets(store.all, '', 0))).toEqual([]);
		const { options } = titleOptions(linkTargets(store.all, '', 0), 0)('');
		expect(options.map((o) => o.label)).toEqual(['Beach walk', 'Log']);
	});

	it('take a title once their doc types one', async () => {
		const store = await loaded(source([note('scrap', { title: 'Sandbar', titled: false })]));
		store.patchMeta('scrap', { title: 'Sandbar', titled: true }, 'edit');
		expect(store.linkState('sandbar').kind).toBe('own');
	});
});

describe('stubs', () => {
	it('never enter the corpus or completion', async () => {
		const store = await loaded(source([walk]));
		expect(store.all.map((n) => n.id)).toEqual(['walk']);
		expect(store.match('Tidepools').map((n) => n.id)).toEqual(['walk']);
		expect(rankTargets('tide', linkTargets(store.all, '', 0))).toEqual([]);
	});

	it('is dropped once its id arrives as a note', async () => {
		const store = await loaded(source([walk]));
		store.insertLocal(note('tp', { owner: MIRA, title: 'Tidepools' }));
		expect(store.stubByTitle('Tidepools')).toBeUndefined();
		expect(store.linkState('Tidepools').kind).toBe('friend');
	});

	it('are replaced whole by a neighbors answer and kept when one fails', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		src.graph = () => {
			throw new ApiError(500, 'down');
		};
		await store.refresh();
		expect(store.stubByTitle('Tidepools')).toEqual(tidepools);
		const sandbar: Stub = { id: 'sb', title: 'Sandbar', owner: MIRA, to: [] };
		src.graph = () => graph([sandbar]);
		await store.refresh();
		await vi.waitFor(() => expect(store.stubByTitle('Sandbar')).toEqual(sandbar));
		expect(store.stubByTitle('Tidepools')).toBeUndefined();
	});
});

describe('backlinks from stubs', () => {
	it('lists the stubs linking a note by title, and drops one whose note arrives', async () => {
		const src = source([walk]);
		const sandbar: Stub = { id: 'sb', title: 'Sandbar', owner: MIRA, to: ['walk', 'x'] };
		const away: Stub = { id: 'aw', title: 'Away', owner: MIRA, to: [] };
		src.graph = () => graph([tidepools, sandbar, away]);
		const store = await loaded(src);
		expect(store.stubsTo(walk).map((s) => s.id)).toEqual(['sb', 'tp']);
		store.insertLocal(note('sb', { owner: MIRA, title: 'Sandbar' }));
		expect(store.stubsTo(walk).map((s) => s.id)).toEqual(['tp']);
	});
});

describe('a local edit', () => {
	it('names the viewer as its last editor, and replication leaves the server’s', async () => {
		const page = note('tp', { owner: MIRA, title: 'Tidepools', updated_by: MIRA });
		const store = await loaded(source([page]));
		store.patchLocal('tp', 'from afar', 'copy');
		expect(store.byId('tp')!.updated_by).toBe(MIRA);
		store.patchLocal('tp', 'by hand', 'edit');
		expect(store.byId('tp')!.updated_by).toBe(ME);
	});

	it('is the viewer’s while `me` is unknown, never the last editor’s', () => {
		const store = new NotesStore(source());
		store.all = [note('tp', { owner: MIRA, title: 'Tidepools', updated_by: MIRA })];
		store.patchLocal('tp', 'offline', 'edit');
		expect(store.byId('tp')!.updated_by).toBeUndefined();
	});
});

describe('people', () => {
	it('keep one learned for a dateline across a neighbors answer that does not name them', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		src.people = async () => [{ id: 'u-cara', handle: 'cara', hue: 35 }];
		await store.learn(['u-cara']);
		await store.refresh();
		await vi.waitFor(() => expect(src.calls.filter((c) => c === 'neighbors')).toHaveLength(2));
		expect(store.person('u-cara')?.handle).toBe('cara');
		expect(store.person(MIRA)).toEqual(mira);
	});
});

describe('outlinkCount', () => {
	it('counts each linked title once, whatever it reaches', async () => {
		const many = note('many', {
			body: '[[Tidepools]] [[tidepools]] [[Sandbar]]\n- [[Beach walk]]'
		});
		const store = await loaded(source([walk, many]));
		expect(store.outlinkCount(store.byId('many')!)).toBe(3);
		expect(store.outlinkCount(store.byId('walk')!)).toBe(1);
	});
});

describe('the inbox', () => {
	it('only holds the viewer’s own untagged notes once `me` is known', async () => {
		const herons = note('nh', { owner: MIRA, title: 'Night herons' });
		const src = source([walk, herons]);
		const store = new NotesStore(src);
		src.graph = () => {
			throw new Error('offline');
		};
		await store.load();
		expect(store.match('tag:-').map((n) => n.id)).toEqual(['walk', 'nh']);
		src.graph = () => graph();
		await store.refresh();
		await vi.waitFor(() => expect(store.me).toBe(ME));
		expect(store.match('tag:-').map((n) => n.id)).toEqual(['walk']);
		store.all = [walk, { ...herons, tags: ['birds'] }];
		expect(store.match('tag:birds').map((n) => n.id)).toEqual(['nh']);
	});
});

describe('discover', () => {
	it('opens the stub’s page from the linking note and adds it to the corpus', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		const found = await store.discover('tidepools', 'walk');
		expect(found?.id).toBe('tp');
		expect(src.calls).toContain('discover tp walk');
		expect(store.byTitle('Tidepools')?.id).toBe('tp');
		expect(store.linkState('Tidepools').kind).toBe('friend');
	});

	it('refetches the neighbors after a 404 and retries once with the new stub', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		const moved: Stub = { ...tidepools, id: 'tp2' };
		let tries = 0;
		src.discover = async (id, from) => {
			src.calls.push(`discover ${id} ${from}`);
			if (tries++ === 0) throw new ApiError(404, 'not found');
			return note(id, { owner: MIRA, title: 'Tidepools' });
		};
		src.graph = () => graph([moved]);
		expect((await store.discover('Tidepools', 'walk'))?.id).toBe('tp2');
		expect(src.calls.filter((c) => c.startsWith('discover'))).toEqual([
			'discover tp walk',
			'discover tp2 walk'
		]);
	});

	it('does nothing when the second try also 404s, or the new map has no stub', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		src.discover = async (id, from) => {
			src.calls.push(`discover ${id} ${from}`);
			throw new ApiError(404, 'not found');
		};
		expect(await store.discover('Tidepools', 'walk')).toBeNull();
		expect(src.calls.filter((c) => c.startsWith('discover'))).toHaveLength(2);

		src.graph = () => graph([]);
		src.calls.length = 0;
		expect(await store.discover('Tidepools', 'walk')).toBeNull();
		expect(src.calls.filter((c) => c.startsWith('discover'))).toHaveLength(1);
		expect(src.calls).not.toContain('create');
		expect(store.all.map((n) => n.id)).toEqual(['walk']);
	});

	it('is asked once for a press and the click that follows it', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		const press = store.discover('Tidepools', 'walk');
		const click = store.discover('tidepools', 'walk');
		expect(click).toBe(press);
		expect((await click)?.id).toBe('tp');
		expect(src.calls.filter((c) => c.startsWith('discover'))).toEqual(['discover tp walk']);
		expect(store.byTitle('Tidepools')?.id).toBe('tp');
	});

	it('never asks the server about a title no stub holds', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		expect(await store.discover('Sandbar', 'walk')).toBeNull();
		expect(src.calls.some((c) => c.startsWith('discover'))).toBe(false);
	});
});

describe('create', () => {
	it('takes a held title’s note as found and learns its owner', async () => {
		const src = source([walk]);
		src.graph = () => ({ ...graph([]), people: [] });
		const store = await loaded(src);
		src.create = async () => note('nh', { owner: MIRA, title: 'Night herons', body: 'roost' });
		const got = await store.create({ title: 'night herons' });
		expect(got.id).toBe('nh');
		expect(store.byTitle('Night herons')?.id).toBe('nh');
		await vi.waitFor(() => expect(store.person(MIRA)).toEqual(mira));
	});
});

describe('fresh links', () => {
	afterEach(() => vi.useRealTimers());

	const sandbar = (src: Fake) => {
		src.titles = async (ts) => {
			src.calls.push(`titles ${ts.join(',')}`);
			return {
				titles: ts.includes('Sandbar')
					? [{ id: 'sb', title: 'Sandbar', owner: MIRA, visible: false }]
					: [],
				people: [mira]
			};
		};
	};
	const asked = (src: Fake) => src.calls.filter((c) => c.startsWith('titles'));

	it('ask /api/titles the moment a link closes, for added links that reach nothing', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		sandbar(src);
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sand', 'edit');
		await vi.advanceTimersByTimeAsync(0);
		expect(asked(src)).toEqual([]);
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]], [[beach walk]]', 'edit');
		await vi.advanceTimersByTimeAsync(0);
		// Tidepools was already there; Beach walk is a note
		expect(asked(src)).toEqual(['titles Sandbar']);
		expect(store.linkState('Sandbar')).toMatchObject({ kind: 'stub', stub: { id: 'sb' } });
		expect(store.person(MIRA)).toEqual(mira);
		// a match the viewer can't read yet means the edit and its grant haven't reached the server
		await vi.advanceTimersByTimeAsync(1000);
		expect(asked(src)).toEqual(['titles Sandbar', 'titles Sandbar']);
	});

	it('wait for a 300 ms pause after an edit inside a closed link', async () => {
		const src = source([note('walk', { title: 'Beach walk', body: 'to the [[Sand]]' })]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		sandbar(src);
		vi.useFakeTimers();
		store.patchLocal('walk', 'to the [[Sandb]]', 'edit');
		await vi.advanceTimersByTimeAsync(200);
		store.patchLocal('walk', 'to the [[Sandbar]]', 'edit');
		await vi.advanceTimersByTimeAsync(299);
		expect(asked(src)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(asked(src)).toEqual(['titles Sandbar']);
	});

	it('keep the baseline from before the early lookup when typing goes on during it', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		let answer: () => void = () => {};
		src.titles = (ts) => {
			src.calls.push(`titles ${ts.join(',')}`);
			return new Promise((r) => (answer = () => r({ titles: [], people: [] })));
		};
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]]', 'edit');
		await vi.advanceTimersByTimeAsync(0);
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]] at', 'edit');
		answer();
		sandbar(src);
		await vi.advanceTimersByTimeAsync(300);
		expect(asked(src)).toEqual(['titles Sandbar', 'titles Sandbar']);
		expect(store.linkState('Sandbar').kind).toBe('stub');
	});

	it('ask once more after the pause when the edit had not reached the server', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		src.titles = async (ts) => {
			src.calls.push(`titles ${ts.join(',')}`);
			return { titles: [], people: [] };
		};
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]]', 'edit');
		await vi.advanceTimersByTimeAsync(0);
		expect(asked(src)).toEqual(['titles Sandbar']);
		sandbar(src);
		await vi.advanceTimersByTimeAsync(300);
		expect(asked(src)).toEqual(['titles Sandbar', 'titles Sandbar']);
		expect(store.linkState('Sandbar').kind).toBe('stub');
		await vi.advanceTimersByTimeAsync(1000);
		expect(asked(src)).toHaveLength(2);
	});

	it('colour a link from the server’s push, with no timer', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]]', 'edit');
		await vi.advanceTimersByTimeAsync(0);
		// the lookup reached the server before the edit did
		expect(store.linkState('Sandbar').kind).toBe('dangling');
		store.learnTitles({
			titles: [{ id: 'sb', title: 'Sandbar', owner: MIRA, visible: true }],
			people: [mira]
		});
		expect(store.linkState('Sandbar')).toMatchObject({ kind: 'stub', stub: { owner: MIRA } });
		await vi.advanceTimersByTimeAsync(0);
		expect(store.linkState('Sandbar')).toEqual({ kind: 'friend', note: store.byId('sb') });
	});

	it('fetch a visible match into the corpus at once, so search finds it', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		src.titles = async (ts) => {
			src.calls.push(`titles ${ts.join(',')}`);
			return {
				titles: [{ id: 'sb', title: 'Sandbar', owner: MIRA, visible: true }],
				people: [mira]
			};
		};
		src.calls.length = 0;
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]]', 'edit');
		await vi.advanceTimersByTimeAsync(FRESH_MS);
		expect(src.calls).toEqual(['titles Sandbar', 'get sb']);
		expect(store.match('gulls').map((n) => n.id)).toEqual(['sb']);
		expect(store.linkState('Sandbar')).toEqual({ kind: 'friend', note: store.byId('sb') });
	});

	it('look up an added link to a stub, and keep the stub’s `to`', async () => {
		const src = source([note('walk', { title: 'Beach walk', body: 'down' })]);
		const store = await loaded(src);
		src.titles = async (ts) => {
			src.calls.push(`titles ${ts.join(',')}`);
			return {
				titles: [{ id: 'tp', title: 'Tidepools', owner: MIRA, visible: false }],
				people: [mira]
			};
		};
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]]', 'edit');
		await vi.advanceTimersByTimeAsync(0);
		expect(asked(src)).toEqual(['titles Tidepools']);
		expect(store.linkState('Tidepools')).toEqual({ kind: 'stub', stub: tidepools });
	});

	it('keep a found note through a refresh whose listing predates its grant', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		src.titles = async () => ({
			titles: [{ id: 'sb', title: 'Sandbar', owner: MIRA, visible: true }],
			people: []
		});
		let listed!: (l: Listing) => void;
		src.list = () => new Promise((resolve) => (listed = resolve));
		const refreshed = store.refresh();
		vi.useFakeTimers();
		store.patchLocal('walk', 'down to the [[Tidepools]] and [[Sandbar]]', 'edit');
		await vi.advanceTimersByTimeAsync(FRESH_MS);
		expect(store.byId('sb')).toBeDefined();
		listed({ notes: [{ ...walk }], cached: false, cursor: 0 });
		await refreshed;
		expect(store.byId('sb')).toBeDefined();
	});

	it('skip replication: only an edit made on this device looks anything up', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		vi.useFakeTimers();
		store.patchLocal('walk', 'see [[Sandbar]]', 'copy');
		await vi.advanceTimersByTimeAsync(400);
		expect(src.calls.some((c) => c.startsWith('titles'))).toBe(false);
	});
});

describe('a title lookup', () => {
	const answering = (src: Fake, match: TitleMatch) => {
		src.titles = async (ts) => {
			src.calls.push(`titles ${ts.join(',')}`);
			return { titles: [match], people: [mira] };
		};
	};
	const sandbar: TitleMatch = { id: 'sb', title: 'Sandbar', owner: MIRA, visible: true };

	it('asks once for each link that reaches no note, and a visible match joins the corpus', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		answering(src, sandbar);
		src.calls.length = 0;
		await store.lookUpLinks('to the [[Sandbar]], the [[sandbar]] and the [[Beach walk]]');
		await vi.waitFor(() => expect(src.calls).toEqual(['titles sandbar', 'get sb']));
		await vi.waitFor(() =>
			expect(store.linkState('Sandbar')).toEqual({ kind: 'friend', note: store.byId('sb') })
		);
	});

	it('asks nothing when every title reaches a note', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		src.calls.length = 0;
		expect(await store.lookUp(['beach walk', 'Beach Walk'])).toBeNull();
		expect(await store.lookUpLinks('back to [[beach walk]]')).toBeNull();
		expect(src.calls).toEqual([]);
	});

	it('retitles a row it holds under another title or as a draft', async () => {
		for (const held of [
			note('sb', { owner: MIRA, title: 'Sand spit' }),
			note('sb', { title: 'Sandbar: notes', titled: false })
		]) {
			const src = source([walk, held]);
			src.graph = () => graph([]);
			const store = await loaded(src);
			answering(src, sandbar);
			src.calls.length = 0;
			await store.lookUp(['Sandbar']);
			expect(src.calls).toEqual(['titles Sandbar']);
			expect(store.byId('sb')).toMatchObject({ title: 'Sandbar', titled: true });
			expect(store.linkState('Sandbar').kind).toBe(held.owner === MIRA ? 'friend' : 'own');
		}
	});

	it('asks again while an ask for the same title is in flight', async () => {
		const src = source([walk]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		answering(src, sandbar);
		src.calls.length = 0;
		await Promise.all([store.lookUp(['Sandbar']), store.lookUp(['sandbar'])]);
		expect(src.calls.filter((c) => c.startsWith('titles'))).toEqual([
			'titles Sandbar',
			'titles sandbar'
		]);
	});

	it('skips a doc’s links before the corpus loads, and a title a stub answers', async () => {
		const src = source([walk]);
		expect(await new NotesStore(src).lookUpLinks('to the [[Sandbar]]')).toBeNull();
		expect(src.calls).toEqual([]);
		const store = await loaded(src);
		answering(src, sandbar);
		src.calls.length = 0;
		await store.lookUpLinks('to the [[Tidepools]] and the [[Sandbar]]');
		expect(src.calls.filter((c) => c.startsWith('titles'))).toEqual(['titles Sandbar']);
	});

	it('asks again after a refresh whose listing predates its retitle', async () => {
		const src = source([walk, note('sb', { owner: MIRA, title: 'Sand spit' })]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		answering(src, sandbar);
		const stale = {
			notes: [walk, note('sb', { owner: MIRA, title: 'Sand spit', body: 'newer' })],
			cached: false,
			cursor: 0
		};
		let listed!: (l: Listing) => void;
		src.list = () => new Promise((resolve) => (listed = resolve));
		const refreshed = store.refresh();
		await store.lookUp(['Sandbar']);
		listed(stale);
		await refreshed;
		expect(store.byId('sb')!.body).toBe('newer');
		await vi.waitFor(() => expect(store.byId('sb')!.title).toBe('Sandbar'));
		expect(src.calls.filter((c) => c.startsWith('titles'))).toHaveLength(2);
	});

	it('leaves a row whose title this device has a write for', async () => {
		const src = source([walk, note('sb', { title: 'Sand spit' })]);
		src.graph = () => graph([]);
		const store = await loaded(src);
		store.owedBy((id) => id === 'sb');
		answering(src, sandbar);
		await store.lookUp(['Sandbar']);
		expect(store.byId('sb')!.title).toBe('Sand spit');
	});
});

describe('refresh', () => {
	it('fetches the neighbors beside the whole corpus', async () => {
		const src = source([walk]);
		const store = await loaded(src);
		src.calls.length = 0;
		await store.refresh();
		expect(src.calls).toEqual(['neighbors', 'list']);
	});
});
