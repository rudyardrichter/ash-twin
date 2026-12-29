import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { kpFonts } from '$lib/notes/kp.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import Stack from './Stack.svelte';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		live: null,
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => false
}));

const NOTE: Note = {
	id: 'n1',
	title: 'restored fixture',
	body: 'one\n\ntwo\n\nthree',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const painted = () => [...host.querySelectorAll('.blk-cur')].map((el) => el.textContent?.trim());

beforeEach(() => {
	prefs.set('vim', 'on');
	notes.all = [{ ...NOTE }];
	app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [] }];
	app.focus = 0;
	app.saveView();
	app.panes = [];
	host = document.createElement('div');
	document.body.append(host);
});
afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	localStorage.removeItem('ashtwin-view');
	sessionStorage.removeItem('ashtwin-view');
});

// The desktop page only mounts the stack once init() has restored the view.
describe('a pane restored from the saved view paints its block cursor at once', () => {
	it('when the stack mounts after the restore', () => {
		app.init();
		comp = mount(Stack, { target: host });
		flushSync();
		expect(painted()).toEqual(['two']);
	});

	it('when the stack is already mounted', () => {
		comp = mount(Stack, { target: host });
		flushSync();
		app.init();
		flushSync();
		expect(painted()).toEqual(['two']);
	});
});

describe('a cursor deep in a long note stays on screen through a relayout', () => {
	const LONG = Array.from({ length: 60 }, (_, i) => `para ${i} ` + 'word '.repeat(30)).join('\n\n');
	const onScreen = () => {
		const c = host.querySelector('.blk-cur')!.getBoundingClientRect();
		const b = host.querySelector('.body')!.getBoundingClientRect();
		return c.top >= b.top && c.bottom <= b.bottom;
	};
	// bind:clientWidth updates in a ResizeObserver callback, which flushSync doesn't run
	const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	const relayout = () => {
		host.style.setProperty('--note-scale', '1.6');
		kpFonts.version++;
		flushSync();
	};

	beforeEach(async () => {
		notes.all = [{ ...NOTE, body: LONG }];
		app.panes = [{ type: 'note', id: 'n1', cur: 40, closed: [] }];
		app.saveView();
		app.panes = [];
		host.style.cssText = 'position:fixed;inset:0;display:flex;width:1000px;height:600px';
		app.init();
		comp = mount(Stack, { target: host });
		flushSync();
		await frames();
		flushSync();
		expect(painted()[0]).toMatch(/^para 40 /);
		expect(onScreen()).toBe(true);
	});

	it('scrolls the cursor back into view', () => {
		relayout();
		expect(onScreen()).toBe(true);
	});

	it('scrolls the cursor back into view when the pane narrows', async () => {
		const was = { ...app.viewport };
		app.setViewport(was.w * 0.6, was.h);
		flushSync();
		await frames();
		flushSync();
		expect(onScreen()).toBe(true);
		app.setViewport(was.w, was.h);
	});

	it('leaves a body the reader scrolled away by hand', () => {
		const body = host.querySelector<HTMLElement>('.body')!;
		body.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
		body.scrollTop = 0;
		relayout();
		expect(body.scrollTop).toBe(0);
	});
});
