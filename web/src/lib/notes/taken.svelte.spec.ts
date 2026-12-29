import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';

import type { NoteDocHandle } from './docs-chunk';
import { notes } from './store.svelte';
import { emptyDraft, givesWay, openHolder, TakenTitle } from './taken.svelte';
import type { Note } from './types';

/** The title this device typed into 'mine' in an earlier view and never committed. */
const left = vi.hoisted(() => ({ typing: null as string | null }));

vi.mock('./docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('./docs-chunk')>()),
	typingHere: () => left.typing
}));

const STAMP = '2026-01-01T00:00:00.000Z';
const MIRA = { title: 'Tidepools', id: 'n-mira', owner: 'u-mira' };
const DIARY = { title: 'Diary', id: 'diary', owner: 'u-dev' };

const note = (id: string, over: Partial<Note> = {}): Note => ({
	id,
	title: id,
	body: '',
	tags: [],
	created_at: STAMP,
	updated_at: STAMP,
	...over
});

let synced: () => void = () => {};
let held: TakenTitle | null = null;

async function capture() {
	const ydoc = new Y.Doc();
	const meta = ydoc.getMap<unknown>('meta');
	if (left.typing !== null) meta.set('typing', left.typing);
	const whenSynced = new Promise<void>((resolve) => (synced = resolve));
	const handle = {
		live: null,
		whenReady: Promise.resolve({ meta, whenSynced }),
		release() {}
	} as unknown as NoteDocHandle;
	const t = (held = new TakenTitle('mine', handle));
	await Promise.resolve();
	const type = (title: string) => meta.set('typing', title);
	const commit = () =>
		ydoc.transact(() => {
			meta.set('title', meta.get('typing'));
			meta.delete('typing');
		});
	const sync = async () => {
		synced();
		await new Promise((r) => setTimeout(r, 0));
	};
	return { t, meta, type, commit, sync };
}

afterEach(() => {
	held?.destroy();
	held = null;
	left.typing = null;
	notes.all = [];
	notes.me = null;
	vi.restoreAllMocks();
});

describe('the taken line', () => {
	it('appears when the title commits, not while it is typed', async () => {
		notes.all = [note('n-mira', { owner: 'u-mira', title: 'Tidepools' })];
		const { t, type, commit } = await capture();
		type('Tidepools');
		expect(t.holder).toBeNull();
		commit();
		expect(t.holder).toEqual(MIRA);
		type('Tide');
		expect(t.holder).toBeNull();
	});

	it('asks the corpus until the socket syncs, then the marker alone', async () => {
		notes.all = [
			note('n-mira', { owner: 'u-mira', title: 'Tidepools' }),
			// what the store shows before the server responds
			note('mine', { title: 'Tidepools' })
		];
		const { t, meta, type, commit, sync } = await capture();
		type('Tidepools');
		commit();
		expect(t.holder).toEqual(MIRA);
		await sync();
		expect(t.holder).toBeNull();
		meta.set('taken', MIRA);
		expect(t.holder).toEqual(MIRA);
		type('Rockpools');
		commit();
		expect(t.holder).toBeNull();
	});

	it('names no holder for a title only this note has', async () => {
		notes.all = [note('mine', { title: 'Tidepools' })];
		const { t, type, commit } = await capture();
		type('Tidepools');
		commit();
		expect(t.holder).toBeNull();
	});
});

