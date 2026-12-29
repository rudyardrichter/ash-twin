import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import { handleKeydown } from '../keys';
import { prefs } from '../prefs.svelte';
import { app, type NotePaneState } from '../state.svelte';

const NOTE: Note = {
	id: 'n1',
	title: 'line menu fixture',
	body: '- [ ] a\n- b\n- c',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

const realUpdate = notes.update;
const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const menu = () => app.lineMenu!;
const ids = () => menu().items.map((it) => it.id);
const open = (from: number, to: number) => app.openLineMenu(pane(), from, to, 10, 10);
const pick = (id: string) => menu().activate(ids().indexOf(id as never));

function press(key: string) {
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	el.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
}

describe.each(['off', 'on'] as const)('line menu, vim %s', (vim) => {
	let clip: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		prefs.set('vim', vim);
		notes.all = [NOTE];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		// With no server, a body save fails during a later test, and `Saves` logs the error there.
		saves.drain = () => Promise.resolve();
		app.mode = 'reader';
		app.surface = null;
		app.register = null;
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n1', cur: 0, closed: [] }
		];
		app.focus = 1;
		clip = vi.fn(async () => {});
		vi.stubGlobal('navigator', { clipboard: { writeText: clip } });
	});
	afterEach(() => {
		notes.update = realUpdate;
		vi.unstubAllGlobals();
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
	});

	it('focuses the pane it opened on', () => {
		open(1, 1);
		expect(app.focus).toBe(0);
	});

	it('offers make-into-note on one line only, and paste only with a register', () => {
		open(1, 1);
		expect(ids()).toEqual(['done', 'promote', 'copy', 'cut', 'close']);
		menu().close();
		app.register = ['- z'];
		open(0, 2);
		expect(ids()).toEqual(['done', 'copy', 'cut', 'below', 'above', 'close']);
	});

	it('toggles every line in the range as one undo unit', () => {
		open(0, 1);
		pick('done');
		expect(body()).toBe('- [x] a\n- ~~b~~\n- c');
		expect(app.lineMenu).toBeNull();
		app.undoAtCursor();
		expect(body()).toBe(NOTE.body);
	});

	it('ends a mixed range uniform, in the direction of its first line', () => {
		notes.all = [{ ...NOTE, body: '- [ ] a\n- [x] b\n- ~~c~~\n- d' }];
		open(0, 3);
		pick('done');
		expect(body()).toBe('- [x] a\n- [x] b\n- ~~c~~\n- ~~d~~');
		open(1, 2);
		pick('done');
		expect(body()).toBe('- [x] a\n- [ ] b\n- c\n- ~~d~~');
	});

	it('follows its lines through an edit that lands while it is open', () => {
		open(1, 2);
		app.applyDocBody('n1', '- new\n' + NOTE.body, 'edit');
		pick('cut');
		expect(body()).toBe('- new\n- [ ] a');
	});

	it('does nothing once an edit that resizes around its line rewrites it', () => {
		open(1, 1);
		app.applyDocBody('n1', '- [ ] a\n- z\n- c\n- d', 'edit');
		pick('cut');
		expect(body()).toBe('- [ ] a\n- z\n- c\n- d');
	});

	it('does nothing once its lines are gone', () => {
		open(1, 2);
		app.applyDocBody('n1', '- [ ] a', 'edit');
		pick('cut');
		expect(body()).toBe('- [ ] a');
		expect(clip).not.toHaveBeenCalled();
	});

	it('offers make-into-note in an encrypted note', () => {
		notes.all = [{ ...NOTE, private: true, encrypted: true }];
		open(1, 1);
		expect(ids()).toContain('promote');
	});

	it('offers no make-into-note for a line no title can take', () => {
		notes.all = [{ ...NOTE, body: '- a | b' }];
		open(0, 0);
		expect(ids()).not.toContain('promote');
	});

	it("closes when its pane doesn't take focus any more", () => {
		open(0, 0);
		app.setFocus(1);
		expect(app.lineMenu).toBeNull();
	});

	it('cuts the range into the register and the clipboard', () => {
		open(1, 2);
		pick('cut');
		expect(body()).toBe('- [ ] a');
		expect(app.register).toEqual(['- b', '- c']);
		expect(clip).toHaveBeenCalledWith('- b\n- c');
	});

	it('copies, then pastes below the last line and above the first', () => {
		open(0, 0);
		pick('copy');
		expect(body()).toBe(NOTE.body);
		open(1, 2);
		pick('below');
		expect(body()).toBe('- [ ] a\n- b\n- c\n- [ ] a');
		open(1, 2);
		pick('above');
		expect(body()).toBe('- [ ] a\n- [ ] a\n- b\n- c\n- [ ] a');
	});

	it('pastes below a line directly, not past the blank line under it', () => {
		notes.all = [{ ...NOTE, body: 'head\n\n- ~~[[a]]~~\n\ntail' }];
		app.register = ['- [ ] second'];
		open(2, 2);
		pick('below');
		expect(body()).toBe('head\n\n- ~~[[a]]~~\n- [ ] second\n\ntail');
	});

	it('makes the line into a note and links it', async () => {
		const create = vi
			.spyOn(notes, 'create')
			.mockResolvedValue({ ...NOTE, id: 'n2', title: 'b', body: 'b' });
		open(1, 1);
		pick('promote');
		expect(body()).toBe('- [ ] a\n- [[b]]\n- c');
		expect(create).toHaveBeenCalledWith({ title: 'b' });
		await vi.waitFor(() =>
			expect(app.panes.some((p) => p.type === 'note' && p.id === 'n2')).toBe(true)
		);
		create.mockRestore();
	});

	it('closes its pane and every pane right of it', () => {
		app.focus = 0;
		open(0, 0);
		pick('close');
		expect(app.panes).toEqual([]);
	});

	it('walks with j/k, runs the row on Enter, and closes on Escape', () => {
		open(0, 0);
		press('j');
		press('k');
		press('j');
		expect(menu().cur).toBe(1);
		press('Escape');
		expect(app.lineMenu).toBeNull();
		expect(body()).toBe(NOTE.body);
		open(1, 1);
		press('Enter');
		expect(body()).toBe('- [ ] a\n- ~~b~~\n- c');
	});

	it('on a selection, has copy first, with no key, and runs the copy of the selection', () => {
		const exec = vi.spyOn(document, 'execCommand').mockReturnValue(true);
		app.openLineMenu(pane(), 0, 1, 10, 10, true);
		expect(menu().items[0]).toEqual({ id: 'selection', label: 'copy' });
		pick('selection');
		expect(app.lineMenu).toBeNull();
		expect(exec.mock.calls).toEqual([['copy']]);
		expect(clip).not.toHaveBeenCalled();
		expect(body()).toBe(NOTE.body);
		expect(app.register).toBeNull();
		exec.mockRestore();
	});
});
