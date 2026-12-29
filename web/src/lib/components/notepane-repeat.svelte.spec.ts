import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { loadEditor } from '$lib/app/editor-chunk';
import { prefs } from '$lib/app/prefs.svelte';
import { handleKeydown } from '$lib/app/keys';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { applyEdits, editsOnto } from '$lib/notes/diff';
import { heldWrites } from '$lib/notes/docs-shared.svelte';
import { EDIT, NoteHistory } from '$lib/notes/history';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import NotePane from './NotePane.svelte';

const synced = vi.hoisted(() => ({
	doc: null as null | { ydoc: Y.Doc; text: Y.Text; awareness: Awareness },
	history: null as null | NoteHistory
}));

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		get live() {
			const d = synced.doc;
			const history = synced.history ?? undefined;
			return d
				? { content: d.text, awareness: d.awareness, ready: true, writable: writable(), history }
				: null;
		},
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => synced.doc !== null,
	noteHistory: () => (writable() ? synced.history : null),
	spliceBody: (_id: string, body: string, from?: string, tracked = false) => {
		const d = synced.doc;
		if (!d || !writable()) return false;
		const cur = d.text.toString();
		if (cur === body) return true;
		d.ydoc.transact(() => applyEdits(d.text, editsOnto(cur, body, from)), tracked ? EDIT : 'local');
		return true;
	}
}));

function writable() {
	const owed = Object.values(storedSaves()).some((s) => s.note === 'n1');
	return synced.doc !== null && !owed && !heldWrites.has('n1');
}

