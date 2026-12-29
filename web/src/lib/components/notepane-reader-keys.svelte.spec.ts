import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { loadBlockEditor } from '$lib/app/editor-chunk';
import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import NotePane from './NotePane.svelte';

// a mounted pane opens a socket for its note; there is no server here
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	spliceBody: () => false
}));

const LONG = Array.from(
	{ length: 40 },
	(_, i) => `Paragraph ${i} of a note long enough to scroll.`
);

const NOTE: Note = {
	id: 'n1',
	title: 'reader keys fixture',
	body: LONG.join('\n\n'),
	tags: ['alpha'],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const bodyEl = () => host.querySelector<HTMLElement>('.body')!;
const body = () => notes.byId('n1')!.body;
const opened = () => (app.insert?.on === 'note' ? app.insert.block?.line : undefined);

function open(note: Note) {
	if (comp) void unmount(comp);
	notes.all = [note];
	app.panes = [{ type: 'note', id: note.id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 600 } });
	flushSync();
}

async function settled() {
	flushSync();
	await loadBlockEditor();
	await vi.waitUntil(() => app.mode === 'reader' || host.querySelector('.blk .cm-content'));
	flushSync();
}

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.overlay = null;
	app.surface = null;
	host = document.createElement('div');
	host.className = 'pane focused';
	host.style.cssText = 'display: flex; flex-direction: column; width: 600px; height: 300px;';
	document.body.append(host);
	window.addEventListener('keydown', handleKeydown);
	open(NOTE);
});

afterEach(() => {
	window.removeEventListener('keydown', handleKeydown);
	if (app.mode !== 'reader') app.exitEditor(null);
	document.getSelection()?.removeAllRanges();
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('the keyboard with no click first', () => {
	it('has the focus in the body after mount, and PageDown scrolls it', async () => {
		expect(document.activeElement).toBe(bodyEl());
		expect(bodyEl().scrollTop).toBe(0);
		await userEvent.keyboard('{PageDown}');
		await vi.waitUntil(() => bodyEl().scrollTop > 0);
	});

	it('takes the focus back after a block closes', async () => {
		app.editBlock(pane(), 0, 0);
		await settled();
		expect(document.activeElement).not.toBe(bodyEl());
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(document.activeElement).toBe(bodyEl());
	});

	it('takes the focus from no other element', () => {
		const field = document.body.appendChild(document.createElement('input'));
		field.focus();
		open(NOTE);
		expect(document.activeElement).toBe(field);
		field.remove();
	});

	it('gives the body no tabindex with Vim keys on', () => {
		prefs.set('vim', 'on');
		open(NOTE);
		expect(bodyEl().hasAttribute('tabindex')).toBe(false);
	});
});

describe('select-all with no editor open', () => {
	it('selects the focused note from its first stop to its last, and no tag', async () => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		open({ ...NOTE, body: 'first words\n\n- an item\n\nlast words' });
		await userEvent.keyboard('{Control>}a{/Control}');
		const sel = document.getSelection()!;
		const stops = host.querySelectorAll('[data-stop]');
		expect(stops[0]!.contains(sel.anchorNode)).toBe(true);
		expect(sel.anchorOffset).toBe(0);
		expect(stops[stops.length - 1]!.contains(sel.focusNode)).toBe(true);
		const text = sel.toString();
		expect(text.startsWith('first words')).toBe(true);
		expect(text.trimEnd().endsWith('last words')).toBe(true);
		expect(text).not.toContain('alpha');
	});

	it('lets a click in the selected text open the clicked block', async () => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		await userEvent.keyboard('{Control>}a{/Control}');
		expect(document.getSelection()!.isCollapsed).toBe(false);
		await userEvent.click(host.querySelectorAll('[data-stop]')[2]!);
		await settled();
		expect(opened()).toBe(4);
	});

	it.each([
		['a drag that changes the selection', { pointerType: 'mouse' }, true],
		[
			'a Shift+click that leaves the selection as it was',
			{ pointerType: 'mouse', shiftKey: true },
			false
		],
		['a touch on the selected text', { pointerType: 'touch' }, false]
	])("doesn't open a block after %s", (_name, press, drags) => {
		const stops = host.querySelectorAll('[data-stop]');
		const select = (to: number) =>
			document.getSelection()!.setBaseAndExtent(stops[0]!, 0, stops[to]!, 1);
		select(3);
		stops[1]!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, ...press }));
		if (drags) select(2);
		stops[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		flushSync();
		expect(opened()).toBeUndefined();
	});

	it('takes Meta on a Mac', () => {
		const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform')!;
		Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
		try {
			const key = (init: KeyboardEventInit) =>
				new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true, ...init });
			const ctrl = key({ ctrlKey: true });
			bodyEl().dispatchEvent(ctrl);
			expect(ctrl.defaultPrevented).toBe(false);
			const meta = key({ metaKey: true });
			bodyEl().dispatchEvent(meta);
			expect(meta.defaultPrevented).toBe(true);
			expect(document.getSelection()!.toString()).toContain('Paragraph 39');
		} finally {
			delete (navigator as { platform?: string }).platform;
			Object.defineProperty(Navigator.prototype, 'platform', platform);
		}
	});

	it('is left to the browser with no stop', () => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		open({ ...NOTE, body: '' });
		const key = new KeyboardEvent('keydown', {
			key: 'a',
			ctrlKey: true,
			bubbles: true,
			cancelable: true
		});
		bodyEl().dispatchEvent(key);
		expect(key.defaultPrevented).toBe(false);
	});
});

