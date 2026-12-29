import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { applyEdits, editsOnto } from '$lib/notes/diff';
import { lineStart } from '$lib/notes/edit';
import { NoteHistory } from '$lib/notes/history';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import NotePane from './NotePane.svelte';

const chunk = vi.hoisted(() => {
	const c = {
		gate: Promise.resolve(),
		land: () => {},
		fail: () => {},
		hold() {
			c.gate = new Promise<void>((resolve, reject) => {
				c.land = resolve;
				c.fail = () => reject(new Error('chunk gone'));
			});
		}
	};
	return c;
});

vi.mock('$lib/app/editor-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/app/editor-chunk')>()),
	loadBlockEditor: () => chunk.gate.then(() => import('$lib/app/block-editor')),
	loadParaEditor: () => chunk.gate.then(() => import('$lib/app/para-editor'))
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
	docEmpty: () => true,
	writeTyping: () => true,
	commitTitle: () => true,
	noteHistory: () => synced.doc?.history ?? null,
	spliceBody: (_id: string, body: string, from?: string) => {
		const t = synced.doc?.text;
		if (!t) return false;
		applyEdits(t, editsOnto(t.toString(), body, from));
		return true;
	}
}));

const BODY = 'first para\n\n- a\n- b';

const NOTE: Note = {
	id: 'n1',
	title: 'block early keys fixture',
	body: BODY,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId(pane().id)!.body;
const buffer = () => app.insert!.buffer!();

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

function edit(line: number, caret: number) {
	app.editBlock(pane(), line, caret);
	flushSync();
}

async function land() {
	chunk.land();
	await vi.waitUntil(() => host.querySelector('.blk .cm-content, .blk.kp'));
	flushSync();
}

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	app.mode = 'reader';
	chunk.hold();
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

describe('keys typed before the block editor loads', () => {
	it('go into a field as tall as the clicked block, so the next block does not move', async () => {
		open(BODY);
		const p = host.querySelector<HTMLElement>('.body > p:not(.kp-probe)')!;
		const next = () => host.querySelector('.body li')!.getBoundingClientRect().top;
		const top = next();
		const r = p.getBoundingClientRect();
		p.dispatchEvent(
			new MouseEvent('click', { bubbles: true, clientX: r.left + 10, clientY: r.top + 5 })
		);
		flushSync();
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(0);
		expect(document.activeElement?.tagName).toBe('TEXTAREA');
		expect(next()).toBeCloseTo(top, 0);
	});

	it('stay in typing order across a second click on the block', async () => {
		open(BODY);
		await userEvent.click(host.querySelector('.body > p:not(.kp-probe)')!, {
			position: { x: 2, y: 2 }
		});
		await userEvent.keyboard(' one');
		await userEvent.click(host.querySelector('.blk textarea')!, { position: { x: 2, y: 2 } });
		await userEvent.keyboard(' two');
		await land();
		expect(buffer()).toContain(' one two');
	});

	it('go in at the caret, and typing goes on after them', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' new');
		await land();
		expect(buffer()).toBe('first new para\n\n- a\n- b');
		await userEvent.keyboard('!');
		expect(buffer()).toBe('first new! para\n\n- a\n- b');
	});

	it('go in at the caret of the justified paragraph editor', async () => {
		prefs.set('justify', 'kp');
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' new');
		await land();
		expect(host.querySelector('.blk.kp')).not.toBeNull();
		expect(buffer()).toBe('first new para\n\n- a\n- b');
		await userEvent.keyboard('!');
		expect(buffer()).toBe('first new! para\n\n- a\n- b');
	});

	it('go in after a list item’s marker', async () => {
		open(BODY);
		edit(2, lineStart(BODY, 2));
		await userEvent.keyboard('x');
		await land();
		expect(buffer()).toBe('first para\n\n- xa\n- b');
	});

	it('go in a blank line apart below the last block', async () => {
		open('first para');
		app.appendBlock(pane());
		flushSync();
		await userEvent.keyboard('new');
		await land();
		expect(buffer()).toBe('first para\n\nnew');
	});

	it('reach a doc the editor binds to', async () => {
		open(BODY, true);
		edit(0, 'first'.length);
		await userEvent.keyboard(' bound');
		await land();
		expect(synced.doc!.text.toString()).toBe('first bound para\n\n- a\n- b');
	});

	it('reach a new note’s body after Enter in its title', async () => {
		notes.all = [];
		app.panes = [];
		app.newNote();
		comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
		flushSync();
		await userEvent.keyboard('moss{Enter}first words');
		await land();
		expect(buffer()).toBe('first words');
	});

	it('stay in the field across a Tab', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard('a{Tab}b');
		await land();
		expect(buffer()).toBe('firstab para\n\n- a\n- b');
	});

	it('are kept by an Escape', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept{Escape}');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first kept para\n\n- a\n- b');
	});

	it('are kept after the marker when the session ends', async () => {
		open(BODY);
		edit(2, lineStart(BODY, 2));
		await userEvent.keyboard('x{Escape}');
		flushSync();
		expect(body()).toBe('first para\n\n- xa\n- b');
	});

	it('are kept a blank line apart below the last block when the session ends', async () => {
		open('first para');
		app.appendBlock(pane());
		flushSync();
		await userEvent.keyboard('new{Escape}');
		flushSync();
		expect(body()).toBe('first para\n\nnew');
	});

	it('are kept when another pane takes the focus', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept');
		app.setFocus(1);
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first kept para\n\n- a\n- b');
	});

	it('are kept when a click on another block ends the session, and the next keys go there', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept{Enter}more');
		// a mousedown elsewhere blurs the field before its click opens the block
		(document.activeElement as HTMLElement).blur();
		flushSync();
		const kept = 'first kept\nmore para\n\n- a\n- b';
		expect(app.mode).toBe('reader');
		expect(body()).toBe(kept);
		edit(4, kept.length);
		await userEvent.keyboard('c');
		await land();
		expect(buffer()).toBe(`${kept}c`);
	});

	it('are kept when the focus leaves the field', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept');
		const other = document.body.appendChild(document.createElement('input'));
		other.focus();
		flushSync();
		other.remove();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first kept para\n\n- a\n- b');
	});

	it('are kept when the page goes away', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept');
		window.dispatchEvent(new PageTransitionEvent('pagehide'));
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first kept para\n\n- a\n- b');
	});

	it('leave the open editor’s session alone when the page goes away', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' a');
		await land();
		await userEvent.keyboard('b');
		window.dispatchEvent(new PageTransitionEvent('pagehide'));
		flushSync();
		expect(app.mode).toBe('insert');
		expect(buffer()).toBe('first ab para\n\n- a\n- b');
	});

	it('break a list item’s line with a space, before the editor mounts or after', async () => {
		open(BODY);
		edit(2, lineStart(BODY, 2));
		await userEvent.keyboard('x{Enter}y{Escape}');
		flushSync();
		expect(body()).toBe('first para\n\n- x ya\n- b');
		edit(3, lineStart(body(), 3));
		await userEvent.keyboard('v{Enter}w');
		await land();
		expect(buffer()).toBe('first para\n\n- x ya\n- v wb');
	});

	it('are kept when the chunk fails to load', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept');
		chunk.fail();
		await vi.waitUntil(() => app.mode === 'reader');
		expect(body()).toBe('first kept para\n\n- a\n- b');
	});

	it('are kept when a peer’s edit during the load ends the session', async () => {
		open(BODY, true);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept');
		synced.doc!.text.insert(BODY.length, '!');
		chunk.land();
		await vi.waitUntil(() => app.mode === 'reader');
		expect(synced.doc!.text.toString()).toBe('first kept para\n\n- a\n- b!');
	});
});

describe('an overlay chord with Vim keys off', () => {
	beforeEach(() => window.addEventListener('keydown', handleKeydown));
	afterEach(() => {
		window.removeEventListener('keydown', handleKeydown);
		app.overlay = null;
	});

	it('keeps the keys typed before the block editor loads, and opens the palette', async () => {
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' kept{Meta>}k{/Meta}');
		flushSync();
		expect(app.overlay).toBe('palette');
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first kept para\n\n- a\n- b');
	});

	it('keeps the keys typed in the justified paragraph editor, and opens the settings', async () => {
		prefs.set('justify', 'kp');
		open(BODY);
		edit(0, 'first'.length);
		await userEvent.keyboard(' new');
		await land();
		await userEvent.keyboard('!{Meta>},{/Meta}');
		flushSync();
		expect(app.overlay).toBe('settings');
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first new! para\n\n- a\n- b');
	});
});
