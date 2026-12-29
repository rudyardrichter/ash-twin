import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '$lib/api/client';
import { setBodyApplier } from './docs-shared.svelte';
import { buildIndex } from './links';
import { isMinted, markMinted } from './minted';
import { NotesStore } from './store.svelte';
import type { Delta, NewNote, Note, NotesSource } from './types';
import { swapped } from './word-index-testing';

vi.mock('./links', async (importOriginal) => {
	const links = await importOriginal<typeof import('./links')>();
	return { ...links, buildIndex: vi.fn(links.buildIndex) };
});
const builds = vi.mocked(buildIndex);

function note(id: string, over: Partial<Note> = {}): Note {
	return {
		id,
		title: id,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		...over
	};
}

function stubSource(notes: Note[]): NotesSource & { deleted: string[] } {
	return {
		deleted: [],
		async list() {
			return { notes: notes.map((n) => ({ ...n })), cached: false, cursor: 0 };
		},
		async get(): Promise<Note> {
			throw new Error('unused');
		},
		async create(input: NewNote) {
			return note(input.title);
		},
		async update(id, patch) {
			const n = notes.find((n) => n.id === id);
			if (!n) throw new Error(`no note ${id}`);
			Object.assign(n, patch);
			return { ...n };
		},
		async delete(id) {
			this.deleted.push(id);
		},
		neighbors: () => Promise.reject(new Error('no graph')),
		discover: () => Promise.reject(new Error('no graph')),
		discoverTitle: () => Promise.reject(new Error('no graph')),
		titles: async () => ({ titles: [], people: [] }),
		people: async () => [],
		delta: async () => ({ notes: [], tombstones: [], cursor: 0 }),
		follow: () => () => {}
	};
}

describe('create', () => {
	it('adds the note once, even when a refresh landed its row first', async () => {
		const source = stubSource([]);
		const store = new NotesStore(source);
		source.create = async (input: NewNote) => {
			store.insertLocal(note(input.title));
			return note(input.title);
		};

		await store.create({ title: 'atomic notes' });
		expect(store.all.map((n) => n.id)).toEqual(['atomic notes']);
	});
});

describe('byId', () => {
	it('answers no note, and never another one, from an index that a throw left behind', () => {
		const store = new NotesStore(stubSource([]));
		store.all = [note('a'), note('b')];
		expect(store.byId('a')?.id).toBe('a');
		builds.mockImplementationOnce(() => {
			throw new Error('boom');
		});
		store.all = [note('b'), note('a')];
		expect(() => store.byId('a')).toThrow('boom');
		expect(store.byId('a')).toBeUndefined();
		store.all = [note('b'), note('a')];
		expect(store.byId('a')?.id).toBe('a');
	});
});

describe('count', () => {
	it('is the length of the match, for every class of query', async () => {
		const store = new NotesStore(stubSource([]));
		store.me = 'u1';
		store.all = [
			note('a', { tags: ['inbox'], body: 'kelp' }),
			note('b', { tags: ['inbox', 'ref'], body: 'moss' }),
			note('c', { body: 'kelp' }),
			note('d', { owner: 'u2' })
		];
		await swapped(store);
		const qs = ['', 'kelp', 'tag:inbox', 'tag:-', 'tag:inbox kelp', 'tag:inbox tag:ref', '-tag:x'];
		const lengths = qs.map((q) => store.match(q).length);
		expect(lengths).toEqual([4, 2, 2, 1, 1, 1, 0]);
		expect(qs.map((q) => store.count(q))).toEqual(lengths);
	});
});

describe('delete', () => {
	it('removes the note from the corpus via the source', async () => {
		const source = stubSource([note('doomed'), note('keeper')]);
		const store = new NotesStore(source);
		await store.load();

		await store.delete('doomed');
		expect(source.deleted).toEqual(['doomed']);
		expect(store.byId('doomed')).toBeUndefined();
		expect(store.match('').map((n) => n.id)).toEqual(['keeper']);
	});

	it('forgets a note minted here, or a reload adopts its local doc again', async () => {
		const source = stubSource([note('fresh'), note('keeper')]);
		const store = new NotesStore(source);
		await store.load();
		markMinted('fresh');

		await store.delete('fresh');
		expect(isMinted('fresh')).toBe(false);
	});

	it('treats a 404 as already-deleted: local cleanup still happens', async () => {
		const source = stubSource([note('ghost'), note('keeper')]);
		source.delete = async () => {
			throw new ApiError(404, 'not found');
		};
		const store = new NotesStore(source);
		await store.load();

		await store.delete('ghost');
		expect(store.byId('ghost')).toBeUndefined();
		expect(store.match('').map((n) => n.id)).toEqual(['keeper']);
	});

	it('keeps the note when the server errors (non-404)', async () => {
		const source = stubSource([note('sticky')]);
		source.delete = async () => {
			throw new ApiError(500, 'boom');
		};
		const store = new NotesStore(source);
		await store.load();

		await expect(store.delete('sticky')).rejects.toThrow('boom');
		expect(store.byId('sticky')).toBeDefined();
	});
});

