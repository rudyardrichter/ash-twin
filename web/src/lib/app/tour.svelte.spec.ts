import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { USER_KEY } from '$lib/auth/remembered';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import Palette from '$lib/components/Palette.svelte';
import Tour from '$lib/components/Tour.svelte';

import { color } from './color.svelte';
import { deskWalk, watchHelp } from './desk-walk.svelte';
import { prefs } from './prefs.svelte';
import { app, type NotePaneState, type QueryPaneState } from './state.svelte';
import { FIND, FOLLOW, LINK, todosOf, tour, type TourSurface } from './tour.svelte';

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	putPrefs: vi.fn(async () => ({ hue: 45, toured: true, pins: [] }))
}));

const ITEMS = [
	'- [ ] Click inside the note and type something. It saves by itself.',
	'- [ ] Press ⌘K (Ctrl+K on Windows and Linux), type a title, and press enter to create.',
	'- [ ] Back on this note, type `[[` and type the title of the new note to link to it.',
	'- [ ] Click that link, and the note opens in a pane to the right.',
	'- [ ] Press ⌘K (Ctrl+K on Windows and Linux) and type part of a title to find a note again.',
	'- [ ] Press ? on desktop to see available keyboard shortcuts.'
];
const TAIL =
	"\nIf you find bugs or there's any features you'd like to request, add them to [[Ash Twin feedback]]!\n";
const BODY = ITEMS.join('\n') + '\n' + TAIL;

const note = (id: string, title: string, body: string): Note => ({
	id,
	title,
	body,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
});

const body = () => notes.byId('w')!.body;
const ticked = () =>
	todosOf(body())
		.filter((t) => t.done)
		.map((t) => t.line);
const notePane = (id: string): NotePaneState => ({ type: 'note', id, cur: 0, closed: [] });
const welcomePane = () => app.panes.find((p) => p.type === 'note' && p.id === 'w') as NotePaneState;

function commit(next: string) {
	app.editBlock(welcomePane(), 0, 0);
	app.exitEditor(next);
}

async function palette(text: string) {
	app.overlay = 'palette';
	show(Palette);
	target!.querySelector('input')!.focus();
	await userEvent.keyboard(`${text}{Enter}`);
}

let detach: (() => void) | null = null;
function walkOn(surface: TourSurface) {
	detach?.();
	detach = tour.attach(surface);
}

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

function show(Component: typeof Tour | typeof Palette, props: Record<string, unknown> = {}) {
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Component as typeof Tour, { target, props: props as never });
	flushSync();
	return target;
}