describe('Enter with no editor open', () => {
	const content = () => host.querySelector<HTMLElement>('.blk .cm-content')!;
	const view = () => EditorView.findFromDOM(content())!;

	it('opens the first block at its start, and types nothing', async () => {
		await userEvent.keyboard('{Enter}');
		await settled();
		expect(opened()).toBe(0);
		expect(view().state.selection.main.head).toBe(0);
		await userEvent.keyboard('{Escape}');
		expect(body()).toBe(NOTE.body);
	});

	it('opens the block the last session closed, at the same caret', async () => {
		const line = 6;
		const start = NOTE.body.split('\n').slice(0, line).join('\n').length + 1;
		app.editBlock(pane(), line, start + 9);
		await settled();
		view().dispatch({ selection: { anchor: start + 12 } });
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(app.mode).toBe('reader');
		await userEvent.keyboard('{Enter}');
		await settled();
		expect(opened()).toBe(line);
		expect(view().state.selection.main.head).toBe(start + 12);
	});

	it('opens the same block after lines above it went', async () => {
		const line = 6;
		const start = NOTE.body.split('\n').slice(0, line).join('\n').length + 1;
		app.editBlock(pane(), line, start + 9);
		await settled();
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(pane().lastBlock).toEqual({ line, at: 9 });
		app.applyDocBody('n1', LONG.slice(1).join('\n\n'), 'edit');
		flushSync();
		expect(pane().lastBlock).toEqual({ line: line - 2, at: 9 });
		await userEvent.keyboard('{Enter}');
		await settled();
		expect(opened()).toBe(line - 2);
		expect(view().state.doc.lineAt(view().state.selection.main.head).text).toBe(LONG[3]);
	});

	it('opens the first block once the remembered line starts none', async () => {
		pane().lastBlock = { line: 1, at: 3 };
		await userEvent.keyboard('{Enter}');
		await settled();
		expect(opened()).toBe(0);
		expect(view().state.selection.main.head).toBe(0);
	});

	it('opens a new block in a note with no block', async () => {
		open({ ...NOTE, body: '' });
		await userEvent.keyboard('{Enter}');
		await settled();
		expect(app.mode).toBe('insert');
		expect(content()).not.toBeNull();
	});

	it('opens nothing on a focused link', () => {
		open({ ...NOTE, body: 'see [[elsewhere]]' });
		const link = host.querySelector<HTMLElement>('a.wikilink')!;
		link.focus();
		link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		expect(app.mode).toBe('reader');
	});

	it('keeps the repeats of the opening press out of the editor', async () => {
		await userEvent.keyboard('{Enter>}');
		await settled();
		const repeat = new KeyboardEvent('keydown', {
			key: 'Enter',
			repeat: true,
			bubbles: true,
			cancelable: true
		});
		content().dispatchEvent(repeat);
		expect(repeat.defaultPrevented).toBe(true);
		expect(opened()).toBe(0);
		expect(view().state.doc.toString()).toBe(NOTE.body);
		await userEvent.keyboard('{/Enter}');
	});
});