describe('a failed load', () => {
	async function failWith(err: Error): Promise<string | null> {
		const source = stubSource([]);
		source.list = () => Promise.reject(err);
		const store = new NotesStore(source);
		await store.load();
		return store.error;
	}

	it('names the status a server answered with', async () => {
		expect(await failWith(new ApiError(502, 'Bad Gateway'))).toBe('502 Bad Gateway');
	});

	it('names a fetch that never reached a server as the browser put it', async () => {
		expect(await failWith(new TypeError('Failed to fetch'))).toBe('Failed to fetch');
	});
});

describe('the offline copy', () => {
	it('is named until a fetched corpus replaces it', async () => {
		const source = stubSource([note('a')]);
		const fetched = source.list.bind(source);
		source.list = async () => ({ ...(await fetched()), cached: true });
		const store = new NotesStore(source);
		await store.load();
		expect(store.cached).toBe(true);
		source.list = fetched;
		await store.refresh();
		expect(store.cached).toBe(false);
	});

	it('is never taken by a refresh, which it could only set back', async () => {
		const source = stubSource([note('a', { body: 'new' })]);
		const store = new NotesStore(source);
		await store.load();
		source.list = async () => ({
			notes: [note('a', { body: 'old' }), note('b')],
			cached: true,
			cursor: 0
		});
		await store.refresh();
		expect(store.all.map((n) => [n.id, n.body])).toEqual([['a', 'new']]);
		expect(store.cached).toBe(false);
	});
});

describe('a refresh', () => {
	async function pending(row: Partial<Note> = {}) {
		const source = stubSource([note('a', { body: 'old', ...row })]);
		const store = new NotesStore(source);
		await store.load();
		const listing = await source.list();
		let answer = () => {};
		source.list = () => new Promise((done) => (answer = () => done(listing)));
		return { source, store, answer: () => answer() };
	}

	it('keeps tags whose PUT was in flight when it asked', async () => {
		const { source, store, answer } = await pending();
		const put = source.update.bind(source);
		let land = () => {};
		source.update = (id, patch) => new Promise((done) => (land = () => done(put(id, patch))));
		store.patchMeta('a', { tags: ['kelp'] }, 'edit');
		const saved = store.update('a', { tags: ['kelp'] });
		const refreshed = store.refresh();
		answer();
		await refreshed;
		land();
		await saved;
		expect(store.byId('a')!.tags).toEqual(['kelp']);
	});

	it('takes the server row once a write has landed', async () => {
		const { store, answer } = await pending();
		store.patchLocal('a', 'new', 'edit');
		await store.update('a', { body: 'new' });
		const refreshed = store.refresh();
		answer();
		await refreshed;
		expect(store.byId('a')!.body).toBe('old');
	});

	it('keeps a kept title and its titled flag together', async () => {
		const { store, answer } = await pending({ titled: false });
		store.all = store.all.map((n) => ({ ...n, title: 'Groceries', titled: true }));
		store.owedBy((id) => id === 'a');
		const refreshed = store.refresh();
		answer();
		await refreshed;
		expect(store.byId('a')).toMatchObject({ title: 'Groceries', titled: true });
	});

	it('keeps a body a queue owed when it asked, though the save lands first', async () => {
		const { store, answer } = await pending();
		store.patchLocal('a', 'new', 'edit');
		let owed = true;
		store.owedBy((id) => owed && id === 'a');
		const refreshed = store.refresh();
		owed = false;
		answer();
		await refreshed;
		expect(store.byId('a')!.body).toBe('new');
	});

	it('keeps a body a queue took on while the listing was in flight', async () => {
		const { store, answer } = await pending();
		let owed = false;
		store.owedBy((id) => owed && id === 'a');
		const refreshed = store.refresh();
		store.patchLocal('a', 'new', 'edit');
		owed = true;
		answer();
		await refreshed;
		expect(store.byId('a')!.body).toBe('new');
	});

	it('keeps a body written while the listing is in flight', async () => {
		const { store, answer } = await pending();
		const refreshed = store.refresh();
		store.patchLocal('a', 'new', 'edit');
		await store.update('a', { body: 'new' });
		answer();
		await refreshed;
		expect(store.byId('a')!.body).toBe('new');
	});

	it('takes the server body once nothing is owed', async () => {
		const { store, answer } = await pending();
		store.patchLocal('a', 'new', 'edit');
		const refreshed = store.refresh();
		answer();
		await refreshed;
		expect(store.byId('a')!.body).toBe('old');
	});
});