const NOTE: Note = {
	id: 'n1',
	title: 'repeat fixture',
	body: '- a\n- b\n- c',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const view = () => EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
const key = (name: string) =>
	host
		.querySelector('.cm-content')!
		.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const type = (text: string) =>
	view().dispatch(view().state.replaceSelection(text), { userEvent: 'input.type' });

async function settled() {
	flushSync();
	await loadEditor();
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

function open(collab: boolean) {
	if (collab) {
		const ydoc = new Y.Doc();
		const text = ydoc.getText('body');
		text.insert(0, NOTE.body);
		synced.doc = { ydoc, text, awareness: new Awareness(ydoc) };
		synced.history = new NoteHistory(text);
	} else {
		synced.doc = null;
		synced.history = null;
	}
	notes.all = [{ ...NOTE }];
	app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
	flushSync();
}

beforeEach(() => {
	prefs.set('vim', 'on');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.lastChange = null;
	host = document.createElement('div');
	document.body.append(host);
});

afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	synced.doc = null;
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('a collab `o` session, the store lagging the doc', () => {
	const doc = () => synced.doc!.text.toString();

	it('writes its typing to the doc once at Escape', async () => {
		open(true);
		notes.all = [{ ...NOTE, body: '1. a\n2. b' }];
		synced.doc!.text.delete(0, NOTE.body.length);
		synced.doc!.text.insert(0, '1. a\n2. b');
		app.enterInsert('o');
		await settled();
		type('new');
		key('Escape');
		key('Escape');
		flushSync();
		expect(doc()).toBe('1. a\n2. new\n3. b');
	});

	it('only takes back its own text when abandoned, a peer’s edit kept', async () => {
		open(true);
		app.enterInsert('o');
		await settled();
		type('xy');
		expect(doc()).toBe('- a\n- xy\n- b\n- c');
		synced.doc!.ydoc.transact(() => synced.doc!.text.insert(0, 'peer\n'), 'peer');
		app.exitEditor(null);
		expect(doc()).toBe('peer\n' + NOTE.body);
	});

	it('takes back a whole visit with `u`, a peer’s edit made meanwhile kept', async () => {
		open(true);
		app.enterInsert('o');
		await settled();
		type('new');
		synced.doc!.ydoc.transact(() => synced.doc!.text.insert(0, 'peer\n'), 'peer');
		key('Escape');
		key('Escape');
		flushSync();
		app.undoAtCursor();
		expect(doc()).toBe('peer\n' + NOTE.body);
	});

	it('rolls nothing back when its editor dropped a seed a peer’s edit made stale', async () => {
		open(true);
		app.enterInsert('o');
		synced.doc!.ydoc.transact(() => synced.doc!.text.insert(0, 'peer\n'), 'peer');
		await settled();
		app.exitEditor(null);
		expect(doc()).toBe('peer\n' + NOTE.body);
	});

	it('lands an undone `o` visit back on the line it opened from', async () => {
		open(true);
		app.enterInsert('o');
		await settled();
		type('x');
		key('Escape');
		key('Escape');
		flushSync();
		app.undoAtCursor();
		expect(doc()).toBe(NOTE.body);
		expect(app.targetAt(pane())?.line).toBe(0);
	});

	it('takes back a visit that bound to the doc after it began', async () => {
		open(true);
		const live = synced.history;
		synced.history = null;
		app.enterInsert('o');
		synced.history = live;
		await settled();
		type('xy');
		app.exitEditor(null);
		expect(doc()).toBe(NOTE.body);
	});

	it('writes nothing when abandoned before its editor mounts', () => {
		open(true);
		synced.doc!.ydoc.transact(() => synced.doc!.text.insert(0, 'peer\n'), 'peer');
		app.enterInsert('o');
		app.exitEditor(null);
		expect(doc()).toBe('peer\n' + NOTE.body);
	});
});

describe('`.` after an `o` session in the real editor', () => {
	for (const collab of [false, true]) {
		it(`records the opened line and reopens it at the cursor (${collab ? 'collab' : 'plain'})`, async () => {
			open(collab);
			app.enterInsert('o');
			await settled();
			type('new');
			key('Escape');
			key('Escape');
			flushSync();
			expect(app.mode).toBe('reader');
			expect(body()).toBe('- a\n- new\n- b\n- c');
			expect(app.lastChange).toEqual({ kind: 'open', how: 'o', lines: ['- new'] });
			pane().cur = 3;
			app.repeatChange();
			flushSync();
			expect(body()).toBe('- a\n- new\n- b\n- c\n- new');
		});

		it(`works through the key handler on a nested, open list (${collab ? 'collab' : 'plain'})`, async () => {
			const nested = '- p\n  - c1\n  - c2\n  - c3\n- q';
			NOTE.body = nested;
			open(collab);
			pane().cur = 1;
			flushSync();
			const press = (k: string) => {
				handleKeydown(new KeyboardEvent('keydown', { key: k, cancelable: true }));
			};
			press('o');
			await settled();
			type('new');
			key('Escape');
			key('Escape');
			flushSync();
			expect(app.mode).toBe('reader');
			expect(body()).toBe('- p\n  - c1\n  - new\n  - c2\n  - c3\n- q');
			expect(app.lastChange).toEqual({ kind: 'open', how: 'o', lines: ['  - new'] });
			press('j');
			press('j');
			flushSync();
			press('.');
			flushSync();
			expect(body()).toBe('- p\n  - c1\n  - new\n  - c2\n  - c3\n  - new\n- q');
			NOTE.body = '- a\n- b\n- c';
		});

		it(`opens below a closed parent's subtree, and \`.\` follows (${collab ? 'collab' : 'plain'})`, async () => {
			NOTE.body = '- p\n  - c1\n  - c2\n- q\n- r';
			open(collab);
			pane().closed = [0];
			app.enterInsert('o');
			await settled();
			type('new');
			key('Escape');
			key('Escape');
			flushSync();
			expect(body()).toBe('- p\n  - c1\n  - c2\n- new\n- q\n- r');
			expect(app.lastChange).toEqual({ kind: 'open', how: 'o', lines: ['- new'] });
			pane().cur = 2;
			app.repeatChange();
			flushSync();
			expect(body()).toBe('- p\n  - c1\n  - c2\n- new\n- q\n- new\n- r');
			NOTE.body = '- a\n- b\n- c';
		});
	}
});
