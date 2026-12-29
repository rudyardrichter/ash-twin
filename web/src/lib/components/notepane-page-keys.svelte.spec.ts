import { EditorView } from '@codemirror/view';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { blockBounds } from '$lib/notes/edit';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import NotePane from './NotePane.svelte';

// a mounted pane opens a socket for its note; there is no server here
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	spliceBody: () => false
}));

const BODY = Array.from({ length: 40 }, (_, i) => `Block number ${i}.`).join('\n\n');

const NOTE: Note = {
	id: 'n1',
	title: 'page keys fixture',
	body: BODY,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const bodyEl = () => host.querySelector<HTMLElement>('.body')!;
const opened = () => (app.insert?.on === 'note' ? app.insert.block?.line : undefined);
const caret = () => app.insert?.caret;

function show() {
	if (comp) void unmount(comp);
	notes.all = [NOTE];
	app.panes = [{ type: 'note', id: NOTE.id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 360 } });
	flushSync();
}

const startOf = (line: number) => blockBounds(BODY, { line, lend: line }).from;

function editorEl(): Promise<HTMLElement> {
	const sel = prefs.justify === 'off' ? '.blk .cm-content' : '.blk[data-kp]';
	return vi.waitFor(() => {
		const el = host.querySelector<HTMLElement>(sel);
		if (!el) throw new Error('no editor yet');
		return el;
	});
}

function openBlock(n: number, offset = 0): Promise<HTMLElement> {
	app.editBlock(pane(), n * 2, startOf(n * 2) + offset);
	flushSync();
	return editorEl();
}

/** Presses `name` and waits until a block other than the one at `from` is open. */
async function page(el: HTMLElement, name: string, from = opened()) {
	el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
	await vi.waitFor(() => {
		if (opened() === from || opened() === undefined) throw new Error('no block opened yet');
	});
	await tick();
	flushSync();
}

function caretPoint(): { x: number; y: number } {
	const r = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
	return { x: r.left, y: (r.top + r.bottom) / 2 };
}

const hostBox = () => host.querySelector('.blk')!.getBoundingClientRect();

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.surface = null;
	host = document.createElement('div');
	host.style.cssText = 'width: 360px; height: 700px; display: flex; flex-direction: column';
	document.body.append(host);
	show();
});

afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	prefs.set('justify', 'off');
});

describe('PageDown and PageUp in an open block', () => {
	it('is a note taller than its pane', () => {
		expect(bodyEl().scrollHeight).toBeGreaterThan(bodyEl().clientHeight * 3);
	});

	it('PageDown scrolls 90% of the pane at once and opens the character under the caret', async () => {
		const el = await openBlock(1, 3);
		const top = bodyEl().scrollTop;
		const at = caretPoint();
		bodyEl().style.scrollBehavior = 'smooth';
		await page(el, 'PageDown');
		expect(bodyEl().scrollTop - top).toBeCloseTo(bodyEl().clientHeight * 0.9, -1);
		expect(opened()).toBeGreaterThan(2);
		const r = hostBox();
		expect(at.y).toBeGreaterThanOrEqual(r.top);
		expect(at.y).toBeLessThanOrEqual(r.bottom);
		expect(caret()! - startOf(opened()!)).toBe(3);
	});

	it('PageUp scrolls 90% of the pane up and opens the character under the caret', async () => {
		const el = await openBlock(39, 3);
		bodyEl().scrollTop = bodyEl().scrollHeight;
		const top = bodyEl().scrollTop;
		const at = caretPoint();
		await page(el, 'PageUp');
		expect(top - bodyEl().scrollTop).toBeCloseTo(bodyEl().clientHeight * 0.9, -1);
		expect(opened()).toBeLessThan(78);
		const r = hostBox();
		expect(at.y).toBeGreaterThanOrEqual(r.top);
		expect(at.y).toBeLessThanOrEqual(r.bottom);
		expect(caret()! - startOf(opened()!)).toBe(3);
	});

	it('ends the session first, so the typed text is in the body', async () => {
		const el = await openBlock(1, 3);
		const view = EditorView.findFromDOM(el)!;
		view.dispatch({ changes: { from: view.state.selection.main.head, insert: 'X' } });
		await page(el, 'PageDown');
		expect(notes.byId(NOTE.id)!.body).toBe(BODY.replace('Block number 1.', 'BloXck number 1.'));
	});

	it('PageDown with no room below opens the last block at the end of its text', async () => {
		const el = await openBlock(38);
		bodyEl().scrollTop = bodyEl().scrollHeight;
		await page(el, 'PageDown');
		expect(opened()).toBe(78);
		expect(caret()).toBe(BODY.length);
	});

	it('PageUp with no room above opens the first block at its start', async () => {
		const el = await openBlock(2, 4);
		bodyEl().scrollTop = 0;
		await page(el, 'PageUp');
		expect(opened()).toBe(0);
		expect(caret()).toBe(0);
	});

	it('from a new block with no text, removes that block first', async () => {
		app.appendBlock(pane(), startOf(2) + 'Block number 1.'.length);
		flushSync();
		expect(app.insert?.on === 'note' && app.insert.block?.blank).toBe(true);
		const el = await editorEl();
		await page(el, 'PageDown', -1);
		expect(notes.byId(NOTE.id)!.body).toBe(BODY);
		expect(app.insert?.on === 'note' && app.insert.block?.blank).toBeFalsy();
		expect(opened()! % 2).toBe(0);
		expect(opened()).toBeGreaterThan(2);
	});

	it('works the same in the paragraph editor', async () => {
		prefs.set('justify', 'kp');
		show();
		const el = await openBlock(1, 3);
		const top = bodyEl().scrollTop;
		const at = caretPoint();
		await page(el, 'PageDown');
		expect(bodyEl().scrollTop - top).toBeCloseTo(bodyEl().clientHeight * 0.9, -1);
		expect(opened()).toBeGreaterThan(2);
		const r = hostBox();
		expect(at.y).toBeGreaterThanOrEqual(r.top);
		expect(at.y).toBeLessThanOrEqual(r.bottom);
		expect(caret()! - startOf(opened()!)).toBe(3);
	});

	it('in the paragraph editor, PageUp with no room above opens the first block', async () => {
		prefs.set('justify', 'kp');
		show();
		const el = await openBlock(2, 4);
		bodyEl().scrollTop = 0;
		await page(el, 'PageUp');
		expect(opened()).toBe(0);
		expect(caret()).toBe(0);
	});

	it('Shift+PageDown is left to the editor', async () => {
		const el = await openBlock(1);
		const view = EditorView.findFromDOM(el)!;
		const ev = new KeyboardEvent('keydown', {
			key: 'PageDown',
			shiftKey: true,
			bubbles: true,
			cancelable: true
		});
		el.dispatchEvent(ev);
		await tick();
		expect(view.dom.isConnected).toBe(true);
		expect(opened()).toBe(2);
	});
});