describe('the taken line of a shared note', () => {
	function share(over: Partial<Note> = {}) {
		notes.me = 'u-dev';
		notes.all = [
			note('mine', { owner: 'u-dev', title: 'Journal', private: true, shared: true, ...over }),
			note('diary', { owner: 'u-dev', title: 'Diary', private: true })
		];
	}

	// The server doesn't write a marker there for a title the owner's other private note has.
	it('asks the corpus after the socket syncs too', async () => {
		share();
		const { t, type, commit, sync } = await capture();
		type('Diary');
		commit();
		await sync();
		expect(t.holder).toEqual(DIARY);
	});

	it('waits for the marker in a private note that is not shared', async () => {
		share({ shared: false });
		const { t, type, commit, sync } = await capture();
		type('Diary');
		commit();
		expect(t.holder).toEqual(DIARY);
		await sync();
		expect(t.holder).toBeNull();
	});

	it('names no holder in a note someone shared with the viewer', async () => {
		share({ owner: 'u-mira' });
		const { t, type, commit, sync } = await capture();
		type('Diary');
		commit();
		expect(t.holder).toBeNull();
		await sync();
		expect(t.holder).toBeNull();
	});

	it('names the holder of a title its field kept, until typing goes on', async () => {
		share();
		const { t, type } = await capture();
		type('diary');
		expect(t.holder).toBeNull();
		expect(t.bars('diary ')).toBe(true);
		expect(t.holder).toEqual(DIARY);
		t.typed();
		expect(t.holder).toBeNull();
		expect(t.bars('Diaries')).toBe(false);
		expect(t.holder).toBeNull();
	});

	it('bars no title in a note that is not shared', async () => {
		share({ shared: false });
		const { t } = await capture();
		expect(t.bars('Diary')).toBe(false);
	});

	it('names the holder of a barred title that an earlier view left typed', async () => {
		share();
		left.typing = 'diary';
		const { t } = await capture();
		expect(t.holder).toEqual(DIARY);
		t.typed();
		expect(t.holder).toBeNull();
	});

	it('names none for a half-typed title that an earlier view left in another note', async () => {
		share({ shared: false });
		left.typing = 'diary';
		const { t } = await capture();
		expect(t.holder).toBeNull();
	});
});

describe('openHolder', () => {
	const mine = (over: Partial<Note> = {}) =>
		note('mine', { owner: 'u-dev', titled: false, ...over });
	const diary = (title = 'Diary') => note('diary', { owner: 'u-dev', title, private: true });

	function created() {
		notes.me = 'u-dev';
		return vi.spyOn(notes, 'create').mockResolvedValue(note('made'));
	}

	it('opens a holder the viewer owns by its id, with no create', async () => {
		const create = created();
		notes.all = [mine({ private: true }), diary('diary')];
		await expect(openHolder(DIARY, 'mine')).resolves.toMatchObject({ id: 'diary' });
		expect(create).not.toHaveBeenCalled();
	});

	it('asks for the title in the note’s own namespace when the marker is stale', async () => {
		const create = created();
		notes.all = [mine({ private: true }), diary('Daybook')];
		vi.spyOn(notes, 'refetch').mockResolvedValue(diary('Daybook'));
		await expect(openHolder(DIARY, 'mine')).resolves.toMatchObject({ id: 'made' });
		expect(create).toHaveBeenLastCalledWith({ title: 'Diary', private: true });

		notes.all = [mine()];
		await openHolder({ ...DIARY, id: 'gone' }, 'mine');
		expect(create).toHaveBeenLastCalledWith({ title: 'Diary' });
	});

	it('opens the holder that the server still has under the title, from a private note, with no create', async () => {
		const create = created();
		notes.all = [mine({ private: true }), diary('Daybook')];
		const refetch = vi.spyOn(notes, 'refetch').mockResolvedValue(diary('Diary'));
		await expect(openHolder(DIARY, 'mine')).resolves.toMatchObject({ id: 'diary' });
		expect(refetch).toHaveBeenCalledWith('diary');
		expect(create).not.toHaveBeenCalled();
	});

	it('creates the note from a private note when the server no longer has the holder', async () => {
		const create = created();
		notes.all = [mine({ private: true })];
		vi.spyOn(notes, 'refetch').mockRejectedValue(new ApiError(404, 'not found'));
		await expect(openHolder(DIARY, 'mine')).resolves.toMatchObject({ id: 'made' });
		expect(create).toHaveBeenCalledWith({ title: 'Diary', private: true });
	});

	it('creates nothing from a private note when the holder cannot be read', async () => {
		const create = created();
		notes.all = [mine({ private: true })];
		vi.spyOn(notes, 'refetch').mockRejectedValue(new TypeError('Failed to fetch'));
		await expect(openHolder(DIARY, 'mine')).rejects.toThrow('Failed to fetch');
		expect(create).not.toHaveBeenCalled();
	});

	it('opens a holder someone else owns through the title-only create', async () => {
		const create = created();
		notes.all = [mine(), note('n-mira', { owner: 'u-mira', title: 'Tidepools' })];
		await expect(openHolder(MIRA, 'mine')).resolves.toMatchObject({ id: 'made' });
		expect(create).toHaveBeenCalledWith({ title: 'Tidepools' });
	});

	it('opens an encrypted note that has the title by its id, with no request', async () => {
		const create = created();
		const discover = vi.spyOn(notes, 'discoverTitle');
		const sealed = note('diary', {
			owner: 'u-dev',
			title: 'Diary',
			private: true,
			encrypted: true
		});
		notes.all = [mine({ private: true }), sealed];
		await expect(openHolder(DIARY, 'mine')).resolves.toMatchObject({ id: 'diary' });
		expect(create).not.toHaveBeenCalled();
		expect(discover).not.toHaveBeenCalled();
	});

	it('opens any holder that the corpus has from an encrypted note, with no request', async () => {
		const create = created();
		const discover = vi.spyOn(notes, 'discoverTitle');
		notes.all = [
			mine({ private: true, encrypted: true }),
			note('n-mira', { owner: 'u-mira', title: 'Tidepools' })
		];
		await expect(openHolder(MIRA, 'mine')).resolves.toMatchObject({ id: 'n-mira' });
		expect(create).not.toHaveBeenCalled();
		expect(discover).not.toHaveBeenCalled();
	});

	it('asks the discover route from an encrypted note, and never the create route', async () => {
		const create = created();
		const discover = vi.spyOn(notes, 'discoverTitle').mockResolvedValue(note('found'));
		notes.all = [mine({ private: true, encrypted: true })];
		await expect(openHolder(MIRA, 'mine')).resolves.toMatchObject({ id: 'found' });
		expect(discover).toHaveBeenCalledWith('Tidepools');
		discover.mockResolvedValue(null);
		await expect(openHolder(MIRA, 'mine')).rejects.toThrow();
		expect(create).not.toHaveBeenCalled();
	});
});

