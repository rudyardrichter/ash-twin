import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { app, type NotePaneState } from '$lib/app/state.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note, Stub } from '$lib/notes/types';

import NotePane from './NotePane.svelte';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false
}));

const NOTE: Note = {
	id: 'walk',
	title: 'Beach walk',
	body: 'down to the [[Tidepools]] and [[Beach walk]]',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};
const STUB: Stub = { id: 'tp', title: 'Tidepools', owner: 'u-mira', to: ['walk'] };

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let asked: string[] = [];

beforeEach(() => {
	asked = [];
	notes.all = [{ ...NOTE }];
	vi.spyOn(notes, 'stubByTitle').mockImplementation((t) =>
		t.toLowerCase() === 'tidepools' ? STUB : undefined
	);
	vi.spyOn(notes, 'discover').mockImplementation(async (title, from) => {
		asked.push(`${title} ${from}`);
		return null;
	});
	app.panes = [{ type: 'note', id: 'walk', cur: 0, closed: [] }];
	app.focus = 0;
	host = document.createElement('div');
	document.body.append(host);
	comp = mount(NotePane, {
		target: host,
		props: { pane: app.panes[0] as NotePaneState, width: 700 }
	});
	flushSync();
});

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	vi.restoreAllMocks();
});

const link = (title: string) =>
	host.querySelector<HTMLElement>(`a.wikilink[data-title="${title}"]`)!;
const press = (el: HTMLElement, init: PointerEventInit) =>
	el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, ...init }));

describe('a link to a page not yet found', () => {
	it('is asked for on a mouse’s primary press, never on hover, a touch, or another button', () => {
		const tide = link('Tidepools');
		tide.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
		press(tide, { pointerType: 'touch', button: 0 });
		press(tide, { pointerType: 'mouse', button: 2 });
		press(link('Beach walk'), { pointerType: 'mouse', button: 0 });
		expect(asked).toEqual([]);
		press(tide, { pointerType: 'mouse', button: 0 });
		expect(asked).toEqual(['Tidepools walk']);
	});
});

describe('ordered markers', () => {
	it('count nested levels 1, a, i, then 1 again, keeping the delimiter', () => {
		notes.all = [{ ...NOTE, body: '1. a\n  2) b\n    3. c\n      4. d' }];
		flushSync();
		const marks = [...host.querySelectorAll('.ordmark')].map((m) => m.textContent);
		expect(marks).toEqual(['1.', 'b)', 'iii.', '4.']);
	});
});
