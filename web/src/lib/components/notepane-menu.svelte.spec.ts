import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { app, type NotePaneState } from '$lib/app/state.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import NotePane from './NotePane.svelte';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	spliceBody: () => false
}));

const NOTE: Note = {
	id: 'n1',
	title: 'menu fixture',
	body: 'body',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const row = (i: number) => host.querySelectorAll<HTMLElement>('.menu [role=menuitem]')[i]!;
const sel = () => host.querySelector('.menu .item.sel')?.textContent?.trim();

/** Long enough for the browser to re-hit-test a resting pointer after layout. */
async function frames() {
	for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
	await new Promise((r) => setTimeout(r, 50));
	flushSync();
}

describe('note menu under a pointer', () => {
	beforeEach(() => {
		notes.all = [NOTE];
		app.mode = 'reader';
		app.surface = null;
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
		host = document.createElement('div');
		host.style.width = '700px';
		document.body.append(host);
		const pane = app.panes[0] as NotePaneState;
		comp = mount(NotePane, { target: host, props: { pane, width: 700 } });
		flushSync();
	});
	afterEach(() => {
		app.surface = null;
		if (comp) void unmount(comp);
		comp = null;
		host.remove();
	});

	it('moves the cursor to the row the pointer moves onto', async () => {
		app.toggleNoteMenu();
		flushSync();
		await userEvent.hover(row(2));
		flushSync();
		expect(sel()).toBe('copy as markdown');
	});

	it('reopens on rename under a pointer left resting on another row', async () => {
		app.toggleNoteMenu();
		flushSync();
		await userEvent.hover(row(2));
		app.noteMenu!.close();
		flushSync();
		await frames();
		app.toggleNoteMenu();
		flushSync();
		await frames();
		expect(app.noteMenu!.cur).toBe(0);
		expect(sel()).toBe('rename');
		await userEvent.hover(row(3));
		flushSync();
		expect(sel()).toBe('copy as rich text');
	});

	it('keeps delete armed while the pointer moves within its row', async () => {
		app.toggleNoteMenu();
		flushSync();
		row(4).click();
		flushSync();
		expect(app.noteMenu!.armed).toBe(true);
		await userEvent.hover(row(4), { position: { x: 2, y: 2 } });
		await userEvent.hover(row(4), { position: { x: 6, y: 4 } });
		expect(app.noteMenu!.armed).toBe(true);
		await userEvent.hover(row(3));
		expect(app.noteMenu!.armed).toBe(false);
	});
});
