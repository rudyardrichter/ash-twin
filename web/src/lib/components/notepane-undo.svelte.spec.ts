// Use the real doc layer, not a mock. These tests are about the store's lag behind the doc.

import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { loadEditor } from '$lib/app/editor-chunk';
import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { docSynced } from '$lib/notes/docs-chunk';
import { acquireDoc, applyUpdates, offlineEdit, type NoteDoc } from '$lib/notes/docs.svelte';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import NotePane from './NotePane.svelte';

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

const BODY = '- a\n- b\n- c';

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let id = '';
let n = 0;

const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId(id)!.body;
const view = () => EditorView.findFromDOM(host.querySelector('.cm-editor')!)!;
const key = (name: string) =>
	host
		.querySelector('.cm-content')!
		.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const type = (text: string) =>
	view().dispatch(view().state.replaceSelection(text), { userEvent: 'input.type' });
const reader = (name: string) =>
	handleKeydown(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
/** Longer than SYNC_COALESCE_MS in docs.svelte.ts. */
const coalesce = () => new Promise((r) => setTimeout(r, 120));

async function settled() {
	flushSync();
	await loadEditor();
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

async function session(cur: number, text: string, undo = false, how: 'A' | 'o' = 'A') {
	const start = body();
	pane().cur = cur;
	app.enterInsert(how);
	await settled();
	type(text);
	if (undo) await coalesce();
	key('Escape');
	if (undo) {
		key('u');
		expect(view().state.doc.toString()).toBe(start);
	}
	key('Escape');
	flushSync();
	expect(app.mode).toBe('reader');
}

/** A `cold` doc has no IndexedDB copy, so it waits for a sync. */
async function open(owed?: string, base = BODY, cold = false): Promise<Uint8Array> {
	id = `undo-${Date.now()}-${n++}`;
	const server = new Y.Doc();
	// the deleted character is a tombstone, so the state isn't empty even for an empty `base`
	server.getText('content').insert(0, 'x' + base);
	server.getText('content').delete(0, 1);
	const state = Y.encodeStateAsUpdate(server);
	if (!cold) {
		const ydoc = new Y.Doc();
		const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
		await idb.whenSynced;
		Y.applyUpdate(ydoc, state);
		await idb.destroy();
		ydoc.destroy();
	}
	if (owed !== undefined) {
		const update = b64(offlineEdit(state, [], base, owed)!);
		storeSave(`owed-${id}`, { note: id, seq: 0, base, updates: [update], sent: owed, body: owed });
	}
	const note: Note = {
		id,
		title: id,
		body: owed ?? base,
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};
	notes.all = [note];
	app.panes = [{ type: 'note', id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
	flushSync();
	if (!cold) await vi.waitFor(() => expect(docSynced(id)).toBe(true));
	await coalesce();
	return state;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

beforeEach(() => {
	prefs.set('vim', 'on');
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	// a test that closes the last pane focuses the rail, which then consumes every key
	app.surface = null;
	host = document.createElement('div');
	document.body.append(host);
});

afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	notes.all = [];
});

describe('a session NORMAL `u` took back whole', () => {
	it('leaves READER `u` nothing of it to bring back', async () => {
		await open();
		await session(0, '1');
		expect(body()).toBe('- a1\n- b\n- c');
		await session(2, '2', true);
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe(BODY);
	});

	it('takes back an `o` session’s opened line from the store as well', async () => {
		await open();
		await session(0, '1');
		await session(2, '2', true, 'o');
		expect(body()).toBe('- a1\n- b\n- c');
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe(BODY);
	});

	it('is no base for the next session to diff from', async () => {
		await open();
		await session(0, '1');
		await session(2, '2', true);
		await session(2, '2');
		await coalesce();
		expect(body()).toBe('- a1\n- b\n- c2');
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe('- a1\n- b\n- c');
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe(BODY);
	});
});

describe('a session whose NORMAL `u` put deleted text back', () => {
	it('keeps that text through READER `u`', async () => {
		await open();
		await session(0, '1');
		pane().cur = 2;
		app.enterInsert('A');
		await settled();
		for (const k of ['Escape', 'x', 'u', 'Escape']) key(k);
		flushSync();
		expect(app.mode).toBe('reader');
		await coalesce();
		expect(body()).toBe('- a1\n- b\n- c');
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe(BODY);
	});
});

describe('a note whose doc lacks a save’s edit', () => {
	const OWED = '- a\n- new\n- b\n- c';
	const saved = () =>
		Object.values(storedSaves())
			.filter((s) => s.note === id)
			.map((s) => [s.base, s.body]);
	let live: NoteDoc | null = null;
	const text = () => live!.content.toString();

	afterEach(() => {
		live?.release();
		live = null;
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
		vi.restoreAllMocks();
	});

	async function owing(owed = OWED, base = BODY) {
		const state = await open(owed, base);
		live = acquireDoc(id);
		return state;
	}

	function dd(cur: number) {
		pane().cur = cur;
		reader('d');
		reader('d');
		flushSync();
	}

	function sync(state: Uint8Array) {
		vi.spyOn(notes, 'lookUpLinks').mockResolvedValue(null);
		const socket = made.providers.findLast((p) => p.roomname === id)!;
		Y.applyUpdate(live!.content.doc!, state, socket);
		socket.synced = true;
	}

	function build(state: Uint8Array) {
		const [k, save] = Object.entries(storedSaves()).find(([, s]) => s.note === id)!;
		const done = save.updates.map(unb64);
		const rest = offlineEdit(state, done, save.sent ?? save.base, save.body)!;
		storeSave(k, { ...save, updates: [...save.updates, b64(rest)], sent: save.body });
	}

	it('counts a save made after the doc opened, so the sync keeps the edit shown', async () => {
		const state = await open(undefined, BODY, true);
		live = acquireDoc(id);
		dd(1);
		expect(body()).toBe('- a\n- c');
		sync(state);
		await coalesce();
		expect(body()).toBe('- a\n- c');
		expect(live.writable).toBe(false);
	});

	it('keeps storing an unbound session after its save lands, and Esc is one step', async () => {
		const state = await owing();
		pane().cur = 0;
		app.enterInsert('A');
		await settled();
		type('1');
		window.dispatchEvent(new Event('pagehide'));
		build(state);
		sync(state);
		expect(text()).toBe('- a1\n- new\n- b\n- c');
		expect(live!.writable).toBe(false);
		type('2');
		window.dispatchEvent(new Event('pagehide'));
		expect(saved()).toEqual([[BODY, '- a12\n- new\n- b\n- c']]);
		key('Escape');
		key('Escape');
		flushSync();
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe(OWED);
	});

	it('keeps an abandoned unbound session’s stored typing, as one undo step', async () => {
		await owing();
		pane().cur = 0;
		app.enterInsert('A');
		await settled();
		type('1');
		window.dispatchEvent(new Event('pagehide'));
		app.exitEditor(null);
		expect(body()).toBe('- a1\n- new\n- b\n- c');
		reader('u');
		flushSync();
		expect(body()).toBe(OWED);
	});

	it('keeps a dd out of the doc, and the doc gets the save’s line once', async () => {
		const state = await owing();
		dd(3);
		expect(text()).toBe(BODY);
		expect(saved()).toEqual([[BODY, '- a\n- new\n- b']]);
		const save = Object.values(storedSaves()).find((s) => s.note === id)!;
		const first = save.updates.map(unb64);
		const rest = offlineEdit(state, first, OWED, save.body)!;
		for (const u of [...first, rest]) Y.applyUpdate(live!.content.doc!, u);
		expect(text()).toBe('- a\n- new\n- b');
	});

	it('keeps a line another page wrote into the doc through a dd', async () => {
		await owing();
		const ydoc = live!.content.doc!;
		const peer = new Y.Doc();
		Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
		peer.getText('content').insert(BODY.length, '\n- peer');
		const socket = made.providers.findLast((p) => p.roomname === id)!;
		Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc)), socket);
		await coalesce();
		dd(0);
		expect(text()).toBe(BODY + '\n- peer');
	});

	it('walks the line tree on u, and leaves the doc alone', async () => {
		await owing();
		dd(3);
		reader('u');
		flushSync();
		await coalesce();
		expect(body()).toBe(OWED);
		expect(text()).toBe(BODY);
		expect(saved()).toEqual([[BODY, OWED]]);
	});

	it('stores an unbound session’s typing each second and at pagehide, and once at Esc', async () => {
		await owing();
		pane().cur = 0;
		app.enterInsert('A');
		await settled();
		expect(app.insert?.on === 'note' && app.insert.bound).toBeFalsy();
		type('1');
		await new Promise((r) => setTimeout(r, 1100));
		expect(saved()).toEqual([[BODY, '- a1\n- new\n- b\n- c']]);
		type('2');
		window.dispatchEvent(new Event('pagehide'));
		expect(saved()).toEqual([[BODY, '- a12\n- new\n- b\n- c']]);
		type('3');
		key('Escape');
		key('Escape');
		flushSync();
		expect(saved()).toEqual([[BODY, '- a123\n- new\n- b\n- c']]);
		expect(text()).toBe(BODY);
	});

	it('stores the starting text at Esc when the typing was taken back after a store', async () => {
		await owing();
		pane().cur = 0;
		app.enterInsert('A');
		await settled();
		type('1');
		window.dispatchEvent(new Event('pagehide'));
		expect(saved()).toEqual([[BODY, '- a1\n- new\n- b\n- c']]);
		view().dispatch({ changes: { from: 3, to: 4 } });
		key('Escape');
		key('Escape');
		flushSync();
		expect(saved()).toEqual([[BODY, OWED]]);
	});

	it('keeps an empty note and its save when the pane closes before the save lands', async () => {
		await owing('typed', '');
		const discard = vi.spyOn(notes, 'discard').mockResolvedValue(true);
		app.closePane();
		expect(discard).not.toHaveBeenCalled();
		expect(saved()).toEqual([['', 'typed']]);
	});

	describe('once the save lands, the early edits', () => {
		const redo = () =>
			handleKeydown(
				new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true })
			);
		const walk = async (dir: 'u' | 'r') => {
			if (dir === 'u') reader('u');
			else redo();
			flushSync();
			await coalesce();
		};

		async function cold(base = BODY) {
			const state = await open(undefined, base, true);
			live = acquireDoc(id);
			return state;
		}

		async function session(cur: number, how: 'A' | 'o', typed: string) {
			pane().cur = cur;
			app.enterInsert(how);
			await settled();
			type(typed);
			window.dispatchEvent(new Event('pagehide'));
		}

		function esc() {
			key('Escape');
			key('Escape');
			flushSync();
		}

		it('are one step: u takes back a dd and keeps a peer’s later line, Ctrl-r redoes it', async () => {
			const state = await cold();
			dd(1);
			build(state);
			const server = new Y.Doc();
			Y.applyUpdate(server, state);
			server.getText('content').insert(BODY.length, '\n- peer');
			sync(Y.encodeStateAsUpdate(server));
			await coalesce();
			expect(text()).toBe('- a\n- c\n- peer');
			await walk('u');
			expect(text()).toBe(BODY + '\n- peer');
			await walk('r');
			expect(text()).toBe('- a\n- c\n- peer');
			dd(0);
			await walk('u');
			expect(text()).toBe('- a\n- c\n- peer');
		});

		it('take a session opened before the doc was ready as one step, landed in pieces', async () => {
			const state = await cold();
			await session(0, 'A', '1');
			build(state);
			sync(state);
			type('2');
			window.dispatchEvent(new Event('pagehide'));
			build(state);
			const save = Object.values(storedSaves()).find((s) => s.note === id)!;
			applyUpdates(id, save.updates.map(unb64), { own: true, names: [] });
			esc();
			expect(live!.writable).toBe(true);
			expect(text()).toBe('- a12\n- b\n- c');
			await walk('u');
			expect(text()).toBe(BODY);
			await walk('r');
			expect(text()).toBe('- a12\n- b\n- c');
		});

		it('take a dd and the session after it as one step', async () => {
			const state = await cold();
			dd(1);
			await session(0, 'A', '1');
			build(state);
			sync(state);
			esc();
			expect(text()).toBe('- a1\n- c');
			await walk('u');
			expect(text()).toBe(BODY);
		});

		it('stay out of the history when there are four of them', async () => {
			const state = await cold('- a\n- b\n- c\n- d\n- e');
			for (let i = 0; i < 4; i++) dd(0);
			build(state);
			sync(state);
			expect(text()).toBe('- e');
			await walk('u');
			expect(text()).toBe('- e');
		});

		it("don't add a step for a save another page wrote", async () => {
			const state = await owing();
			sync(state);
			expect(text()).toBe(OWED);
			await walk('u');
			expect(text()).toBe(OWED);
		});

		it("don't add a step when another page applied this page’s save first", async () => {
			const state = await cold();
			dd(1);
			build(state);
			const save = Object.values(storedSaves()).find((s) => s.note === id)!;
			const socket = made.providers.findLast((p) => p.roomname === id)!;
			Y.applyUpdate(live!.content.doc!, state, socket);
			for (const u of save.updates.map(unb64)) Y.applyUpdate(live!.content.doc!, u, socket);
			sync(state);
			await coalesce();
			expect(text()).toBe('- a\n- c');
			await walk('u');
			expect(text()).toBe('- a\n- c');
			expect(body()).toBe('- a\n- c');
		});

		it("don't add a step for a save another page wrote, though this page extended it", async () => {
			const state = await owing();
			dd(3);
			build(state);
			sync(state);
			expect(text()).toBe('- a\n- new\n- b');
			await walk('u');
			expect(text()).toBe('- a\n- new\n- b');
		});

		it('stay out of the history when they pass three while the save lands in pieces', async () => {
			const state = await cold('- a\n- b\n- c\n- d\n- e');
			dd(0);
			build(state);
			dd(0);
			sync(state);
			dd(0);
			dd(0);
			build(state);
			const save = Object.values(storedSaves()).find((s) => s.note === id)!;
			applyUpdates(id, save.updates.map(unb64), { own: true, names: [] });
			expect(text()).toBe('- e');
			await walk('u');
			expect(text()).toBe('- e');
		});

		it('are one step beside an open session that has changed nothing', async () => {
			const state = await cold('- a\n- b\n- c\n- d\n- e');
			dd(0);
			dd(0);
			dd(0);
			build(state);
			pane().cur = 0;
			app.enterInsert('i');
			await settled();
			sync(state);
			esc();
			expect(text()).toBe('- d\n- e');
			await walk('u');
			expect(text()).toBe('- a\n- b\n- c\n- d\n- e');
		});

		it("don't make a step when they were taken back before the save landed", async () => {
			const state = await cold();
			dd(1);
			build(state);
			await walk('u');
			build(state);
			sync(state);
			expect(text()).toBe(BODY);
			expect(live!.history.canUndo).toBe(false);
		});

		it("don't take a second look when their applied save is applied again", async () => {
			const state = await cold();
			dd(1);
			build(state);
			sync(state);
			const error = vi.spyOn(console, 'error');
			pane().cur = 0;
			app.enterInsert('A');
			await settled();
			const save = Object.values(storedSaves()).find((s) => s.note === id)!;
			applyUpdates(id, save.updates.map(unb64), { own: true, names: [] });
			esc();
			expect(error).not.toHaveBeenCalled();
		});

		it('keep their cursor when a command frees the doc mid-write', async () => {
			const state = await cold('- a\n- [ ] b\n- c');
			await session(0, 'o', 'x');
			esc();
			build(state);
			pane().cur = 2;
			reader('x');
			flushSync();
			sync(state);
			reader('x');
			flushSync();
			await coalesce();
			expect(live!.writable).toBe(true);
			pane().cur = 3;
			await walk('u');
			expect(text()).toBe('- a\n- [ ] b\n- c');
			expect(pane().cur).toBe(0);
		});

		it('leave the cursor, after u, on the line it was on before the first of them', async () => {
			const state = await cold();
			await session(0, 'o', 'x');
			esc();
			build(state);
			sync(state);
			expect(text()).toBe('- a\n- x\n- b\n- c');
			pane().cur = 3;
			await walk('u');
			expect(text()).toBe(BODY);
			expect(pane().cur).toBe(0);
		});
	});
});
