import { EditorView } from '@codemirror/view';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import { IndexeddbPersistence } from 'y-indexeddb';
import { messageSync, type WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { loadEditor } from '$lib/app/editor-chunk';
import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { acquireDoc, docSynced, type NoteDoc, type NoteDocHandle } from '$lib/notes/docs-chunk';
import { CONTENT, META } from '$lib/notes/docs.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import NotePane from './NotePane.svelte';

function must<T>(x: T | null | undefined, what: string): T {
	if (x === null || x === undefined) throw new Error(`no ${what}`);
	return x;
}

/** A second replica of the note, caught up on ours before each edit. Each
    edit reaches ours as an update frame through the provider, as a peer's
    does from the socket, and resolves at the next task. `meanwhile` runs
    after the catch-up, so what it types is concurrent with the peer's edit. */
export function peerOf(provider: WebsocketProvider) {
	const ydoc = new Y.Doc();
	const send = async (edit: () => void, meanwhile?: () => void) => {
		Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(provider.doc, Y.encodeStateVector(ydoc)));
		const before = Y.encodeStateVector(provider.doc);
		meanwhile?.();
		edit();
		const frame = encoding.createEncoder();
		encoding.writeVarUint(frame, messageSync);
		syncProtocol.writeUpdate(frame, Y.encodeStateAsUpdate(ydoc, before));
		const decoder = decoding.createDecoder(encoding.toUint8Array(frame));
		decoding.readVarUint(decoder);
		const reply = encoding.createEncoder();
		must(provider.messageHandlers[messageSync], 'sync handler')(
			reply,
			decoder,
			provider,
			true,
			messageSync
		);
		await new Promise((r) => setTimeout(r, 0));
		flushSync();
	};
	return {
		type: (at: number, s: string) => send(() => ydoc.getText(CONTENT).insert(at, s)),
		cut: (at: number, n: number, meanwhile?: () => void) =>
			send(() => ydoc.getText(CONTENT).delete(at, n), meanwhile),
		tag: (tags: string[]) => send(() => ydoc.getMap(META).set('tags', tags)),
		leave: () => ydoc.destroy()
	};
}

export let host: HTMLElement;
export let doc: NoteDoc;
export let peer: ReturnType<typeof peerOf>;
let comp: ReturnType<typeof mount> | null = null;
let handle: NoteDocHandle | null = null;
let left: (() => void) | null = null;
let providers: WebsocketProvider[] = [];
let id = '';
let n = 0;

export const pane = () => app.panes[0] as NotePaneState;
export const body = () => must(notes.byId(id), 'note').body;
export const tags = () => must(notes.byId(id), 'note').tags;
export const text = () => doc.content.toString();
export const view = () =>
	must(EditorView.findFromDOM(must(host.querySelector('.cm-editor'), 'editor')), 'view');
const keyTarget = () =>
	must(host.querySelector('.cm-content') ?? host.querySelector('.blk'), 'editor');
export const key = (name: string, mods: { shift?: boolean } = {}) =>
	keyTarget().dispatchEvent(
		new KeyboardEvent('keydown', {
			key: name,
			shiftKey: mods.shift ?? false,
			bubbles: true,
			cancelable: true
		})
	);
export const type = (s: string) =>
	view().dispatch(view().state.replaceSelection(s), { userEvent: 'input.type' });
export const reader = (keys: string) => {
	for (const k of keys)
		handleKeydown(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
	flushSync();
};
/** Longer than SYNC_COALESCE_MS in docs.svelte.ts. */
export const coalesce = () => new Promise((r) => setTimeout(r, 120));

export const paragraphs = (n: number, word = 'Para') =>
	Array.from({ length: n }, (_, i) => `${word} ${i}.`).join('\n\n');

export async function settled() {
	flushSync();
	await loadEditor();
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

/** With `height`, the pane's body is a scroller of about that height. */
export async function open(start: string, tagList: string[] = [], opts: { height?: number } = {}) {
	id = `lag-${Date.now()}-${n++}`;
	const seed = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, seed);
	await idb.whenSynced;
	seed.getText(CONTENT).insert(0, start);
	if (tagList.length) seed.getMap(META).set('tags', tagList);
	await idb.destroy();
	seed.destroy();
	const note: Note = {
		id,
		title: id,
		body: start,
		tags: tagList,
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};
	if (opts.height !== undefined)
		Object.assign(host.style, {
			display: 'flex',
			flexDirection: 'column',
			height: `${opts.height}px`,
			overflow: 'hidden'
		});
	notes.all = [note];
	app.panes = [{ type: 'note', id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
	flushSync();
	await vi.waitFor(() => expect(docSynced(id)).toBe(true));
	handle = acquireDoc(id);
	doc = await handle.whenReady;
	await coalesce();
	const ours = must(
		providers.find((p) => p.doc === doc.content.doc),
		'provider'
	);
	peer = peerOf(ours);
	left = peer.leave;
}

export async function holds(expected: string) {
	expect(text()).toBe(expected);
	await coalesce();
	expect(body()).toBe(expected);
}

/** `made` is the list that the spec file's mock of `y-websocket` fills. */
export function useDocHarness(made: { providers: WebsocketProvider[] }) {
	providers = made.providers;
	beforeEach(() => {
		prefs.set('vim', 'on');
		if (app.mode !== 'reader') app.exitEditor(null);
		app.surface = null;
		host = document.createElement('div');
		document.body.append(host);
	});
	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		app.surface = null;
		left?.();
		left = null;
		handle?.release();
		handle = null;
		if (comp) void unmount(comp);
		comp = null;
		host.remove();
		notes.all = [];
	});
}
