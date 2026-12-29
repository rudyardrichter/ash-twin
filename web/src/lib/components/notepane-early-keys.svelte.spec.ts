import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { NoteHistory } from '$lib/notes/history';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import NotePane from './NotePane.svelte';

const chunk = vi.hoisted(() => ({ land: async () => {}, fail: () => {} }));

vi.mock('$lib/app/editor-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/app/editor-chunk')>()),
	loadEditor: () =>
		new Promise<typeof import('$lib/app/editor')>((resolve, reject) => {
			chunk.land = () => import('$lib/app/editor').then(resolve);
			chunk.fail = () => reject(new Error('chunk gone'));
		})
}));

const synced = vi.hoisted(() => ({
	doc: null as null | { text: Y.Text; awareness: Awareness; history: NoteHistory }
}));

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		get live() {
			const d = synced.doc;
			return d && { content: d.text, awareness: d.awareness, writable: true, history: d.history };
		},
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => false,
	noteHistory: () => synced.doc?.history ?? null,
	spliceBody: () => false
}));

const NOTE: Note = {
	id: 'n1',
	title: 'early keys fixture',
	body: 'first\n\nsecond',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const editorText = () =>
	EditorView.findFromDOM(host.querySelector('.cm-editor')!)!.state.doc.toString();

function open(text: string, collab = false) {
	if (collab) {
		const ydoc = new Y.Doc();
		const t = ydoc.getText('body');
		t.insert(0, text);
		synced.doc = { text: t, awareness: new Awareness(ydoc), history: new NoteHistory(t) };
	}
	notes.all = [
		{ ...NOTE, body: text },
		{ ...NOTE, id: 'n2', title: 'beside' }
	];
	app.panes = [
		{ type: 'note', id: 'n1', cur: 0, closed: [] },
		{ type: 'note', id: 'n2', cur: 0, closed: [] }
	];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
	flushSync();
}

function openLine() {
	app.enterInsert('o');
	flushSync();
}

async function land() {
	await chunk.land();
	await vi.waitUntil(() => host.querySelector('.cm-content'));
	flushSync();
}

beforeEach(() => {
	prefs.set('vim', 'on');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	app.mode = 'reader';
	host = document.createElement('div');
	document.body.append(host);
});

afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	synced.doc = null;
	vi.restoreAllMocks();
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('keys typed before the editor lands', () => {
	it('go in at the caret on the opened line', async () => {
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('new words');
		await land();
		expect(editorText()).toBe('first\nnew words\n\nsecond');
		await userEvent.keyboard('!');
		expect(editorText()).toBe('first\nnew words!\n\nsecond');
	});

	it('go in a field that spellchecks as the editor will', async () => {
		for (const pref of ['on', 'off'] as const) {
			prefs.set('spellcheck', pref);
			open('first\n\nsecond');
			openLine();
			const want = String(pref === 'on');
			expect(host.querySelector('textarea')!.getAttribute('spellcheck')).toBe(want);
			await land();
			expect(host.querySelector('.cm-content')!.getAttribute('spellcheck')).toBe(want);
			app.exitEditor(null);
			void unmount(comp!);
			comp = null;
		}
		prefs.set('spellcheck', 'on');
	});

	it('go in after a list item’s marker', async () => {
		open('- a\n- b');
		openLine();
		await userEvent.keyboard('x');
		await land();
		expect(editorText()).toBe('- a\n- x\n- b');
	});

	it('reach a doc the editor binds to', async () => {
		open('first\n\nsecond', true);
		openLine();
		await userEvent.keyboard('bound');
		await land();
		expect(synced.doc!.text.toString()).toBe('first\nbound\n\nsecond');
	});

	it('go on the line `o` opened when a peer’s edit moves it during the load', async () => {
		open('- a\n- b', true);
		pane().cur = 1;
		openLine();
		await userEvent.keyboard('x');
		synced.doc!.text.insert('- a'.length, '!');
		await land();
		expect(synced.doc!.text.toString()).toBe('- a!\n- b\n- x');
	});

	it('stay in the field across a Tab', async () => {
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('a{Tab}b');
		await land();
		expect(editorText()).toBe('first\nab\n\nsecond');
	});

	it('are kept by an Escape', async () => {
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('kept{Escape}');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first\nkept\n\nsecond');
	});

	it('are kept when another pane takes the focus', async () => {
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('kept');
		app.setFocus(1);
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first\nkept\n\nsecond');
	});

	it('are kept by a Ctrl-[', async () => {
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('kept{Control>}[[{/Control}');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first\nkept\n\nsecond');
	});

	it('are kept when the page goes away', async () => {
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('kept');
		window.dispatchEvent(new PageTransitionEvent('pagehide'));
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first\nkept\n\nsecond');
	});

	it('are kept when the chunk fails to load', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		open('first\n\nsecond');
		openLine();
		await userEvent.keyboard('kept');
		chunk.fail();
		await vi.waitUntil(() => app.mode === 'reader');
		expect(body()).toBe('first\nkept\n\nsecond');
	});

	it("don't leave a line behind when none were typed and the chunk fails to load", async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		open('first\n\nsecond');
		openLine();
		chunk.fail();
		await vi.waitUntil(() => app.mode === 'reader');
		expect(body()).toBe('first\n\nsecond');
	});
});
