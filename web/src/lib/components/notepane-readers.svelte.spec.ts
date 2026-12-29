import '../../routes/layout.css';
import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import '$lib/styles/author.css';
import '$lib/styles/menu.css';
import '$lib/styles/tags.css';

import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Readers as Answer } from '$lib/api/client';
import { handleKeydown } from '$lib/app/keys';
import { notice } from '$lib/app/notice.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note, NoteMeta } from '$lib/notes/types';

import NotePane from './NotePane.svelte';

const ME = 'u-dev';
const MIRA = 'u-mira';

const api = vi.hoisted(() => ({
	readers: vi.fn(),
	setReaders: vi.fn(),
	noteMeta: vi.fn((): Promise<NoteMeta> => new Promise(() => {}))
}));
const doc = vi.hoisted(() => ({ title: undefined as string | undefined }));

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	readers: api.readers,
	setReaders: api.setReaders,
	noteMeta: api.noteMeta
}));

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		live: { meta: { get: (key: string) => (key === 'title' ? doc.title : undefined) } },
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => false,
	spliceBody: () => false
}));

const { ApiError } = await import('$lib/api/client');

function note(over: Partial<Note> = {}): Note {
	return {
		id: 'n1',
		owner: ME,
		title: 'Journal',
		body: 'Slept badly.\n\nA second line.',
		tags: ['me'],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z',
		...over
	};
}

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;

const mark = () => host.querySelector<HTMLButtonElement>('.readers-mark');
const card = () => host.querySelector<HTMLElement>('.readers-card');
const row = (word: string) =>
	[...host.querySelectorAll<HTMLButtonElement>('.readers-card .opt')].find(
		(b) => b.textContent.trim() === word
	)!;
const settle = async () => {
	await new Promise((r) => setTimeout(r));
	flushSync();
};
function token(name: string): string {
	const probe = host.appendChild(document.createElement('span'));
	probe.style.color = `var(${name})`;
	const color = getComputedStyle(probe).color;
	probe.remove();
	return color;
}

function open(n: Note, width = 560) {
	notes.all = [n];
	app.panes = [{ type: 'note', id: n.id, cur: 0, closed: [] }];
	app.focus = 0;
	host = document.createElement('div');
	host.style.cssText = `position: relative; display: flex; flex-direction: column; width: ${width}px`;
	document.body.append(host);
	const pane = app.panes[0] as NotePaneState;
	comp = mount(NotePane, { target: host, props: { pane, width } });
	flushSync();
	return pane;
}

/** The event's target must be an element. */
function press(key: string): KeyboardEvent {
	const e = new KeyboardEvent('keydown', { key, cancelable: true });
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	el.dispatchEvent(e);
	return e;
}

beforeEach(() => {
	api.readers.mockReset();
	api.setReaders.mockReset();
	api.readers.mockResolvedValue({ state: 'public', people: [] } satisfies Answer);
	api.noteMeta.mockReset();
	doc.title = undefined;
	notice.clear();
	notes.me = ME;
	app.mode = 'reader';
	app.surface = null;
});

afterEach(() => {
	app.surface = null;
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	notes.me = null;
});

describe('the mark before the dateline', () => {
	it('shows on the owner’s note, before the dateline and outside it', () => {
		open(note());
		const stamp = host.querySelector('.tagrow .stamp')!;
		expect(mark()).not.toBeNull();
		expect(mark()!.nextElementSibling).toBe(stamp);
		expect(stamp.contains(mark())).toBe(false);
	});

	it('does not show on a note that someone else owns', () => {
		open(note({ owner: MIRA }));
		expect(host.querySelector('.tagrow .stamp')).not.toBeNull();
		expect(mark()).toBeNull();
	});

	it('is an open lock, muted, on a public note', () => {
		open(note());
		expect(mark()!.getAttribute('aria-label')).toBe('public');
		expect(mark()!.querySelectorAll('rect:not(.filled)')).toHaveLength(1);
		expect(mark()!.querySelector('circle')).toBeNull();
		expect(getComputedStyle(mark()!).color).toBe(token('--muted'));
	});

	it('is a closed lock, filled in ink, on a private note', () => {
		open(note({ private: true }));
		expect(mark()!.getAttribute('aria-label')).toBe('private');
		const body = mark()!.querySelector('rect.filled')!;
		expect(getComputedStyle(mark()!).color).toBe(token('--ink'));
		expect(getComputedStyle(body).fill).toBe(token('--ink'));
	});

	it('is two heads on a shared note', () => {
		open(note({ private: true, shared: true }));
		expect(mark()!.getAttribute('aria-label')).toBe('people');
		expect(mark()!.querySelectorAll('circle')).toHaveLength(2);
		expect(mark()!.querySelector('rect')).toBeNull();
	});

	it('leaves the row as high as it is without the mark', () => {
		open(note({ owner: MIRA }));
		const bare = host.querySelector('.tagrow')!.getBoundingClientRect().height;
		void unmount(comp!);
		host.remove();
		open(note());
		expect(mark()).not.toBeNull();
		expect(host.querySelector('.tagrow')!.getBoundingClientRect().height).toBe(bare);
	});

	it('never opens the page card, which the dateline opens', async () => {
		open(note());
		await userEvent.hover(mark()!);
		flushSync();
		expect(host.querySelector('.meta-card')).toBeNull();
	});
});

