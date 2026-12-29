import { flushSync, mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { forgetMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import Stack from './Stack.svelte';

const typed = vi.hoisted(() => ({ title: null as string | null }));

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		live: null,
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => false,
	typingHere: () => typed.title
}));

const KEPT: Note[] = ['Alpha', 'Beta'].map((title) => ({
	id: title.toLowerCase(),
	title,
	body: `${title} has a line of text.`,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
}));

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let was = app.viewport;
const made: string[] = [];

const focused = () => app.focused() as NotePaneState;
const paneEl = () => host.querySelector<HTMLElement>('#stack > .pane.focused')!;
const field = () => paneEl().querySelector<HTMLInputElement>('header input.title');
const fields = () => host.querySelectorAll('#stack > .pane header input.title');

function pen(): string {
	app.newNote();
	flushSync();
	made.push(focused().id);
	return focused().id;
}

/** `userEvent.click` blurs the title field before the pane closes, and `el.click()` doesn't. */
async function clickClose() {
	await userEvent.click(paneEl().querySelector<HTMLElement>('[aria-label="close pane"]')!);
	flushSync();
}

beforeAll(() => page.viewport(1440, 900));
beforeEach(() => {
	was = app.viewport;
	app.setViewport(1440, 900);
	prefs.set('vim', 'off');
	notes.all = KEPT.map((n) => ({ ...n }));
	app.panes = [{ type: 'note', id: 'alpha', cur: 0, closed: [] }];
	app.focus = 0;
	app.ws = 0;
	host = document.createElement('div');
	host.style.cssText = 'position:fixed;inset:0;display:flex';
	document.body.append(host);
	comp = mount(Stack, { target: host });
	flushSync();
});
afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	app.panes = [];
	notes.all = [];
	forgetMinted(made.splice(0));
	typed.title = null;
	app.setViewport(was.w, was.h);
});

describe('a blank note opened after one was closed', () => {
	it('has its title field in focus, and the field takes the typing', async () => {
		const first = pen();
		expect(document.activeElement).toBe(field());
		await clickClose();
		expect(notes.byId(first)).toBeUndefined();

		const second = pen();
		expect(notes.byId(second)?.id).toBe(second);
		expect(field()).not.toBeNull();
		expect(document.activeElement).toBe(field());
		await userEvent.keyboard('Tide');
		expect(focused().given).toBe('Tide');
		expect(field()!.value).toBe('Tide');
	});

	it('has its title field when the first pane closed with the focus in its field', () => {
		pen();
		expect(document.activeElement).toBe(field());
		app.closePaneOf(focused());
		flushSync();

		pen();
		expect(document.activeElement).toBe(field());
	});

	it('leaves the panes of the other notes with their text', async () => {
		pen();
		await clickClose();
		pen();
		app.openNote('beta');
		flushSync();
		expect(paneEl().querySelector('.body')?.textContent).toContain('Beta has a line of text.');
		app.openNote('alpha');
		flushSync();
		expect(paneEl().querySelector('.body')?.textContent).toContain('Alpha has a line of text.');
	});
});

describe('a blank note that closes while a newer one is open', () => {
	it('leaves the newer one its title field', async () => {
		const first = pen();
		const second = pen();
		expect(notes.all.map((n) => n.id)).toEqual([second, first, 'alpha', 'beta']);
		expect(fields()).toHaveLength(2);
		app.focusPane(app.panes.find((p) => p.type === 'note' && p.id === first)!);
		flushSync();
		await clickClose();
		expect(notes.byId(first)).toBeUndefined();

		expect(notes.byId(second)?.id).toBe(second);
		expect(fields()).toHaveLength(1);
	});
});

describe('a pane that leaves with a typed title in its focused field', () => {
	it('does not make Svelte warn `derived_inert` when the corpus changed in the same task', () => {
		app.retitle(focused(), notes.byId('alpha')!);
		flushSync();
		expect(document.activeElement).toBe(field());
		typed.title = 'Tide';
		const blurred = vi.fn();
		field()!.addEventListener('blur', blurred);
		const warn = vi.spyOn(console, 'warn');

		try {
			notes.patchLocal('alpha', 'Alpha has two lines of text.', 'edit');
			app.panes = [];
			flushSync();
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
		expect(blurred).toHaveBeenCalledOnce();
	});
});
