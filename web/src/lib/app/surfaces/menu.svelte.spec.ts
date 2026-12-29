import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import { handleKeydown } from '../keys';
import { prefs } from '../prefs.svelte';
import { app } from '../state.svelte';
import { NoteMenu } from './menu.svelte';

// `m` is a vim binding, and vim defaults to off
prefs.set('vim', 'on');

const NOTE: Note = {
	id: 'n1',
	title: 'menu fixture',
	body: '# menu fixture\n\nbody **text**',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

/** The target must be an element. */
function press(key: string, init: KeyboardEventInit = {}) {
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	el.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...init }));
}

const menu = () => app.noteMenu!;
const labels = () => menu().items.map((it) => it.label);

describe('note menu', () => {
	beforeEach(() => {
		notes.all = [NOTE];
		app.mode = 'reader';
		app.overlay = null;
		app.grammar.clear();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
		app.surface = null;
		app.toggleNoteMenu();
	});
	afterEach(() => vi.restoreAllMocks());

	it('opens on rename, with delete last', () => {
		expect(labels()).toEqual([
			'rename',
			'copy link',
			'copy as markdown',
			'copy as rich text',
			'delete'
		]);
		expect(menu().cur).toBe(0);
	});

	it('j/k walk the items and stop at both ends', () => {
		press('j');
		expect(menu().cur).toBe(1);
		press('k');
		press('k');
		expect(menu().cur).toBe(0);
		for (let i = 0; i < 6; i++) press('j');
		expect(menu().cur).toBe(4);
	});

	it('rename closes the menu and opens the title field on the title', () => {
		press('Enter');
		expect(app.noteMenu).toBeNull();
		expect(app.panes[0]).toMatchObject({ given: 'menu fixture', focusTitle: true });
	});

	it('rename offers a draft’s label as its title', () => {
		notes.all = [{ ...NOTE, titled: false }];
		press('Enter');
		expect(app.panes[0]).toMatchObject({
			given: 'menu fixture',
			suggested: 'menu fixture',
			focusTitle: true
		});
	});

	it('copy link puts the page’s permalink on the clipboard and closes', () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		press('j');
		press('Enter');
		expect(write).toHaveBeenCalledWith(`${location.origin}/n/n1`);
		expect(app.noteMenu).toBeNull();
	});

	it('copy as markdown puts the body on the clipboard and closes', () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		press('j');
		press('j');
		press('Enter');
		expect(write).toHaveBeenCalledWith(NOTE.body);
		expect(app.noteMenu).toBeNull();
	});

	it('copy as rich text writes html with the markdown as its plain flavor', async () => {
		const write = vi.spyOn(navigator.clipboard, 'write').mockResolvedValue(undefined);
		for (let i = 0; i < 3; i++) press('j');
		press('Enter');
		expect(app.noteMenu).toBeNull();
		const item = write.mock.calls[0]![0][0]!;
		expect(await item.getType('text/html').then((b) => b.text())).toBe(
			'<div data-ashtwin><h1>menu fixture</h1>\n<p>body <strong>text</strong></p></div>'
		);
		expect(await item.getType('text/plain').then((b) => b.text())).toBe(NOTE.body);
	});

	it('delete arms on the first activation and fires on the second', async () => {
		const del = vi.spyOn(notes, 'delete').mockResolvedValue(undefined);
		// G isn't a menu key, and the menu consumes it
		press('G');
		expect(menu().cur).toBe(0);
		for (let i = 0; i < 4; i++) press('j');
		press('Enter');
		expect(labels()[4]).toBe('really delete?');
		expect(del).not.toHaveBeenCalled();
		press('Enter');
		expect(del).toHaveBeenCalledWith('n1');
		expect(app.noteMenu).toBeNull();
	});

	it('has no rename or delete on a page someone else owns', () => {
		notes.me = 'u-dev';
		try {
			notes.all = [{ ...NOTE, owner: 'u-mira' }];
			expect(labels()).toEqual(['copy link', 'copy as markdown', 'copy as rich text']);
			for (let i = 0; i < 5; i++) press('j');
			expect(menu().cur).toBe(2);
			notes.all = [{ ...NOTE, owner: 'u-dev' }];
			expect(labels()).toEqual([
				'rename',
				'copy link',
				'copy as markdown',
				'copy as rich text',
				'delete'
			]);
		} finally {
			notes.me = null;
		}
	});

	it('moving off an armed delete disarms it', () => {
		for (let i = 0; i < 4; i++) press('j');
		press('Enter');
		expect(menu().armed).toBe(true);
		press('k');
		expect(menu().armed).toBe(false);
	});

	it('a clamped j on the last item is not a move: the arm survives it', () => {
		for (let i = 0; i < 4; i++) press('j');
		press('Enter');
		press('j');
		expect(menu().armed).toBe(true);
	});

	it('a click activates the item it landed on, not the cursor item', () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		menu().activate(2);
		expect(write).toHaveBeenCalledWith(NOTE.body);
	});

	it('closes on Escape and on m', () => {
		press('Escape');
		expect(app.noteMenu).toBeNull();
		app.toggleNoteMenu();
		expect(app.surface).toBeInstanceOf(NoteMenu);
		press('m');
		expect(app.noteMenu).toBeNull();
	});
});