describe('the page card under the dateline', () => {
	it('wraps a long title inside a narrow pane', async () => {
		const title = 'reading list '.repeat(12) + 'x'.repeat(90);
		api.noteMeta.mockResolvedValueOnce({
			edits: 1,
			found: { at: '2026-01-02T00:00:00Z', via: 'link', from: { id: 'n2', title } }
		});
		open(note({ owner: MIRA }), 300);
		await userEvent.hover(host.querySelector('.tagrow .stamp')!);
		await settle();
		const page = host.querySelector('.meta-card')!;
		expect(page.textContent).toContain(title);
		const box = page.getBoundingClientRect();
		const pad = host.getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(pad.left);
		expect(box.right).toBeLessThanOrEqual(pad.right);
	});
});

describe('the card under the mark', () => {
	it('opens on a click, under the row’s end, and closes on a second click', async () => {
		const pane = open(note());
		expect(card()).toBeNull();
		await userEvent.click(mark()!);
		flushSync();
		expect(app.readersCard?.pane).toBe(pane);
		expect(card()!.matches('.menu-card[role=dialog]')).toBe(true);
		expect(mark()!.getAttribute('aria-expanded')).toBe('true');
		const box = card()!.getBoundingClientRect();
		const end = host.querySelector('.tagrow .end')!.getBoundingClientRect();
		expect(box.top).toBeGreaterThan(end.bottom);
		expect(box.width).toBe(260);
		expect(Math.abs(box.right - end.right)).toBeLessThanOrEqual(4);
		expect(api.readers).toHaveBeenCalledExactlyOnceWith('n1');

		await userEvent.click(mark()!);
		flushSync();
		expect(card()).toBeNull();
		expect(app.surface).toBeNull();
	});

	it('stays inside a narrow pane', async () => {
		const pane = open(note(), 300);
		app.toggleReaders(pane);
		flushSync();
		const box = card()!.getBoundingClientRect();
		const pad = host.getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(pad.left);
		expect(box.right).toBeLessThanOrEqual(pad.right);
	});

	it('closes on Escape, and takes every other key from the note under it', async () => {
		const pane = open(note());
		app.toggleReaders(pane);
		flushSync();
		const stop = app.cursorStop();
		const j = press('j');
		expect(app.cursorStop()).toBe(stop);
		expect(card()).not.toBeNull();
		// Tab, Enter and Space must reach the card's buttons
		expect(j.defaultPrevented).toBe(false);
		expect(press('Enter').defaultPrevented).toBe(false);
		const esc = press('Escape');
		flushSync();
		expect(esc.defaultPrevented).toBe(true);
		expect(card()).toBeNull();
	});

	it('closes on Escape from the empty handle field', async () => {
		const pane = open(note());
		app.toggleReaders(pane);
		flushSync();
		row('people').click();
		await settle();
		const input = card()!.querySelector<HTMLInputElement>('.field')!;
		expect(document.activeElement).toBe(input);
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		flushSync();
		expect(card()).toBeNull();
	});

	it('closes on a press away, and not on a press on the card or the mark', async () => {
		const pane = open(note());
		app.toggleReaders(pane);
		flushSync();
		row('private').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		mark()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		flushSync();
		expect(card()).not.toBeNull();
		host
			.querySelector('.body p')!
			.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		flushSync();
		expect(card()).toBeNull();
	});

	it('gives way to the note menu, and the note menu to it', () => {
		const pane = open(note());
		app.toggleReaders(pane);
		flushSync();
		app.toggleNoteMenu(pane);
		flushSync();
		expect(card()).toBeNull();
		expect(host.querySelector('.menu')).not.toBeNull();
		app.toggleReaders(pane);
		flushSync();
		expect(host.querySelector('.menu')).toBeNull();
		expect(card()).not.toBeNull();
	});

	it('keeps the page card closed while it is open', async () => {
		const pane = open(note());
		app.toggleReaders(pane);
		flushSync();
		await userEvent.hover(host.querySelector('.tagrow .stamp')!);
		flushSync();
		expect(host.querySelector('.meta-card')).toBeNull();
	});

	it('changes the mark in place when the server answers a press', async () => {
		api.setReaders.mockImplementation(async () => ({
			note: { ...notes.byId('n1')!, private: true },
			state: 'private',
			people: []
		}));
		const pane = open(note());
		app.toggleReaders(pane);
		flushSync();
		const button = mark();
		await userEvent.click(row('private'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith('n1', 'private', undefined);
		expect(notes.byId('n1')?.private).toBe(true);
		expect(mark()).toBe(button);
		expect(mark()!.getAttribute('aria-label')).toBe('private');
		expect(mark()!.querySelector('rect.filled')).not.toBeNull();
		expect(card()).not.toBeNull();
	});

	it('sends a refusal to the notice, with the title the doc asks for', async () => {
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		doc.title = 'Diary';
		const pane = open(note({ title: 'Slept badly.', titled: false }));
		app.toggleReaders(pane);
		flushSync();
		const before = card()!.getBoundingClientRect();
		await userEvent.click(row('private'));
		await settle();
		expect(notice.text).toBe('You already have a private note called Diary.');
		expect(card()!.getBoundingClientRect()).toEqual(before);
		expect(card()!.textContent).not.toContain('Diary');
		expect(mark()!.getAttribute('aria-label')).toBe('public');
	});
});
