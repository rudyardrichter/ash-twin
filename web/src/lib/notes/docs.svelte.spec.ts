// The websocket provider never connects here (there is no /sync endpoint),
// so a doc is ready once its IndexedDB copy has loaded.

import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as syncProtocol from 'y-protocols/sync';
import { messageSync, type WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';
import { color, hueHex } from '$lib/app/color.svelte';

import {
	acquireDoc,
	applyUpdates,
	CONTENT,
	commitTitle,
	docEmpty,
	handOf,
	linkInstead,
	MESSAGE_HANDS,
	META,
	asOneUpdate,
	noteHistory,
	offlineEdit,
	spliceBody,
	typingHere,
	writeTyping,
	type NoteDoc
} from './docs.svelte';
import * as chunk from './docs-chunk';
import { setEarlyEdits } from './docs-shared.svelte';
import { type HandRow, HandMap } from './hands';
import { notes, NotesStore } from './store.svelte';
import type { Note, NotesSource } from './types';
import { BrokenUpdate, storedSaves, storeSave, storeTags } from './unsynced';

const made = vi.hoisted(() => ({ providers: [] as WebsocketProvider[] }));

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	class Kept extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			super(...args);
			made.providers.push(this);
		}
	}
	return { ...m, WebsocketProvider: Kept };
});

