// The websocket never connects, so the doc's state is what a killed tab
// left in IndexedDB.

import { afterEach, describe, expect, it } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { docWritten } from './docs-chunk';
import { META } from './docs.svelte';
import { forgetMinted, isMinted, markMinted, newNoteId } from './minted';
import { notes } from './store.svelte';
import { holdUndelivered } from './undelivered';
import { storeTags } from './unsynced';

async function seedIdb(id: string, meta: Record<string, string | string[]>) {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	for (const [k, v] of Object.entries(meta)) ydoc.getMap(META).set(k, v);
	await idb.destroy();
	ydoc.destroy();
}

let ids: string[] = [];

afterEach(() => {
	forgetMinted(ids);
	void holdUndelivered();
	ids = [];
	notes.all = [];
});

describe('an undelivered capture', () => {
	it('keeps a title the tab died typing, and puts the note in the corpus', async () => {
		const id = newNoteId();
		ids.push(id);
		await seedIdb(id, { typing: 'Tidep' });
		markMinted(id);
		await holdUndelivered();
		expect(notes.byId(id)).toBeDefined();
		expect(isMinted(id)).toBe(true);
	});

	it('closes the doc of a capture forgotten before the corpus named it', async () => {
		const id = newNoteId();
		ids.push(id);
		await seedIdb(id, { title: 'Tidep' });
		markMinted(id);
		await holdUndelivered();
		expect(docWritten(id)).toBe(true);
		forgetMinted([id]);
		expect(docWritten(id)).toBe(false);
	});

	it('keeps a capture that only holds tags, since the server makes a note of it', async () => {
		const id = newNoteId();
		ids.push(id);
		await seedIdb(id, { tags: ['errand'] });
		markMinted(id);
		await holdUndelivered();
		expect(isMinted(id)).toBe(true);
		expect(notes.byId(id)?.tags).toEqual(['errand']);
	});

	it('keeps a capture whose tags are still owed to its doc', async () => {
		const id = newNoteId();
		ids.push(id);
		await seedIdb(id, { typing: ' ', tags: [] });
		markMinted(id);
		storeTags(id, { tags: ['errand'], before: [], about: '' });
		try {
			await holdUndelivered();
			expect(isMinted(id)).toBe(true);
			expect(notes.byId(id)?.tags).toEqual(['errand']);
		} finally {
			storeTags(id, null);
		}
	});

	it('lets go of an id whose doc holds nothing', async () => {
		const id = newNoteId();
		ids.push(id);
		await seedIdb(id, { typing: ' ', tags: [] });
		markMinted(id);
		await holdUndelivered();
		expect(isMinted(id)).toBe(false);
		expect(notes.byId(id)).toBeUndefined();
	});
});