describe('update', () => {
	it('keeps the store body and tags and takes the rest of the echo', async () => {
		const source = stubSource([note('a', { body: 'old', title: 'Kelp', titled: true })]);
		const echo = note('a', {
			body: 'echoed',
			title: 'Echo',
			titled: false,
			tags: ['echo'],
			updated_at: '2026-02-01T00:00:00.000Z'
		});
		source.update = async () => ({ ...echo });
		const store = new NotesStore(source);
		await store.load();
		store.patchLocal('a', 'mine', 'edit');
		store.patchMeta('a', { tags: ['kelp'] }, 'edit');

		await store.update('a', { body: 'mine', tags: ['kelp'] });

		expect(store.byId('a')).toMatchObject({
			body: 'mine',
			tags: ['kelp'],
			title: 'Echo',
			titled: false,
			updated_at: echo.updated_at
		});
	});
});

describe('the corpus feed', () => {
	const tick = () => new Promise((r) => setTimeout(r));

	async function following(notes: Note[], answers: Delta[]) {
		const source = stubSource(notes);
		const listed = source.list.bind(source);
		let lists = 0;
		source.list = async () => {
			lists++;
			return { ...(await listed()), cursor: 4 };
		};
		const asked: number[] = [];
		source.delta = async (since) => {
			asked.push(since);
			return answers.shift() ?? { notes: [], tombstones: [], cursor: since };
		};
		let ring: (cursor: number) => void = () => {};
		source.follow = (moved) => {
			ring = moved;
			return () => {};
		};
		const store = new NotesStore(source);
		await store.load();
		store.follow();
		// settles the index the load built
		store.byTitle('a');
		builds.mockClear();
		return {
			source,
			store,
			asked,
			lists: () => lists,
			ring: async (cursor: number) => {
				ring(cursor);
				await tick();
			}
		};
	}

	it('brings in a note made elsewhere, with no listing and no index rebuild', async () => {
		const made = note('b', { title: 'From curl', updated_at: '2026-02-01T00:00:00.000Z' });
		const { store, asked, lists, ring } = await following(
			[note('a')],
			[{ notes: [made], tombstones: [], cursor: 5 }]
		);

		await ring(5);

		expect(asked).toEqual([4]);
		expect(lists()).toBe(1);
		expect(store.byTitle('from curl')?.id).toBe('b');
		expect(store.byTitle('a')?.id).toBe('a');
		expect(store.match('curl').map((n) => n.id)).toEqual(['b']);
		expect(store.all.map((n) => n.id)).toEqual(['b', 'a']);
		expect(builds).not.toHaveBeenCalled();
	});

	it('takes an edit made elsewhere in place', async () => {
		const { store, ring } = await following(
			[note('a'), note('b')],
			[{ notes: [note('b', { title: 'Renamed', tags: ['kelp'] })], tombstones: [], cursor: 5 }]
		);

		await ring(5);

		expect(store.byTitle('renamed')?.id).toBe('b');
		expect(store.byTitle('b')).toBeUndefined();
		expect(store.match('tag:kelp').map((n) => n.id)).toEqual(['b']);
		expect(store.all.map((n) => n.id)).toEqual(['a', 'b']);
		expect(builds).not.toHaveBeenCalled();
	});

	it('drops a note deleted elsewhere', async () => {
		const { store, ring } = await following(
			[note('a'), note('b')],
			[{ notes: [], tombstones: ['a', 'never-held'], cursor: 5 }]
		);

		await ring(5);

		expect(store.byId('a')).toBeUndefined();
		expect(store.byTitle('a')).toBeUndefined();
		expect(store.all.map((n) => n.id)).toEqual(['b']);
	});

	it('keeps a body this device still owes', async () => {
		const { store, ring } = await following(
			[note('a', { body: 'old' })],
			[{ notes: [note('a', { body: 'theirs' })], tombstones: [], cursor: 5 }]
		);
		store.patchLocal('a', 'mine', 'edit');
		store.owedBy((id) => id === 'a');

		await ring(5);

		expect(store.byId('a')!.body).toBe('mine');
	});

	it('asks nothing for a cursor it already has', async () => {
		const { asked, ring } = await following([note('a')], []);

		await ring(4);

		expect(asked).toEqual([]);
	});

	it('asks again for a move it heard while asking', async () => {
		const { store, asked, ring } = await following(
			[note('a')],
			[
				{ notes: [note('b')], tombstones: [], cursor: 5 },
				{ notes: [note('c')], tombstones: [], cursor: 6 }
			]
		);

		void ring(5);
		await ring(6);
		await tick();

		expect(asked).toEqual([4, 5]);
		expect(store.all.map((n) => n.id).sort()).toEqual(['a', 'b', 'c']);
	});

	it('takes a whole listing from a server restored behind its cursor', async () => {
		const { asked, lists, ring } = await following(
			[note('a')],
			[{ notes: [], tombstones: [], cursor: 2 }]
		);

		await ring(2);
		await tick();

		expect(asked).toEqual([4]);
		expect(lists()).toBe(2);
	});

	it('runs a refresh asked for during a pull once the pull ends', async () => {
		const { source, store, lists, ring } = await following([note('a')], []);
		let answer = () => {};
		source.delta = () =>
			new Promise((done) => (answer = () => done({ notes: [], tombstones: [], cursor: 5 })));
		await ring(5);

		const refreshed = store.refresh();
		await tick();
		expect(lists()).toBe(1);

		answer();
		await refreshed;
		expect(lists()).toBe(2);
	});

	describe('a pulled row for a note the store has', () => {
		const mine = { body: 'old', title: 'Kelp', titled: true, tags: ['moss'] };
		const row = note('a', {
			body: 'theirs',
			title: 'Theirs',
			titled: false,
			tags: ['reef'],
			updated_at: '2026-02-01T00:00:00.000Z',
			updated_by: 'mira'
		});
		const pulled = (r: Note = row) => [{ notes: [r], tombstones: [], cursor: 5 }];

		afterEach(() => setBodyApplier(() => {}));

		it('keeps the doc fields of an owed body and takes the stamps', async () => {
			const { store, ring } = await following([note('a', mine)], pulled());
			store.owedBy((id) => id === 'a');
			store.me = 'dev';
			store.patchLocal('a', 'mine', 'edit');

			await ring(5);

			expect(store.byId('a')).toMatchObject({
				body: 'mine',
				title: 'Kelp',
				titled: true,
				tags: ['moss'],
				updated_at: row.updated_at,
				updated_by: 'mira'
			});
		});

		it('only keeps the tags of an owed tag list', async () => {
			const { store, ring } = await following([note('a', mine)], pulled());
			store.owedBy(
				() => false,
				(id) => id === 'a'
			);
			store.patchMeta('a', { tags: ['kelp'] }, 'edit');

			await ring(5);

			expect(store.byId('a')).toMatchObject({
				body: 'theirs',
				title: 'Theirs',
				titled: false,
				tags: ['kelp']
			});
		});

		it('takes the whole row when nothing is owed', async () => {
			const { store, ring } = await following([note('a', mine)], pulled());

			await ring(5);

			expect(store.byId('a')).toEqual(row);
		});

		it('looks up a link the row adds, and keeps the row stamps', async () => {
			const linked = { ...row, body: 'see [[Unknown]]' };
			const { source, store, ring } = await following([note('a', mine)], pulled(linked));
			setBodyApplier((id, body, kind) => store.patchLocal(id, body, kind));
			const titles = vi.spyOn(source, 'titles');
			store.me = 'dev';

			await ring(5);

			expect(titles.mock.calls[0]).toEqual([['Unknown']]);
			expect(store.byId('a')).toMatchObject({ updated_at: row.updated_at, updated_by: 'mira' });
		});
	});

	it('forgets a minted id the server created and then deleted', async () => {
		const { store, ring } = await following(
			[note('a')],
			[{ notes: [], tombstones: ['m'], cursor: 5 }]
		);
		markMinted('m');
		store.insertLocal(note('m'));

		await ring(5);

		expect(isMinted('m')).toBe(false);
		expect(store.byId('m')).toBeUndefined();
	});
});