// The presence effect reads the user once, on its first run, which comes
// before this file's body, so store the user (USER_KEY in
// $lib/auth/remembered) before any import.
vi.hoisted(() => localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u1', handle: 'ada' })));

const OLD_STAMP = '2026-01-01T00:00:00.000Z';

const note = (id: string, body: string): Note => ({
	id,
	title: id,
	body,
	tags: [],
	created_at: OLD_STAMP,
	updated_at: OLD_STAMP
});

async function seedIdb(id: string, body: string) {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	// after whenSynced, so it's stored
	ydoc.getText(CONTENT).insert(0, body);
	await idb.destroy();
	ydoc.destroy();
}

async function whenReady(doc: NoteDoc) {
	await vi.waitFor(() => expect(doc.ready).toBe(true));
	// the ready flush is synchronous, but a coalesced one may still trail it
	await new Promise((r) => setTimeout(r, 120));
}

let held: NoteDoc[] = [];

afterEach(() => {
	for (const d of held) d.release();
	held = [];
	notes.all = [];
});

const NOT_OWN = { own: false, names: [] };

describe('doc replay vs live edits', () => {
	it('opening a note replays a diverged IndexedDB copy without bumping updated_at', async () => {
		const id = 'replay-no-bump';
		await seedIdb(id, 'stale local copy');
		notes.all = [note(id, 'server body')];

		const doc = acquireDoc(id);
		held.push(doc);
		await whenReady(doc);

		const n = notes.byId(id)!;
		expect(n.body).toBe('stale local copy');
		expect(n.updated_at).toBe(OLD_STAMP);
	});

	it('a live edit on the open doc still bumps updated_at', async () => {
		const id = 'live-edit-bumps';
		await seedIdb(id, 'server body');
		notes.all = [note(id, 'server body')];

		const doc = acquireDoc(id);
		held.push(doc);
		await whenReady(doc);
		expect(notes.byId(id)!.updated_at).toBe(OLD_STAMP);

		doc.content.insert(doc.content.length, ' plus typing');
		await vi.waitFor(() => expect(notes.byId(id)!.body).toBe('server body plus typing'));
		expect(notes.byId(id)!.updated_at).not.toBe(OLD_STAMP);
	});

	it('a replay leaves the body of a note owed a stored save', async () => {
		const id = 'replay-owed';
		await seedIdb(id, 'server body');
		storeSave('owed', {
			note: id,
			seq: 0,
			base: 'server body',
			updates: [],
			sent: null,
			body: 'server body, edited offline'
		});
		notes.all = [note(id, 'server body, edited offline')];
		try {
			const doc = acquireDoc(id);
			held.push(doc);
			await whenReady(doc);
			expect(notes.byId(id)!.body).toBe('server body, edited offline');
		} finally {
			storeSave('owed', null);
		}
	});
});

describe('the edit of a stored save', () => {
	const edit = (encrypted: boolean) => {
		const base = new Y.Doc();
		base.getText(CONTENT).insert(0, 'one two');
		const update = offlineEdit(Y.encodeStateAsUpdate(base), [], 'one two', 'one TWO', encrypted);
		const doc = new Y.Doc();
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
		Y.applyUpdate(doc, update!);
		expect(doc.getText(CONTENT).toString()).toBe('one TWO');
		return [...doc.store.clients.keys()].filter((client) => client !== base.clientID);
	};

	it('is under a client id that the server cannot guess, for an encrypted note', () => {
		const [client] = edit(true);
		expect(client).toBeGreaterThanOrEqual(2 ** 32);
		expect(client).toBeLessThan(2 ** 53);
	});

	it('is under an id that Yjs made, for any other note', () => {
		const [client] = edit(false);
		expect(client).toBeLessThan(2 ** 32);
	});
});

describe('a closing bracket', () => {
	it('reaches the store at once, not after the coalesce', async () => {
		const id = 'bracket-flush';
		await seedIdb(id, 'to the [[Sandbar]');
		notes.all = [note(id, 'to the [[Sandbar]')];
		const doc = acquireDoc(id);
		held.push(doc);
		await whenReady(doc);
		doc.content.insert(doc.content.length, ']');
		await Promise.resolve();
		expect(notes.byId(id)!.body).toBe('to the [[Sandbar]]');
		doc.content.insert(doc.content.length, ' x');
		await Promise.resolve();
		expect(notes.byId(id)!.body).toBe('to the [[Sandbar]]');
	});
});

async function openSeeded(id: string): Promise<NoteDoc> {
	await seedIdb(id, 'a body');
	notes.all = [note(id, 'a body')];
	const doc = acquireDoc(id);
	held.push(doc);
	await whenReady(doc);
	return doc;
}

describe('a released doc', () => {
	it('keeps its undo steps for the note’s next pane', async () => {
		const doc = await openSeeded('park-steps');
		expect(spliceBody('park-steps', 'a BODY', 'a body', true)).toBe(true);
		doc.release();
		expect(doc.awareness.getLocalState()).toBeNull();
		const again = acquireDoc('park-steps');
		held.push(again);
		expect(again.history.canUndo).toBe(true);
		expect(again.awareness.getLocalState()).toHaveProperty('user');
	});

	it('keeps a tracked outer write in the history, and not an untracked one', async () => {
		const doc = await openSeeded('one-update');
		asOneUpdate('one-update', () => spliceBody('one-update', 'a body!', 'a body'));
		expect(doc.history.canUndo).toBe(false);
		asOneUpdate('one-update', () => spliceBody('one-update', 'a body!?', 'a body!', true), true);
		expect(doc.history.canUndo).toBe(true);
	});

	it('with no undo steps closes', async () => {
		const doc = await openSeeded('park-none');
		doc.release();
		const again = acquireDoc('park-none');
		held.push(again);
		expect(again.history).not.toBe(doc.history);
	});
});

describe('a store-level write', () => {
	it('moves its edit onto a peer’s text the store has not seen', async () => {
		const doc = await openSeeded('splice-rebase');
		doc.content.insert(0, 'peer ');
		expect(spliceBody('splice-rebase', 'a BODY', 'a body')).toBe(true);
		expect(doc.content.toString()).toBe('peer a BODY');
	});

	it('with no base, makes the doc read the body', async () => {
		const doc = await openSeeded('splice-whole');
		doc.content.insert(0, 'peer ');
		expect(spliceBody('splice-whole', 'fresh')).toBe(true);
		expect(doc.content.toString()).toBe('fresh');
	});
});

describe('a doc with a pending save', () => {
	/** The deleted character is a tombstone, so the state isn't empty even
	    for an empty `body`. */
	async function seedServer(id: string, body: string): Promise<Y.Doc> {
		const server = new Y.Doc();
		const text = server.getText(CONTENT);
		text.insert(0, 'x' + body);
		text.delete(0, 1);
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
		await idb.whenSynced;
		Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
		await idb.destroy();
		ydoc.destroy();
		return server;
	}

	const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

	function owe(id: string, on: Uint8Array, from: string, body: string, built = true) {
		const update = offlineEdit(on, [], from, body)!;
		const updates = built ? [b64(update)] : [];
		storeSave(`owed-${id}`, {
			note: id,
			seq: 0,
			base: from,
			updates,
			sent: built ? body : null,
			body
		});
		return update;
	}

	async function opened(id: string, body: string) {
		notes.all = [note(id, body)];
		const doc = acquireDoc(id);
		held.push(doc);
		await whenReady(doc);
		return doc;
	}

	function sync(id: string) {
		vi.spyOn(notes, 'lookUpLinks').mockResolvedValue(null);
		made.providers.findLast((p) => p.roomname === id)!.synced = true;
	}

	afterEach(() => {
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
		vi.restoreAllMocks();
	});

	it("doesn't take a body write and is not empty while it lacks the save’s edit", async () => {
		const id = 'pending-blocks';
		const server = await seedServer(id, '');
		owe(id, Y.encodeStateAsUpdate(server), '', 'typed');
		const doc = await opened(id, 'typed');
		expect(spliceBody(id, 'typed!', 'typed')).toBe(false);
		asOneUpdate(id, () => spliceBody(id, 'x', 'typed', true), true);
		expect(doc.content.toString()).toBe('');
		expect(noteHistory(id)).toBeNull();
		expect(docEmpty(id)).toBe(false);
		expect(doc.ready).toBe(true);
		expect(doc.writable).toBe(false);
	});

	it('counts a lone dd as pending until it is applied to this doc', async () => {
		const id = 'pending-dd';
		const server = await seedServer(id, 'a\nb\nc');
		owe(id, Y.encodeStateAsUpdate(server), 'a\nb\nc', 'a\nc');
		const doc = await opened(id, 'a\nc');
		expect(doc.writable).toBe(false);
		sync(id);
		expect(doc.content.toString()).toBe('a\nc');
		expect(doc.writable).toBe(true);
	});

	it('shows the save’s edit in every body the first sync writes to the store', async () => {
		const id = 'pending-sync';
		const server = await seedServer(id, 'a\nb');
		owe(id, Y.encodeStateAsUpdate(server), 'a\nb', 'a\nb\nmine');
		await opened(id, 'a\nb\nmine');
		const patch = vi.spyOn(notes, 'patchLocal');
		sync(id);
		await new Promise((r) => setTimeout(r, 120));
		expect(notes.byId(id)!.body).toBe('a\nb\nmine');
		for (const [, body] of patch.mock.calls) expect(body).toContain('mine');
	});

	it('keeps the save’s body in the store until the queue applies the rest', async () => {
		const id = 'pending-rest';
		const server = await seedServer(id, 'a\nb');
		const state = Y.encodeStateAsUpdate(server);
		const first = owe(id, state, 'a\nb', 'a\nb\nmine');
		const doc = await opened(id, 'a\nb\nmine\nmore');
		storeSave(`owed-${id}`, { ...storedSaves()[`owed-${id}`]!, body: 'a\nb\nmine\nmore' });
		sync(id);
		const provider = made.providers.findLast((p) => p.roomname === id)!;
		doc.content.doc!.transact(() => doc.content.insert(0, 'peer\n'), provider);
		await new Promise((r) => setTimeout(r, 120));
		expect(notes.byId(id)!.body).toBe('a\nb\nmine\nmore');
		const rest = offlineEdit(state, [first], 'a\nb\nmine', 'a\nb\nmine\nmore')!;
		storeSave(`owed-${id}`, {
			...storedSaves()[`owed-${id}`]!,
			updates: [b64(first), b64(rest)],
			sent: 'a\nb\nmine\nmore'
		});
		expect(doc.writable).toBe(false);
		applyUpdates(id, [first, rest], NOT_OWN);
		expect(doc.writable).toBe(true);
		expect(notes.byId(id)!.body).toBe('peer\na\nb\nmine\nmore');
	});

	it('ignores a save another page stores once the doc is writable', async () => {
		const id = 'pending-later';
		const server = await seedServer(id, 'a');
		const doc = await opened(id, 'a');
		expect(doc.writable).toBe(true);
		owe(id, Y.encodeStateAsUpdate(server), 'a', 'a b');
		window.dispatchEvent(new StorageEvent('storage', { key: null }));
		expect(doc.writable).toBe(true);
		expect(spliceBody(id, 'a!', 'a')).toBe(true);
	});

	it('drops the line tree in the task that makes the doc writable', async () => {
		const id = 'pending-drop';
		const server = await seedServer(id, 'a');
		owe(id, Y.encodeStateAsUpdate(server), 'a', 'a b');
		const doc = await opened(id, 'a b');
		const dropTree = vi.fn();
		setEarlyEdits({ early: () => null, land: () => null, dropTree });
		try {
			sync(id);
			expect(doc.writable).toBe(true);
			expect(dropTree).toHaveBeenCalledWith(id);
			expect(doc.history.canUndo).toBe(false);
		} finally {
			setEarlyEdits(null);
		}
	});

	it('stops counting another page’s save once it has the edit', async () => {
		const id = 'pending-extended';
		const server = await seedServer(id, 'a');
		owe(id, Y.encodeStateAsUpdate(server), 'a', 'a b');
		const doc = await opened(id, 'a b');
		sync(id);
		expect(doc.writable).toBe(true);
		storeSave(`owed-${id}`, { ...storedSaves()[`owed-${id}`]!, body: 'a b c' });
		window.dispatchEvent(new StorageEvent('storage', { key: null }));
		expect(doc.writable).toBe(true);
	});

	it('does not take an observer’s error for a broken update', async () => {
		const id = 'pending-observer';
		const server = await seedServer(id, 'a');
		const update = owe(id, Y.encodeStateAsUpdate(server), 'a', 'a b', false);
		const doc = await opened(id, 'a');
		storeSave(`owed-${id}`, null);
		sync(id);
		doc.content.observe(() => {
			throw new Error('an observer');
		});
		let thrown: unknown;
		try {
			applyUpdates(id, [update], NOT_OWN);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(thrown).not.toBeInstanceOf(BrokenUpdate);
	});

	it("doesn't read a stored save on a keystroke into a writable doc", async () => {
		const id = 'pending-keystroke';
		await seedServer(id, 'a');
		const doc = await opened(id, 'a');
		const read = vi.spyOn(Storage.prototype, 'getItem');
		doc.content.insert(1, 'b');
		await new Promise((r) => setTimeout(r, 120));
		expect(read.mock.calls.filter(([k]) => k.startsWith('ashtwin:saves'))).toEqual([]);
	});

	it('stays pending when a save’s update does not decode, and the sync goes on', async () => {
		const id = 'pending-corrupt';
		await seedServer(id, 'a');
		storeSave(`owed-${id}`, {
			note: id,
			seq: 0,
			base: 'a',
			updates: ['%%%'],
			sent: 'a b',
			body: 'a b'
		});
		const doc = await opened(id, 'a b');
		expect(() => sync(id)).not.toThrow();
		expect(doc.writable).toBe(false);
		expect(notes.byId(id)!.body).toBe('a b');
	});
});

describe('a stored tag list', () => {
	it('holds the row’s tags until it clears, then the doc’s show', async () => {
		const id = 'tags-held';
		const doc = await openSeeded(id);
		storeTags(id, { tags: ['moss'], before: [] });
		notes.patchMeta(id, { tags: ['moss'] }, 'edit');
		try {
			doc.meta.set('tags', ['fern']);
			await new Promise((r) => setTimeout(r, 120));
			expect(notes.byId(id)!.tags).toEqual(['moss']);
		} finally {
			storeTags(id, null);
		}
		expect(notes.byId(id)!.tags).toEqual(['fern']);
	});
});

describe('a typed title', () => {
	it('only writes meta.typing while it is typed', async () => {
		const doc = await openSeeded('typing-only');
		expect(writeTyping('typing-only', 'Tidep')).toBe(true);
		expect(doc.meta.get('typing')).toBe('Tidep');
		expect(doc.meta.has('title')).toBe(false);
		await new Promise((r) => setTimeout(r, 120));
		expect(notes.byId('typing-only')!.title).toBe('a body');
	});

	it('commits into meta.title and drops meta.typing in one transaction', async () => {
		const doc = await openSeeded('typing-commit');
		writeTyping('typing-commit', 'Tidepools ');
		let transactions = 0;
		doc.meta.observe(() => transactions++);
		expect(commitTitle('typing-commit')).toBe(true);
		expect(transactions).toBe(1);
		expect(doc.meta.get('title')).toBe('Tidepools');
		expect(doc.meta.has('typing')).toBe(false);
		await vi.waitFor(() => expect(notes.byId('typing-commit')!.title).toBe('Tidepools'));
	});

	it('an empty commit deletes meta.title', async () => {
		const doc = await openSeeded('typing-empty');
		writeTyping('typing-empty', 'Tidepools');
		commitTitle('typing-empty');
		writeTyping('typing-empty', ' ');
		commitTitle('typing-empty');
		expect(doc.meta.has('title')).toBe(false);
		expect(doc.meta.has('typing')).toBe(false);
	});

	it('a commit with nothing typed writes nothing', async () => {
		const doc = await openSeeded('typing-none');
		const before = Y.encodeStateVector(doc.meta.doc!);
		expect(commitTitle('typing-none')).toBe(true);
		expect(Y.encodeStateVector(doc.meta.doc!)).toEqual(before);
	});

	it('drops the characters a title may not contain', async () => {
		const doc = await openSeeded('title-strip');
		writeTyping('title-strip', 'a [bad|title]');
		commitTitle('title-strip');
		expect(doc.meta.get('title')).toBe('a badtitle');
	});

	it('is only reopened on the device that typed it, and only until it commits', async () => {
		const doc = await openSeeded('typing-here');
		doc.meta.set('typing', 'a peer typing');
		expect(typingHere('typing-here')).toBeNull();
		writeTyping('typing-here', 'Tidep');
		expect(typingHere('typing-here')).toBe('Tidep');
		commitTitle('typing-here');
		expect(typingHere('typing-here')).toBeNull();
	});

	// The server doesn't write a marker into a shared note, so its readers
	// would get a typed title that the row lacks.
	it('stays typed in a shared note when its owner’s other private note has it', async () => {
		const id = 'typing-barred';
		const doc = await openSeeded(id);
		notes.all = [
			{ ...note(id, 'a body'), title: 'Journal', titled: true, private: true, shared: true },
			{ ...note('diary', ''), title: 'Diary', titled: true, private: true }
		];
		doc.meta.set('title', 'Journal');
		writeTyping(id, ' diary');
		const before = Y.encodeStateVector(doc.meta.doc!);
		expect(commitTitle(id)).toBe(true);
		expect(Y.encodeStateVector(doc.meta.doc!)).toEqual(before);
		expect(doc.meta.get('title')).toBe('Journal');
		expect(typingHere(id)).toBe(' diary');

		notes.all = notes.all.filter((n) => n.id !== 'diary');
		commitTitle(id);
		expect(doc.meta.get('title')).toBe('diary');
		expect(typingHere(id)).toBeNull();
	});

	it('survives in IndexedDB as the body does', async () => {
		const doc = await openSeeded('typing-idb');
		writeTyping('typing-idb', 'Tidep');
		doc.release();
		held = held.filter((d) => d !== doc);
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence('ashtwin:note:typing-idb', ydoc);
		await idb.whenSynced;
		expect(ydoc.getMap(META).get('typing')).toBe('Tidep');
		expect(ydoc.getText(CONTENT).toString()).toBe('a body');
		await idb.destroy();
		ydoc.destroy();
	});
});

describe('a title another note holds', () => {
	const MIRA = { title: 'Tidepools', id: 'n-mira', owner: 'u-mira' };

	it('leaves a titled row its title while the marker is live', async () => {
		const doc = await openSeeded('held-titled');
		notes.all = [{ ...note('held-titled', 'a body'), title: 'Mine', titled: true }];
		doc.meta.doc!.transact(() => {
			doc.meta.set('title', 'Tidepools');
			doc.meta.set('taken', MIRA);
		});
		await new Promise((r) => setTimeout(r, 120));
		expect(notes.byId('held-titled')).toMatchObject({ title: 'Mine', titled: true });
	});

	it('keeps a draft a draft under its label while the marker is live', async () => {
		const doc = await openSeeded('held-draft');
		notes.all = [{ ...note('held-draft', 'a body'), title: 'a body', titled: false }];
		doc.meta.doc!.transact(() => {
			doc.meta.set('title', 'Tidepools');
			doc.meta.set('taken', MIRA);
		});
		doc.content.insert(doc.content.length, ' grows');
		await vi.waitFor(() =>
			expect(notes.byId('held-draft')).toMatchObject({ title: 'a body grows', titled: false })
		);
	});

	it('takes a title the marker no longer answers', async () => {
		const doc = await openSeeded('held-stale');
		notes.all = [{ ...note('held-stale', 'a body'), title: 'a body', titled: false }];
		doc.meta.doc!.transact(() => {
			doc.meta.set('title', 'Rockpools');
			doc.meta.set('taken', MIRA);
		});
		await vi.waitFor(() =>
			expect(notes.byId('held-stale')).toMatchObject({ title: 'Rockpools', titled: true })
		);
	});

	it('"link to it" drops the title and links on the last line, in one transaction', async () => {
		const doc = await openSeeded('link-instead');
		doc.meta.set('title', 'Tidepools');
		const seen: Y.Transaction[] = [];
		doc.meta.observe((_e, txn) => seen.push(txn));
		doc.content.observe((_e, txn) => seen.push(txn));
		expect(linkInstead('link-instead', 'Tidepools', null)).toBe(true);
		expect(seen).toHaveLength(2);
		expect(seen[0]).toBe(seen[1]);
		expect(doc.meta.has('title')).toBe(false);
		expect(doc.content.toString()).toBe('a body\n\n[[Tidepools]]');
	});

	it('"link to it" on a titled note asks for the title its row holds', async () => {
		const doc = await openSeeded('link-keep');
		doc.meta.set('title', 'Tidepools');
		linkInstead('link-keep', 'Tidepools', 'Mine');
		expect(doc.meta.get('title')).toBe('Mine');
		expect(doc.content.toString()).toBe('a body\n\n[[Tidepools]]');
	});
});

describe('presence', () => {
	it('publishes this user in their own hue, never in electric', () => {
		color.hue = 330;
		const doc = acquireDoc('presence-self');
		held.push(doc);
		expect(doc.awareness.getLocalState()?.user).toEqual({ name: 'ada', color: hueHex(330) });
	});

	it('claims a hue picked later on every open doc, so the server stamps it', async () => {
		color.hue = 330;
		const doc = acquireDoc('presence-new-hue');
		held.push(doc);
		color.hue = 25;
		await vi.waitFor(() =>
			expect(doc.awareness.getLocalState()?.user).toEqual({ name: 'ada', color: hueHex(25) })
		);
	});
});

describe('a deleted note', () => {
	function storeDeleting(id: string, status?: number): NotesStore {
		const source = {
			delete: async () => {
				if (status) throw new ApiError(status, 'refused');
			}
		} as unknown as NotesSource;
		const store = new NotesStore(source);
		store.all = [note(id, 'private')];
		return store;
	}

	async function stored(id: string): Promise<boolean> {
		const names = (await indexedDB.databases()).map((d) => d.name);
		return names.includes(`ashtwin:note:${id}`);
	}

	const settle = () => new Promise((r) => setTimeout(r, 50));

	it('takes its IndexedDB copy with it', async () => {
		const id = 'deleted-closed';
		await seedIdb(id, 'private');
		await storeDeleting(id).delete(id);
		await vi.waitFor(async () => expect(await stored(id)).toBe(false));
	});

	it('takes it on a 404 too: the note is gone either way', async () => {
		const id = 'deleted-404';
		await seedIdb(id, 'private');
		await storeDeleting(id, 404).delete(id);
		await vi.waitFor(async () => expect(await stored(id)).toBe(false));
	});

	it('keeps it when the delete failed', async () => {
		const id = 'deleted-500';
		await seedIdb(id, 'private');
		await expect(storeDeleting(id, 500).delete(id)).rejects.toThrow('refused');
		await settle();
		expect(await stored(id)).toBe(true);
	});

	it('keeps it while a pane holds the doc, and drops it on the last release', async () => {
		const id = 'deleted-held';
		await seedIdb(id, 'private');
		// Through the facade, as a pane opens it, so the chunk is loaded and the
		// store's drop runs at once.
		const panes = [chunk.acquireDoc(id), chunk.acquireDoc(id)];
		await Promise.all(panes.map((p) => p.whenReady));
		await storeDeleting(id).delete(id);
		panes[0]!.release();
		await settle();
		expect(await stored(id)).toBe(true);
		panes[1]!.release();
		await vi.waitFor(async () => expect(await stored(id)).toBe(false));
	});
});

describe('the hand map', () => {
	afterEach(() => vi.restoreAllMocks());

	function deliver(
		provider: WebsocketProvider,
		write: (frame: encoding.Encoder) => void,
		emitSynced = true
	): decoding.Decoder {
		const frame = encoding.createEncoder();
		write(frame);
		const decoder = decoding.createDecoder(encoding.toUint8Array(frame));
		const type = decoding.readVarUint(decoder);
		const reply = encoding.createEncoder();
		provider.messageHandlers[type]!(reply, decoder, provider, emitSynced, type);
		return decoding.createDecoder(encoding.toUint8Array(reply));
	}

	const step1 = (doc: Y.Doc) => (frame: encoding.Encoder) => {
		encoding.writeVarUint(frame, messageSync);
		syncProtocol.writeSyncStep1(frame, doc);
	};

	/** As the server encodes it, for rows already in its order. */
	const handsFrame = (rows: HandRow[]) => (frame: encoding.Encoder) => {
		const payload = encoding.createEncoder();
		const users = [...new Set(rows.map((r) => r.user))];
		encoding.writeVarUint(payload, users.length);
		for (const user of users) {
			const theirs = rows.filter((r) => r.user === user);
			encoding.writeVarString(payload, user);
			encoding.writeVarUint(payload, theirs.length);
			for (const r of theirs) {
				encoding.writeVarUint(payload, r.client);
				encoding.writeVarUint(payload, r.at);
			}
		}
		encoding.writeVarUint(frame, MESSAGE_HANDS);
		encoding.writeVarUint8Array(frame, encoding.toUint8Array(payload));
	};

	const at = 1793404800;

	function open(id: string): WebsocketProvider {
		held.push(acquireDoc(id));
		return made.providers.at(-1)!;
	}

	it('holds the ids a server sync-step-1 lists, and still syncs', () => {
		const id = 'hands-step1';
		const provider = open(id);
		provider.doc.getText(CONTENT).insert(0, 'mine ');
		const server = new Y.Doc();
		server.getText(CONTENT).insert(0, 'theirs');
		const reply = deliver(provider, step1(server));
		expect(decoding.readVarUint(reply)).toBe(messageSync);
		syncProtocol.readSyncMessage(reply, encoding.createEncoder(), server, null);
		expect(server.getText(CONTENT).toString()).toContain('mine ');
		expect(handOf(id, server.clientID)).toEqual({ kind: 'owner' });
		expect(handOf(id, provider.doc.clientID)).toEqual({ kind: 'viewer' });
	});

	it('holds nothing from a sync-step-1 another tab sent', () => {
		const id = 'hands-tab';
		const provider = open(id);
		const tab = new Y.Doc();
		tab.getText(CONTENT).insert(0, 'another tab');
		deliver(provider, step1(tab), false);
		expect(handOf(id, tab.clientID)).toBeNull();
	});

	it('names an id that arrived before its frame once the frame arrives', () => {
		const id = 'hands-frame';
		notes.all = [{ ...note(id, ''), owner: 'u-ada' }];
		const known = new Map([
			['u-ada', { id: 'u-ada', handle: 'ada', hue: 25 }],
			['u-mira', { id: 'u-mira', handle: 'mira', hue: 330 }]
		]);
		vi.spyOn(notes, 'person').mockImplementation((user) => known.get(user));
		const learn = vi.spyOn(notes, 'learn').mockResolvedValue(undefined);
		const provider = open(id);
		const bob = new Y.Doc();
		bob.getText(CONTENT).insert(0, 'bob was here');
		deliver(provider, (frame) => {
			encoding.writeVarUint(frame, messageSync);
			syncProtocol.writeUpdate(frame, Y.encodeStateAsUpdate(bob));
		});
		expect(provider.doc.getText(CONTENT).toString()).toBe('bob was here');
		expect(handOf(id, bob.clientID)).toBeNull();

		deliver(
			provider,
			handsFrame([
				{ client: 7, user: 'u-ada', at },
				{ client: bob.clientID, user: 'u-bob', at },
				{ client: 8, user: 'u-mira', at }
			])
		);
		expect(handOf(id, bob.clientID)).toEqual({ kind: 'guest', user: 'u-bob', at });
		expect(handOf(id, 7)).toEqual({ kind: 'owner' });
		expect(handOf(id, 8)).toEqual({ kind: 'guest', user: 'u-mira', at });
		expect(learn).toHaveBeenCalledExactlyOnceWith(['u-bob']);
	});

	it('names the owner once the store knows the note', () => {
		const id = 'hands-owner-later';
		deliver(open(id), handsFrame([{ client: 7, user: 'u-ada', at }]));
		expect(handOf(id, 7)).toEqual({ kind: 'guest', user: 'u-ada', at });
		notes.all = [{ ...note(id, ''), owner: 'u-ada' }];
		expect(handOf(id, 7)).toEqual({ kind: 'owner' });
	});

	it('keeps what the socket named after the doc closes', () => {
		const id = 'hands-reopened';
		deliver(open(id), handsFrame([{ client: 7, user: 'u-bob', at }]));
		held.pop()!.release();
		open(id);
		expect(handOf(id, 7)).toEqual({ kind: 'guest', user: 'u-bob', at });
	});

	it('runs nothing in hands.ts while typing', async () => {
		const doc = await openSeeded('hands-typing');
		const spies = (['hold', 'hear', 'of'] as const).map((m) => vi.spyOn(HandMap.prototype, m));
		for (let i = 0; i < 100; i++) doc.content.insert(doc.content.length, 'x');
		await new Promise((r) => setTimeout(r, 120));
		expect(doc.content.toString()).toBe(`a body${'x'.repeat(100)}`);
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});
});