beforeEach(() => {
	localStorage.setItem(USER_KEY, JSON.stringify({ id: 'u1', handle: 'ada' }));
	prefs.set('vim', 'off');
	color.heard = true;
	color.hue = 45;
	color.toured = false;
	notes.all = [note('w', 'Welcome, @ada!', BODY), note('g', 'Garden', 'moss')];
	notes.loaded = true;
	vi.spyOn(notes, 'update').mockImplementation(async (id) => notes.byId(id)!);
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	app.overlay = null;
	app.panes = [notePane('w')];
	app.focus = 0;
	walkOn(deskWalk);
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	if (app.mode !== 'reader') app.exitEditor(null);
	color.toured = true;
	tour.end();
	tour.finished = null;
	detach?.();
	detach = null;
	vi.restoreAllMocks();
	localStorage.removeItem(USER_KEY);
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('the walk finds items 2 to 6 by their text', () => {
	it('ticks the right six lines after Enter on item 1 adds a todo', async () => {
		const stop = watchHelp();
		tour.settle();
		commit(BODY.replace(ITEMS[0]!, '- [ ] my own words\n- [ ] '));
		tour.settle();
		expect(ticked()).toEqual([0]);

		const made = note('n', 'Lichen', '');
		vi.spyOn(notes, 'create').mockImplementation(async () => {
			notes.all = [...notes.all, made];
			return made;
		});
		await palette('Lichen');
		await vi.waitFor(() => expect(app.panes.at(-1)).toMatchObject({ id: 'n' }));
		app.exitEditor(null);
		tour.settle();
		expect(ticked()).toEqual([0, 2]);

		commit(body() + '[[Lichen]]\n');
		tour.settle();
		expect(ticked()).toEqual([0, 2, 3]);

		app.focus = app.panes.indexOf(welcomePane());
		app.followTitle('Lichen');
		tour.settle();
		expect(ticked()).toEqual([0, 2, 3, 4]);

		app.panes.push({ type: 'query', q: 'gard', cur: 0 });
		app.openHit(app.panes.at(-1) as QueryPaneState, 'g');
		tour.settle();
		expect(ticked()).toEqual([0, 2, 3, 4, 5]);

		app.overlay = 'help';
		flushSync();
		tour.settle();
		expect(ticked()).toEqual([0, 2, 3, 4, 5, 6]);
		expect(color.toured).toBe(true);
		expect(tour.finished).toBe('w');
		stop();
	});

	it('ticks item 4 past an empty box added above it', () => {
		const lines = BODY.split('\n');
		lines.splice(3, 0, '- [ ] ');
		notes.patchLocal('w', lines.join('\n'), 'edit');
		tour.settle();
		app.followTitle('Garden');
		tour.settle();
		expect(ticked()).toEqual([4]);
	});

	it('skips an item whose text the user changed, and never ticks it', () => {
		tour.settle();
		commit(BODY.replace('Click that link', 'Click the link'));
		tour.settle();
		expect(tour.next).toBe(1);
		tour.did(1);
		tour.did(LINK);
		tour.did(FOLLOW);
		tour.settle();
		expect(ticked()).toEqual([0, 1, 2]);
		expect(tour.next).toBe(FIND);
	});

	it('ticks item 1, not the box Enter opened under it and the user wrote in', () => {
		tour.settle();
		commit(BODY.replace(ITEMS[0]!, ITEMS[0]! + ' hi\n- [ ] x'));
		tour.settle();
		expect(ticked()).toEqual([0]);
		expect(tour.next).toBe(1);
	});
});

describe('the walk only starts on the checklist', () => {
	it('ends with no write on a note from before it', () => {
		const old =
			'Write anything here.\n\n- [ ] my own todo\n- [ ] Type [[ to link to another note.\n';
		notes.patchLocal('w', old, 'edit');
		tour.settle();
		expect(color.toured).toBe(true);
		expect(tour.next).toBeNull();
		tour.did(0);
		tour.settle();
		expect(body()).toBe(old);
	});

	it('never takes a link the note held at its start for item 3', () => {
		notes.patchLocal('w', BODY + '[[Garden]]\n', 'edit');
		tour.settle();
		commit(body() + 'more\n');
		tour.settle();
		expect(ticked()).toEqual([0]);
	});
});

describe('item 3 typed into its own line', () => {
	it('holds the card through the session, and ticks at Esc', () => {
		const tick = (b: string, i: number) => b.replace(ITEMS[i]!, ITEMS[i]!.replace('[ ]', '[x]'));
		const base = tick(tick(BODY, 0), 1);
		const typed = (s: string) => base.replace(ITEMS[LINK]!, ITEMS[LINK]! + s);
		notes.patchLocal('w', base, 'edit');
		tour.settle();
		expect(tour.next).toBe(LINK);
		app.editBlock(welcomePane(), LINK, 0);
		for (const s of [' [', ' [[', ' [[Gar', ' [[Garden]]']) {
			app.applyDocBody('w', typed(s), 'edit');
			tour.settle();
			expect(tour.next).toBe(LINK);
		}
		expect(ticked()).toEqual([0, 1]);
		app.exitEditor(typed(' [[Garden]]'));
		tour.settle();
		expect(ticked()).toEqual([0, 1, 2]);
		expect(tour.next).toBe(FOLLOW);
	});
});

describe('item 3 only counts an edit made here', () => {
	it('a link that arrives synced ticks nothing; one committed here ticks', () => {
		tour.settle();
		notes.patchLocal('w', BODY + '[[Garden]]\n', 'edit');
		tour.settle();
		expect(ticked()).toEqual([]);
		commit(body() + 'and more\n');
		tour.settle();
		expect(ticked()).toEqual([0, 2]);
	});
});

describe('ticks wait for the editor', () => {
	it('desktop: while a session holds the note, the box and the card both wait', () => {
		tour.settle();
		app.editBlock(welcomePane(), 0, 0);
		expect(deskWalk.busy('w')).toBe(true);
		tour.did(0);
		tour.settle();
		expect(ticked()).toEqual([]);
		expect(tour.next).toBe(0);
		app.exitEditor(null);
		expect(deskWalk.busy('w')).toBe(false);
		tour.settle();
		expect(ticked()).toEqual([0]);
		expect(tour.next).toBe(1);
	});
});

describe('item 1', () => {
	it('is found by its text under a todo added above it', () => {
		notes.patchLocal('w', '- [ ] mine\n' + BODY, 'edit');
		tour.settle();
		commit(body() + 'more\n');
		tour.settle();
		expect(ticked()).toEqual([1]);
	});
});

describe('the end of the walk', () => {
	it('ticks nothing once the walk is over', () => {
		tour.settle();
		tour.end();
		expect(color.toured).toBe(true);
		app.followTitle('Garden');
		commit(BODY + '[[Garden]]\n');
		tour.settle();
		expect(ticked()).toEqual([]);
	});
});

describe('the card', () => {
	it('shows the next unticked item’s own text, and moves on as boxes tick', () => {
		const el = show(Tour, { surface: deskWalk });
		expect(el.querySelector('.tour p')!.textContent).toBe(
			'Click inside the note and type something. It saves by itself.'
		);
		expect(el.querySelector('.count')!.textContent).toBe('1 of 6');
		tour.did(0);
		tour.did(1);
		flushSync();
		expect(ticked()).toEqual([0, 1]);
		expect(el.querySelector('.tour p code')!.textContent).toBe('[[');
		expect(el.querySelector('.count')!.textContent).toBe('3 of 6');
		expect(document.activeElement).not.toBe(el.querySelector('.skip'));
	});

	it('skip ends the walk', () => {
		const el = show(Tour, { surface: deskWalk });
		el.querySelector<HTMLButtonElement>('.skip')!.click();
		flushSync();
		expect(el.querySelector('.tour')).toBeNull();
		expect(color.toured).toBe(true);
		tour.did(0);
		tour.settle();
		expect(ticked()).toEqual([]);
	});

	it('replay walks the cards again and leaves the note as it is', () => {
		notes.patchLocal('w', BODY.replaceAll('- [ ]', '- [x]'), 'edit');
		color.toured = true;
		const before = body();
		tour.replay();
		tour.settle();
		expect(tour.next).toBe(0);
		expect(body()).toBe(before);
	});
});