describe('the taken line of an encrypted note', () => {
	it('goes by the corpus after the doc has synced: no server writes a marker', async () => {
		notes.me = 'u-dev';
		notes.all = [
			note('mine', { owner: 'u-dev', private: true, encrypted: true, titled: false }),
			note('diary', { owner: 'u-dev', title: 'Diary', private: true })
		];
		const { t, type, commit, sync } = await capture();
		type('Diary');
		commit();
		await sync();
		expect(t.holder).toMatchObject({ id: 'diary', title: 'Diary' });
		// A note that isn't encrypted waits for the server's marker.
		notes.all = notes.all.map((n) => (n.id === 'mine' ? { ...n, encrypted: undefined } : n));
		expect(t.holder).toBeNull();
	});
});

describe('givesWay', () => {
	it('only to the holder the marker named, once the server holds the note', () => {
		expect(givesWay('mine', MIRA, { id: 'n-mira' }, true)).toBe(true);
		expect(givesWay('mine', MIRA, { id: 'n-mira' }, false)).toBe(false);
		expect(givesWay('mine', MIRA, { id: 'made' }, true)).toBe(false);
		expect(givesWay('n-mira', MIRA, { id: 'n-mira' }, true)).toBe(false);
	});
});

describe('emptyDraft', () => {
	it('is a draft with no writing and no tags', () => {
		expect(emptyDraft(note('a', { titled: false }))).toBe(true);
		expect(emptyDraft(note('a', { titled: false, body: 'x' }))).toBe(false);
		expect(emptyDraft(note('a', { titled: false, tags: ['t'] }))).toBe(false);
		expect(emptyDraft(note('a', { titled: true }))).toBe(false);
	});
});
