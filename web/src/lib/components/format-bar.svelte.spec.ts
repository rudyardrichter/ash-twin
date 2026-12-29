import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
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

const paras = (n: number, tail = '') =>
	Array.from({ length: n }, (_, j) => `para ${j} ` + 'word '.repeat(30)).join('\n\n') + tail;

const ALPHA: Note = {
	id: 'a',
	title: 'Alpha',
	body: paras(30),
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};
const BETA: Note = { ...ALPHA, id: 'b', title: 'Beta', body: paras(30, '\n\nsee [[Alpha]]') };

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let was = app.viewport;

const panes = () => [...host.querySelectorAll<HTMLElement>('#stack > .pane')];
const bars = () => [...host.querySelectorAll<HTMLElement>('.format-bar')];
const paneOf = (i: number) => app.panes[i] as NotePaneState;
const box = (el: Element) => el.getBoundingClientRect();
const lastPara = (pane: HTMLElement) => [...pane.querySelectorAll('.body > p')].at(-1)!;
const center = (r: DOMRect) => (r.left + r.right) / 2;

/** Finishes the bar's rise animation, so tests measure the bar in its final position. */
function openBlock(i: number, line = 0) {
	app.setFocus(i);
	app.editBlock(paneOf(i), line, 0);
	flushSync();
	for (const a of document.getAnimations()) a.finish();
}

function toEnd(pane: HTMLElement) {
	const body = pane.querySelector<HTMLElement>('.body')!;
	body.scrollTop = body.scrollHeight;
	return body;
}

beforeEach(() => {
	was = app.viewport;
	app.setViewport(1440, 900);
	prefs.set('gutter', 'folders');
	prefs.set('vim', 'off');
	prefs.set('formatBar', 'on');
	notes.all = [ALPHA, BETA].map((n) => ({ ...n }));
	app.panes = [ALPHA, BETA].map((n) => ({ type: 'note', id: n.id, cur: 0, closed: [] }));
	app.focus = 0;
	app.ws = 0;
	host = document.createElement('div');
	host.style.cssText = 'position:fixed;inset:0;display:flex';
	document.body.append(host);
	comp = mount(Stack, { target: host });
	flushSync();
	expect(app.layout.k).toBe(2);
});
afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	app.panes = [];
	app.setViewport(was.w, was.h);
});

