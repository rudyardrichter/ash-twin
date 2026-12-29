import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { saves } from '$lib/notes/saves';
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
	title: 'reader clicks fixture',
	body: 'first block\n\nsecond block\n\nthird block',
	tags: ['alpha'],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const bodyEl = () => host.querySelector<HTMLElement>('.body')!;
const box = (sel: string, i = 0) => host.querySelectorAll(sel)[i]!.getBoundingClientRect();
const opened = () => (app.insert?.on === 'note' ? app.insert.block?.line : undefined);

function open(note: Note) {
	if (comp) void unmount(comp);
	notes.all = [note];
	app.panes = [{ type: 'note', id: note.id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 360 } });
	flushSync();
}

function click(el: Element, x: number, y: number) {
	el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
	flushSync();
}

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.surface = null;
	host = document.createElement('div');
	host.style.width = '360px';
	document.body.append(host);
	open(NOTE);
});

afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
});

describe('a click beside a line or between two blocks', () => {
	it('opens the block level with it, from the left padding', () => {
		const p = box('.body > p:not(.kp-probe)', 1);
		click(bodyEl(), bodyEl().getBoundingClientRect().left + 4, (p.top + p.bottom) / 2);
		expect(opened()).toBe(2);
	});

	it('opens the nearer block from a gap', () => {
		const a = box('.body > p:not(.kp-probe)', 0);
		const b = box('.body > p:not(.kp-probe)', 1);
		expect(b.top - a.bottom).toBeGreaterThan(4);
		click(bodyEl(), a.left + 10, a.bottom + 1);
		expect(opened()).toBe(0);
		app.exitEditor(null);
		flushSync();
		click(bodyEl(), b.left + 10, b.top - 1);
		expect(opened()).toBe(2);
	});

	it('puts the caret where a click inside the box would', () => {
		const p = box('.body > p:not(.kp-probe)', 1);
		click(bodyEl(), p.right + 8, (p.top + p.bottom) / 2);
		expect(app.insert?.caret).toBe(NOTE.body.indexOf('second') + 'second block'.length);
	});

	it('opens nothing from the tag row', () => {
		const p = box('.body > p:not(.kp-probe)', 1);
		click(host.querySelector('.tagrow')!, p.left, (p.top + p.bottom) / 2);
		expect(app.mode).toBe('reader');
	});

	it('opens nothing above the first block', () => {
		const p = box('.body > p:not(.kp-probe)', 0);
		click(bodyEl(), p.left, p.top - 2);
		expect(app.mode).toBe('reader');
	});

	it('opens nothing with Vim keys on', () => {
		prefs.set('vim', 'on');
		open(NOTE);
		const p = box('.body > p:not(.kp-probe)', 1);
		click(bodyEl(), bodyEl().getBoundingClientRect().left + 4, (p.top + p.bottom) / 2);
		expect(app.mode).toBe('reader');
	});
});

describe('a click in a code block', () => {
	const CODE = 'lead\n\n```js\nlet a = 1;\nlet b = 2;\n```\n\ntail';
	const pre = () => host.querySelector<HTMLElement>('.body pre')!;

	it('puts the caret at the start of the first line of code from the top padding', () => {
		open({ ...NOTE, body: CODE });
		const r = pre().getBoundingClientRect();
		click(pre(), r.left + 30, r.top + 3);
		expect(opened()).toBe(2);
		expect(app.insert?.caret).toBe(CODE.indexOf('let a'));
	});

	it('puts the caret at the end of the last line of code from the bottom padding', () => {
		open({ ...NOTE, body: CODE });
		const r = pre().getBoundingClientRect();
		click(pre(), r.left + 30, r.bottom - 3);
		expect(app.insert?.caret).toBe(CODE.indexOf('2;') + 2);
	});

	it('puts the caret on the line of code clicked', () => {
		open({ ...NOTE, body: CODE });
		const r = pre().getBoundingClientRect();
		click(pre(), r.left + 13, r.top + 12);
		const caret = app.insert?.caret ?? -1;
		expect(caret).toBeGreaterThanOrEqual(CODE.indexOf('let a'));
		expect(caret).toBeLessThan(CODE.indexOf('let b'));
	});
});

describe('a double-click on the title', () => {
	const title = () => host.querySelector<HTMLElement>('header span.title[role=button]')!;
	const field = () => host.querySelector<HTMLInputElement>('header input.title');

	function clicks(n: number) {
		for (let detail = 1; detail <= n; detail++)
			title().dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
		flushSync();
	}

	afterEach(() => {
		notes.me = null;
		app.giveTitle(pane(), undefined);
		app.surface = null;
	});

	it('opens the title field with the whole title selected, and no menu', () => {
		clicks(2);
		const f = field()!;
		expect(f).not.toBeNull();
		expect(document.activeElement).toBe(f);
		expect([f.selectionStart, f.selectionEnd]).toEqual([0, NOTE.title.length]);
		expect(app.noteMenu).toBeNull();
	});

	it("renames from an open block, whose first click doesn't open a menu", () => {
		app.editBlock(pane(), 0, 0);
		flushSync();
		title().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		app.exitEditor(null);
		flushSync();
		title().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
		flushSync();
		expect(app.noteMenu).toBeNull();
		title().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
		flushSync();
		expect(field()).not.toBeNull();
	});

	it('still opens the menu on one click', () => {
		clicks(1);
		expect(app.noteMenu).not.toBeNull();
		expect(field()).toBeNull();
	});

	it('only closes the menu with Vim keys on', () => {
		prefs.set('vim', 'on');
		open(NOTE);
		clicks(2);
		expect(field()).toBeNull();
		expect(app.noteMenu).toBeNull();
	});

	it('only closes the menu on a note the user does not own', () => {
		notes.me = 'u-me';
		open({ ...NOTE, owner: 'u-other' });
		clicks(2);
		expect(field()).toBeNull();
		expect(app.noteMenu).toBeNull();
	});
});

describe('a rule', () => {
	it('opens on a click 5px above it', () => {
		open({ ...NOTE, body: 'above\n\n---\n\nbelow' });
		const hr = box('.body hr');
		click(bodyEl(), hr.left + 20, hr.top - 5);
		expect(opened()).toBe(2);
	});
});
