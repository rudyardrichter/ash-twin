// A closing pane commits its title and releases its doc in a teardown, where
// a read of `$state` returns its value from before the batch's writes.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { acquireDoc, commitTitle, CONTENT, typingHere, writeTyping } from './docs.svelte';
import type { NoteDoc } from './docs.svelte';
import { notes } from './store.svelte';
import { teardownAfter } from './teardown-testing.svelte';
import type { Note } from './types';

const note = (id: string, over: Partial<Note> = {}): Note => ({
	id,
	title: id,
	body: 'a body',
	tags: [],
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z',
	...over
});

// A doc that an earlier run left in IndexedDB has that run's title.
const RUN = Date.now();

let held: NoteDoc[] = [];

/** No socket connects in this suite, so IndexedDB must make the doc ready. */
async function openSeeded(id: string): Promise<NoteDoc> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	ydoc.getText(CONTENT).insert(0, 'a body');
	await idb.destroy();
	ydoc.destroy();
	const doc = acquireDoc(id);
	held.push(doc);
	await vi.waitFor(() => expect(doc.ready).toBe(true));
	// the flush that trails the load
	await new Promise((r) => setTimeout(r, 120));
	return doc;
}

afterEach(() => {
	for (const d of held) d.release();
	held = [];
	notes.all = [];
});

describe('a doc that a closing pane releases', () => {
	it('flushes its last change onto the corpus that was written', async () => {
		const id = `teardown-flush-${RUN}`;
		notes.all = [note('gone', { body: '' }), note(id)];
		const doc = await openSeeded(id);
		writeTyping(id, 'Tide');
		commitTitle(id);
		expect(notes.byId(id)?.title).not.toBe('Tide');

		teardownAfter(
			() => void notes.discard('gone', false),
			() => doc.release()
		);

		expect(notes.all.map((n) => n.id)).toEqual([id]);
		expect(notes.byId(id)).toMatchObject({ title: 'Tide', titled: true });
	});
});

describe('a title that a closing pane commits', () => {
	it('is checked against the rows that the batch wrote', async () => {
		const id = `teardown-commit-${RUN}`;
		notes.all = [
			note(id, { title: 'Journal', titled: true, private: true, shared: true }),
			note('diary', { title: 'Diary', titled: true, private: true, body: '' })
		];
		const doc = await openSeeded(id);
		doc.meta.set('title', 'Journal');
		writeTyping(id, ' diary');
		expect(commitTitle(id)).toBe(true);
		expect(typingHere(id)).toBe(' diary');

		teardownAfter(
			() => void notes.discard('diary', false),
			() => void commitTitle(id)
		);

		expect(doc.meta.get('title')).toBe('diary');
		expect(typingHere(id)).toBeNull();
	});
});