describe('the format bar', () => {
	it('floats at the foot of the open block’s pane, centered, just above its backlinks', () => {
		expect(bars()).toEqual([]);
		openBlock(0);
		expect(bars().length).toBe(1);
		const bar = bars()[0]!;
		const pane = panes()[0]!;
		expect(bar.closest('.pane')).toBe(pane);
		const body = pane.querySelector('.body')!;
		const backlinks = pane.querySelector('.backlinks')!;
		expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
		expect(box(backlinks).bottom).toBeCloseTo(box(pane).bottom, 0);
		expect(Math.abs(center(box(bar)) - center(box(pane)))).toBeLessThanOrEqual(1);
		expect(box(bar).top).toBeLessThan(box(body).bottom);
		expect(box(bar).bottom).toBeGreaterThan(box(body).bottom - 30);
		expect(box(bar).bottom).toBeLessThanOrEqual(box(backlinks).top);
		expect(getComputedStyle(backlinks).position).toBe('relative');
	});

	it('moves to the pane whose block opens next, and is never in two', () => {
		openBlock(0);
		// mousedown on the other pane ends the session
		app.setFocus(1);
		flushSync();
		expect(app.insert).toBeNull();
		expect(bars().length).toBe(1);
		expect(bars()[0]!.closest('.pane')).toBe(panes()[0]);

		app.editBlock(paneOf(1), 0, 0);
		flushSync();
		expect(bars().length).toBe(1);
		const pane = panes()[1]!;
		const bar = bars()[0]!;
		expect(bar.closest('.pane')).toBe(pane);
		expect(pane.querySelector('.backlinks')).toBeNull();
		expect(Math.abs(center(box(bar)) - center(box(pane)))).toBeLessThanOrEqual(1);
		expect(box(pane).bottom - box(bar).bottom).toBeGreaterThan(0);
		expect(box(pane).bottom - box(bar).bottom).toBeLessThan(30);
	});

	it("doesn't move text as it comes and goes", async () => {
		const [a] = panes() as [HTMLElement];
		const body = a.querySelector<HTMLElement>('.body')!;
		const height = body.clientHeight;
		const padding = getComputedStyle(body).paddingBottom;
		openBlock(0);
		expect(bars().length).toBe(1);
		expect(box(a.querySelector('.anchor')!).height).toBe(0);
		expect(body.clientHeight).toBe(height);
		expect(getComputedStyle(body).paddingBottom).toBe(padding);
		app.exitEditor(null);
		flushSync();
		toEnd(a);
		const at = { top: body.scrollTop, line: box(lastPara(a)).top };
		await vi.waitFor(() => expect(bars()).toEqual([]), { timeout: 1000 });
		expect(body.clientHeight).toBe(height);
		expect(body.scrollTop).toBe(at.top);
		expect(box(lastPara(a)).top).toBeCloseTo(at.line, 0);
	});

	it('lets the last line scroll clear above it', () => {
		for (const [i, pane] of panes().entries()) {
			openBlock(i);
			toEnd(pane);
			expect(box(lastPara(pane)).bottom).toBeLessThanOrEqual(box(bars()[0]!).top);
		}
	});

	it('goes down a moment after the last block closes', async () => {
		openBlock(0);
		app.exitEditor(null);
		flushSync();
		expect(bars().length).toBe(1);
		await vi.waitFor(() => expect(bars()).toEqual([]), { timeout: 1000 });
	});

	it('shows for no block with the setting off or vim keys on', () => {
		prefs.set('formatBar', 'off');
		openBlock(0);
		expect(bars()).toEqual([]);
		app.exitEditor(null);
		prefs.set('formatBar', 'on');
		prefs.set('vim', 'on');
		openBlock(0);
		expect(app.insert?.on === 'note' && app.insert.block).toBeTruthy();
		expect(bars()).toEqual([]);
	});

	it('stays inside the narrowest pane the stack allows, with the marks alone', () => {
		// mounted at this width, so no pane is mid-way through its width transition
		void unmount(comp!);
		app.setViewport(300, 900);
		comp = mount(Stack, { target: host });
		flushSync();
		expect(app.layout.widths[app.focus]).toBe(240);
		openBlock(0);
		const pane = panes()[0]!;
		const bar = bars()[0]!;
		expect(getComputedStyle(bar.querySelector('.kinds')!).display).toBe('none');
		expect(box(bar).left).toBeGreaterThanOrEqual(box(pane).left);
		expect(box(bar).right).toBeLessThanOrEqual(box(pane).right);
		const marks = [...bar.querySelectorAll('.fb')].filter((fb) => box(fb).width > 0);
		expect(marks.map((fb) => fb.getAttribute('aria-label'))).toEqual([
			'Bold',
			'Italic',
			'Strikethrough',
			'Code',
			'Link to a web page',
			'Link to a note'
		]);
		for (const fb of marks) expect(box(fb).right).toBeLessThanOrEqual(box(bar).right);
		expect(box(bar).bottom).toBeLessThanOrEqual(box(pane.querySelector('.backlinks')!).top);
	});

	it('names the link buttons’ chords and the typed pair in its tooltip', () => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		try {
			openBlock(0);
			const tip = (label: string) =>
				bars()[0]!.querySelector(`[aria-label="${label}"]`)!.getAttribute('data-tip');
			expect(tip('Link to a note')).toBe('Link to a note  Ctrl+K or type [[');
			expect(tip('Link to a web page')).toBe('Link to a web page  Ctrl+Shift+K');
		} finally {
			Reflect.deleteProperty(navigator, 'platform');
		}
	});

	it('shows every button in one row in a pane of ordinary width', () => {
		openBlock(0);
		const bar = bars()[0]!;
		const fbs = [...bar.querySelectorAll('.fb')];
		expect(fbs.length).toBe(14);
		expect(new Set(fbs.map((fb) => Math.round(box(fb).top))).size).toBe(1);
		expect(getComputedStyle(bar.querySelector('.kinds')!).display).not.toBe('none');
	});

	it('shows the kinds at exactly the pane widths where the whole bar fits', () => {
		openBlock(0);
		const pane = panes()[0]!;
		const bar = bars()[0]!;
		const kinds = bar.querySelector<HTMLElement>('.kinds')!;
		pane.style.transition = 'none';
		const root = document.documentElement.style;
		try {
			for (const scale of ['1', '1.18']) {
				root.setProperty('--box-scale', scale);
				for (let w = 380; w <= 640; w += 2) {
					pane.style.width = `${w}px`;
					const shown = getComputedStyle(kinds).display !== 'none';
					kinds.style.display = 'contents';
					const last = box([...bar.querySelectorAll('.fb')].at(-1)!).right;
					const fits = last <= box(bar).right - 5 + 0.01;
					kinds.style.display = '';
					expect({ scale, w, fits }).toEqual({ scale, w, fits: shown });
				}
			}
		} finally {
			root.removeProperty('--box-scale');
		}
	});
});
