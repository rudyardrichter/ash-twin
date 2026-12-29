import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { SOURCE_TYPE } from '$lib/notes/kp-copy';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import NotePane from './NotePane.svelte';

// a mounted pane opens a socket for its note; there is no server here
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	spliceBody: () => false
}));

const NOTE: Note = {
	id: 'n1',
	title: 'right-click fixture',
	body: '- one\n- two [[elsewhere]]\n- three',
	tags: ['alpha'],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const stopEl = (n: number) => host.querySelector<HTMLElement>(`[data-stop="${n}"]`)!;

function textOf(n: number): Text {
	const walk = document.createTreeWalker(stopEl(n), NodeFilter.SHOW_TEXT);
	for (let t = walk.nextNode(); t; t = walk.nextNode()) if (t.textContent) return t as Text;
	throw new Error(`stop ${n} has no text`);
}

/** True when the browser's menu was kept. */
function rightClick(el: Element): boolean {
	return el.dispatchEvent(
		new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
	);
}

function select(from: Node, fromOffset: number, to: Node, toOffset: number) {
	const r = document.createRange();
	r.setStart(from, fromOffset);
	r.setEnd(to, toOffset);
	document.getSelection()!.removeAllRanges();
	document.getSelection()!.addRange(r);
}

describe.each(['off', 'on'] as const)('right-click on a note body, vim %s', (vim) => {
	beforeEach(() => {
		prefs.set('vim', vim);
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
		document.getSelection()!.removeAllRanges();
		if (comp) void unmount(comp);
		comp = null;
		host.remove();
	});

	it('opens on the line under the pointer', () => {
		expect(rightClick(stopEl(2))).toBe(false);
		expect(app.lineMenu?.lines).toEqual([2, 2]);
	});

	it('takes every line the selection draws text from', () => {
		// a triple-click shape: through to offset 0 of the line after
		select(textOf(0), 2, textOf(2), 0);
		rightClick(stopEl(1));
		expect(app.lineMenu?.lines).toEqual([0, 1]);
	});

	it('copies the selection it opens on as a copy key does, source included', () => {
		const link = stopEl(1).querySelector('a.wikilink')!.firstChild!;
		select(textOf(0), 0, link, link.textContent!.length);
		rightClick(stopEl(1));
		expect(app.lineMenu?.items[0]).toEqual({ id: 'selection', label: 'copy' });
		const data = new DataTransfer();
		const exec = vi
			.spyOn(document, 'execCommand')
			.mockImplementation((verb) =>
				stopEl(0).dispatchEvent(
					new ClipboardEvent(verb, { clipboardData: data, bubbles: true, cancelable: true })
				)
			);

		app.lineMenu!.activate(0);

		expect(data.getData('text/plain')).toBe('- one\n- two elsewhere');
		expect(data.getData('text/html')).toContain('data-ashtwin');
		expect(data.getData(SOURCE_TYPE)).toBe('- one\n- two [[elsewhere]]');
		exec.mockRestore();
	});

	it('offers no copy with no selection', () => {
		rightClick(stopEl(1));
		expect(app.lineMenu?.items.map((it) => it.id)).not.toContain('selection');
	});

	it('ignores a selection the click lands outside of', () => {
		select(textOf(0), 0, textOf(0), 3);
		rightClick(stopEl(2));
		expect(app.lineMenu?.lines).toEqual([2, 2]);
	});

	it('leaves the space between stops to the browser, selection or not', () => {
		select(textOf(0), 0, textOf(1), 2);
		expect(rightClick(host.querySelector('.body')!)).toBe(true);
		expect(app.lineMenu).toBeNull();
	});

	it('leaves a link to the browser', () => {
		expect(rightClick(host.querySelector('a.wikilink')!)).toBe(true);
		expect(app.lineMenu).toBeNull();
	});

	it('opens a tag chip for editing instead of either menu', () => {
		expect(rightClick(host.querySelector('.tagrow .slip.tag:not(.ghost)')!)).toBe(false);
		expect(app.lineMenu).toBeNull();
		expect(app.tagRow?.edit).toEqual({ at: 0, adding: false, tag: 'alpha' });
	});
});
