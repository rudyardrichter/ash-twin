import { beforeEach, describe, expect, it } from 'vitest';

import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import { handleKeydown } from '../keys';
import { prefs } from '../prefs.svelte';
import { app, type NotePaneState } from '../state.svelte';
import { ReadersCard } from './readers.svelte';

// `j` only moves the cursor under vim, which defaults to off
prefs.set('vim', 'on');

const note = (id: string): Note => ({
	id,
	title: id,
	body: 'one\n\ntwo\n\nthree',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
});

/** The target must be an element. */
function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
	const e = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	el.dispatchEvent(e);
	return e;
}

const pane = (i: number) => app.panes[i] as NotePaneState;

describe('the readers card', () => {
	beforeEach(() => {
		notes.all = [note('n1'), note('n2')];
		app.mode = 'reader';
		app.overlay = null;
		app.grammar.clear();
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		app.focus = 0;
		app.surface = null;
	});

	it('opens on the pane whose mark was pressed, and focuses that pane', () => {
		app.toggleReaders(pane(1));
		expect(app.surface).toBeInstanceOf(ReadersCard);
		expect(app.readersCard?.pane).toBe(pane(1));
		expect(app.focus).toBe(1);
	});

	it('closes on a second press of the same mark', () => {
		app.toggleReaders(pane(0));
		app.toggleReaders(pane(0));
		expect(app.surface).toBeNull();
	});

	it('moves to another pane whose mark is pressed', () => {
		app.toggleReaders(pane(0));
		app.toggleReaders(pane(1));
		expect(app.readersCard?.pane).toBe(pane(1));
	});

	it('closes on Escape and on Ctrl-C, and cancels the key', () => {
		app.toggleReaders(pane(0));
		expect(press('Escape').defaultPrevented).toBe(true);
		expect(app.surface).toBeNull();
		app.toggleReaders(pane(0));
		expect(press('c', { ctrlKey: true }).defaultPrevented).toBe(true);
		expect(app.surface).toBeNull();
	});

	it('keeps every other key from the note, and cancels none of them', () => {
		app.toggleReaders(pane(0));
		const body = notes.byId('n1')!.body;
		for (const key of ['j', 'd', 'd', 'm', 'x', 'Tab', 'Enter', ' ']) {
			expect(press(key).defaultPrevented, key).toBe(false);
		}
		expect(app.cursorStop()).toBe(0);
		expect(notes.byId('n1')!.body).toBe(body);
		expect(app.readersCard?.pane).toBe(pane(0));
		press('Escape');
		expect(press('j').defaultPrevented).toBe(true);
		expect(app.cursorStop()).toBe(1);
	});

	it('gives way to the note menu and takes its place', () => {
		app.toggleReaders(pane(0));
		app.toggleNoteMenu(pane(0));
		expect(app.readersCard).toBeNull();
		expect(app.noteMenu).not.toBeNull();
		app.toggleReaders(pane(0));
		expect(app.noteMenu).toBeNull();
		expect(app.readersCard?.pane).toBe(pane(0));
	});

	it('closes when another pane takes the focus', () => {
		app.toggleReaders(pane(0));
		app.setFocus(1);
		expect(app.surface).toBeNull();
	});

	it('closes with its pane, so no card without a pane keeps the keyboard', () => {
		app.toggleReaders(pane(0));
		app.closePane();
		expect(app.panes).toHaveLength(1);
		expect(app.focus).toBe(0);
		expect(app.surface).toBeNull();
	});

	it('ends an open editor first, since the card takes the keyboard', () => {
		app.enterInsert('i');
		expect(app.mode).not.toBe('reader');
		app.toggleReaders(pane(0));
		expect(app.mode).toBe('reader');
		expect(app.readersCard?.pane).toBe(pane(0));
	});
});
