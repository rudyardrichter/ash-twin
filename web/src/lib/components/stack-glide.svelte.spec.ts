import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { POLE_X, poleX } from '$lib/nomai/scene';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { STEP_MS } from '$lib/stack/layout';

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

const N = 6;
const NOTES: Note[] = Array.from({ length: N }, (_, i) => ({
	id: `g${i}`,
	title: `glide ${i}`,
	body: Array.from({ length: 40 }, (_, j) => `para ${j} ` + 'word '.repeat(20)).join('\n\n'),
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
}));

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let was = app.viewport;

const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
const frames = async (n: number) => {
	for (let i = 0; i < n; i++) await frame();
};
const stack = () => host.querySelector<HTMLElement>('#stack')!;
const panes = () => [...host.querySelectorAll<HTMLElement>('#stack > .pane')];
const gliding = () => stack().classList.contains('scrub');
const xOf = (el: HTMLElement) => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41;
const holdsNote = () => panes().map((el) => el.querySelector('.body') !== null);

/** Not a wait for some frames, because a slow machine can finish the step in them. */
function pauseMidStep() {
	for (const step of panes().flatMap((p) => p.getAnimations())) {
		step.pause();
		step.currentTime = STEP_MS / 3;
	}
}

/** Crest paints the pole at POLE_X in its canvas. */
function crestOf(pane: HTMLElement) {
	const header = pane.querySelector('header')!.getBoundingClientRect();
	const canvas = pane.querySelector('header canvas')!.getBoundingClientRect();
	return { header, canvas, pole: canvas.left - header.left + POLE_X, want: poleX(header.width) };
}

function wheel(el: Element, dx: number, dy = 0, at?: number) {
	const e = new WheelEvent('wheel', { deltaX: dx, deltaY: dy, bubbles: true, cancelable: true });
	if (at !== undefined) Object.defineProperty(e, 'timeStamp', { value: at });
	el.dispatchEvent(e);
	return e.defaultPrevented;
}

function pointer(el: Element, type: string, x: number, y: number, up = type === 'pointerup') {
	const e = new PointerEvent(type, {
		bubbles: true,
		cancelable: true,
		pointerId: 7,
		pointerType: 'mouse',
		button: 0,
		buttons: up ? 0 : 1,
		clientX: x,
		clientY: y
	});
	el.dispatchEvent(e);
	return e;
}

// CSS `ease`, cubic-bezier(0.25, 0.1, 0.25, 1).
function easeInverse(p: number): number {
	const b = (u: number, a: number, c: number) =>
		3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * c + u * u * u;
	let lo = 0;
	let hi = 1;
	for (let i = 0; i < 50; i++) {
		const u = (lo + hi) / 2;
		if (b(u, 0.1, 1) < p) lo = u;
		else hi = u;
	}
	return b((lo + hi) / 2, 0.25, 0.25);
}

async function measure(el: HTMLElement, from: number, to: number) {
	const samples: { t: number; p: number }[] = [];
	for (let i = 0; i < 40; i++) {
		const t = await frame();
		samples.push({ t, p: (xOf(el) - from) / (to - from) });
		if (samples.length > 2 && samples.at(-1)!.p === 1 && samples.at(-2)!.p === 1) break;
	}
	const mid = samples.filter((s) => s.p > 0.02 && s.p < 0.98);
	const us = mid.map((s) => easeInverse(s.p));
	const mu = us.reduce((a, b) => a + b, 0) / us.length;
	const mt = mid.reduce((a, s) => a + s.t, 0) / mid.length;
	let num = 0;
	let den = 0;
	mid.forEach((s, i) => {
		num += (us[i]! - mu) * (s.t - mt);
		den += (us[i]! - mu) ** 2;
	});
	const duration = num / den;
	const start = mt - duration * mu;
	const off = Math.max(...mid.map((s, i) => Math.abs(us[i]! - (s.t - start) / duration)));
	return { duration, off, frames: mid.length, landed: samples.at(-1)!.p };
}

beforeEach(async () => {
	was = app.viewport;
	app.setViewport(1440, 900);
	prefs.set('gutter', 'folders');
	// An earlier file can leave vim on in localStorage. Its block cursor would
	// scroll back into view when a pane's width changes, undoing a set scrollTop.
	prefs.set('vim', 'off');
	notes.all = NOTES.map((n) => ({ ...n }));
	app.panes = NOTES.map((n) => ({ type: 'note', id: n.id, cur: 0, closed: [] }));
	app.focus = 0;
	app.ws = 0;
	host = document.createElement('div');
	host.style.cssText = 'position:fixed;inset:0;display:flex';
	document.body.append(host);
	comp = mount(Stack, { target: host });
	flushSync();
	await frames(2);
	expect(app.layout.k).toBe(2);
});
afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	app.panes = [];
	prefs.set('gutter', 'folders');
	app.setViewport(was.w, was.h);
});

describe('a key step', () => {
	// a step inside STEP_MS of the last test's would snap instead of sliding
	beforeEach(() => new Promise((r) => setTimeout(r, STEP_MS + 20)));

	it('is the 180ms CSS ease, frame by frame', async () => {
		const el = panes()[1]!;
		const from = xOf(el);
		app.setFocus(2);
		flushSync();
		expect(app.ws).toBe(1);
		const fit = await measure(el, from, app.layout.xs[1]!);
		expect(fit.frames).toBeGreaterThanOrEqual(3);
		expect(fit.duration).toBeGreaterThanOrEqual(177);
		expect(fit.duration).toBeLessThanOrEqual(182);
		expect(fit.off).toBeLessThan(0.02);
		expect(fit.landed).toBe(1);
	});

	it('lays out the crest of the pane it brings in once, while the pane widens', async () => {
		app.setFocus(2);
		flushSync();
		const pane = panes()[2]!;
		const canvas = pane.querySelector('canvas')!;
		await frames(2);
		const laid = canvas.width;
		const widths = [pane.getBoundingClientRect().width];
		for (let i = 0; i < 8; i++) {
			await frame();
			widths.push(pane.getBoundingClientRect().width);
			expect(canvas.width).toBe(laid);
		}
		expect(new Set(widths).size).toBeGreaterThan(4);
	});

	it("moves the crest of the pane it brings in with the pane's right edge", async () => {
		app.setFocus(2);
		flushSync();
		const pane = panes()[2]!;
		const widths = [];
		for (let i = 0; i < 12; i++) {
			await frame();
			const c = crestOf(pane);
			widths.push(c.header.width);
			expect(c.pole).toBeCloseTo(c.want, 0);
		}
		expect(Math.min(...widths)).toBeLessThan(POLE_X);
	});

	it('keeps the crest across the header of a pane that narrows in the window', async () => {
		const pane = panes()[1]!;
		const from = crestOf(pane).header.width;
		app.setFocus(2);
		flushSync();
		const widths = [];
		for (let i = 0; i < 12; i++) {
			await frame();
			const { header, canvas } = crestOf(pane);
			widths.push(header.width);
			expect(canvas.left).toBeLessThanOrEqual(header.left + 0.5);
			expect(canvas.right).toBeGreaterThanOrEqual(header.right - 0.5);
		}
		expect(Math.min(...widths)).toBeLessThan(from - 20);
	});

	it('takes over a glide with that same ease, from where the glide stood', async () => {
		const body = panes()[0]!.querySelector('.body')!;
		for (let i = 0; i < 12; i++) {
			wheel(body, 10);
			await frame();
		}
		expect(gliding()).toBe(true);
		const el = panes()[1]!;
		const from = xOf(el);
		app.setFocus(1);
		flushSync();
		expect(gliding()).toBe(false);
		expect(app.ws).toBe(0);
		const to = app.layout.xs[1]!;
		expect(Math.abs(to - from)).toBeGreaterThan(40);
		const fit = await measure(el, from, to);
		expect(fit.duration).toBeGreaterThanOrEqual(177);
		expect(fit.duration).toBeLessThanOrEqual(182);
		expect(fit.off).toBeLessThan(0.02);
	});

	it('takes over a glide to a new window with that same ease', async () => {
		const body = panes()[0]!.querySelector('.body')!;
		for (let i = 0; i < 12; i++) {
			wheel(body, 10);
			await frame();
		}
		const el = panes()[1]!;
		const from = xOf(el);
		app.setFocus(2);
		flushSync();
		expect(app.ws).toBe(1);
		const fit = await measure(el, from, app.layout.xs[1]!);
		expect(fit.duration).toBeGreaterThanOrEqual(177);
		expect(fit.duration).toBeLessThanOrEqual(182);
		expect(fit.off).toBeLessThan(0.02);
	});

	it('hands a swipe begun mid-step the stack where the step had it', async () => {
		const el = panes()[1]!;
		app.setFocus(2);
		flushSync();
		pauseMidStep();
		const before = xOf(el);
		expect(Math.abs(before - app.layout.xs[1]!)).toBeGreaterThan(40);
		wheel(panes()[1]!.querySelector('.body')!, 4);
		await frame();
		expect(gliding()).toBe(true);
		expect(Math.abs(xOf(el) - before)).toBeLessThan(8);
	});
});

describe('H / L', () => {
	// a step inside STEP_MS of the last test's would snap instead of sliding
	beforeEach(() => new Promise((r) => setTimeout(r, STEP_MS + 20)));

	it('slides both panes with the key step ease, moving no node and keeping their scroll', async () => {
		const before = panes();
		const [a, b] = before as [HTMLElement, HTMLElement];
		const bodyA = a.querySelector('.body')!;
		const bodyB = b.querySelector('.body')!;
		bodyA.scrollTop = 300;
		bodyB.scrollTop = 200;
		const xa = xOf(a);
		const xb = xOf(b);
		app.movePane(1);
		flushSync();
		expect(panes()).toEqual(before);
		// a style read starts the transitions
		expect(xOf(b)).toBe(xb);
		expect(b.getAnimations().map((t) => t.effect?.getTiming().duration)).toContain(180);
		const fit = await measure(a, xa, xb);
		expect(fit.duration).toBeGreaterThanOrEqual(177);
		expect(fit.duration).toBeLessThanOrEqual(182);
		expect(fit.off).toBeLessThan(0.02);
		expect(fit.landed).toBe(1);
		expect(xOf(b)).toBeCloseTo(xa, 3);
		expect(a.querySelector('.body')).toBe(bodyA);
		expect(b.querySelector('.body')).toBe(bodyB);
		expect([bodyA.scrollTop, bodyB.scrollTop]).toEqual([300, 200]);
	});

	it('keeps the DOM in stack order until a pane moves, and puts a new pane by its neighbor', () => {
		const idxs = () => panes().map((el) => Number(el.dataset.idx));
		app.panes.splice(1, 0, { type: 'note', id: 'g0', cur: 0, closed: [] });
		flushSync();
		expect(idxs()).toEqual([0, 1, 2, 3, 4, 5, 6]);
		app.movePane(1);
		flushSync();
		expect(idxs()).toEqual([1, 0, 2, 3, 4, 5, 6]);
		app.panes.splice(3, 0, { type: 'note', id: 'g1', cur: 0, closed: [] });
		flushSync();
		expect(idxs()).toEqual([1, 0, 2, 3, 4, 5, 6, 7]);
	});

	it('draws the carried pane over the pane it passes, either way, until it lands', async () => {
		const [a, b] = panes() as [HTMLElement, HTMLElement];
		const z = (el: HTMLElement) => Number(el.style.zIndex);
		expect(z(b)).toBeGreaterThan(z(a));
		app.movePane(1);
		flushSync();
		expect(z(a)).toBeGreaterThan(z(b));
		app.movePane(-1);
		flushSync();
		expect(z(a)).toBeGreaterThan(z(b));
		await new Promise((r) => setTimeout(r, STEP_MS + 20));
		flushSync();
		expect(z(b)).toBeGreaterThan(z(a));
	});

	it('takes the window along, and the moved pane stays mounted where it was', async () => {
		app.setFocus(1);
		flushSync();
		const b = panes()[1]!;
		const body = b.querySelector('.body')!;
		body.scrollTop = 250;
		app.movePane(1);
		flushSync();
		expect(app.ws).toBe(1);
		expect(b.dataset.idx).toBe('2');
		expect(b.classList.contains('focused')).toBe(true);
		await frames(15);
		expect(b.querySelector('.body')).toBe(body);
		expect(body.scrollTop).toBe(250);
		expect(holdsNote()).toEqual([false, true, true, false, false, false]);
	});

	it('leaves a later swipe reading each pane by its place in the stack', async () => {
		app.setFocus(2);
		flushSync();
		await frames(15);
		app.movePane(1);
		flushSync();
		expect(app.ws).toBe(2);
		await frames(15);
		const el = host.querySelector<HTMLElement>('#stack > .pane[data-idx="2"]')!;
		expect(panes().indexOf(el)).toBe(3);
		app.setFocus(1);
		flushSync();
		expect(app.ws).toBe(1);
		pauseMidStep();
		const before = xOf(el);
		expect(Math.abs(before - app.layout.xs[2]!)).toBeGreaterThan(40);
		wheel(el.querySelector('.body')!, 4);
		await frame();
		expect(gliding()).toBe(true);
		expect(Math.abs(xOf(el) - before)).toBeLessThan(8);
	});
});

describe('a trackpad swipe', () => {
	const flick = [10, 20, 30, 30, 28, 26.6, 25.3, 24, 22.8, 21.7, 20.6];

	it('moves the window a pane and rests on its layout', async () => {
		const body = panes()[0]!.querySelector('.body')!;
		for (const dx of flick) {
			expect(wheel(body, dx)).toBe(true);
			await frame();
		}
		for (let i = 0; i < 120 && gliding(); i++) await frame();
		expect(gliding()).toBe(false);
		expect(app.ws).toBe(1);
		expect(app.focus).toBe(1);
		panes().forEach((el, i) => expect(xOf(el)).toBeCloseTo(app.layout.xs[i]!, 3));
		for (const el of panes()) expect(el.getAnimations()).toEqual([]);
		expect(holdsNote()).toEqual([false, true, true, false, false, false]);
		expect(host.querySelector('.face')).toBe(null);
	});

	it('lands by when its events happened, though a busy page reads them all at once', async () => {
		const body = panes()[0]!.querySelector('.body')!;
		const t0 = performance.now();
		flick.forEach((dx, i) => wheel(body, dx, 0, t0 - (flick.length - 1 - i) * 8));
		await frame();
		expect(gliding()).toBe(true);
		for (let i = 0; i < 120 && gliding(); i++) await frame();
		expect(app.ws).toBe(1);
	});

	it("doesn't draw a pane left of the stack when pushed past the last pane", async () => {
		host.style.paddingLeft = '80px';
		app.focus = N - 1;
		app.ws = N - 2;
		flushSync();
		await frames(20);
		const last = stack().querySelector(`:scope > .pane[data-idx="${N - 1}"]`)!;
		expect(getComputedStyle(stack()).overflowX).toBe('visible');
		for (const dx of [30, 40, 50, 50, 50, 50]) {
			wheel(last, dx);
			await frame();
		}
		// a folder doesn't take pointer events, but its tab does
		const tab = [...host.querySelectorAll('.pane.folder .tab')]
			.map((el) => el.getBoundingClientRect())
			.find((r) => r.left < 70 && r.right > 75);
		expect(tab).toBeDefined();
		expect(document.elementFromPoint(72, tab!.top + tab!.height / 2)).toBe(host);
	});

	it('mounts the pane it reveals while the fingers are down', async () => {
		const body = panes()[1]!.querySelector('.body')!;
		for (let i = 0; i < 4; i++) {
			wheel(body, 10);
			await frame();
		}
		expect(gliding()).toBe(true);
		expect(holdsNote()).toEqual([true, true, true, false, false, false]);
		expect(host.querySelector('.face')).not.toBe(null);
	});

	it('never claims a vertical scroll, or one that leans vertical', async () => {
		const body = panes()[0]!.querySelector('.body')!;
		for (let i = 0; i < 12; i++) {
			expect(wheel(body, 0, 12)).toBe(false);
			await frame();
		}
		await frames(10);
		for (let i = 0; i < 12; i++) {
			expect(wheel(body, 4, 10)).toBe(false);
			await frame();
		}
		expect(gliding()).toBe(false);
		expect(app.ws).toBe(0);
	});

	it('is not claimed when every pane fits', async () => {
		app.panes = app.panes.slice(0, 2);
		flushSync();
		await frame();
		expect(wheel(panes()[0]!.querySelector('.body')!, 20)).toBe(false);
	});

	it('steps the window instead of gliding in the spines gutter', async () => {
		prefs.set('gutter', 'spines');
		flushSync();
		for (let i = 0; i < 4; i++) {
			wheel(panes()[app.ws]!.querySelector('.body')!, 30);
			await frame();
		}
		expect(app.ws).toBe(2);
		expect(host.querySelector('.face')).toBe(null);
	});
});

describe('a header drag', () => {
	it('moves the window and swallows the click that ends it', async () => {
		stack().setPointerCapture = () => {};
		const header = panes()[1]!.querySelector('header')!;
		const y = header.getBoundingClientRect().top + 10;
		const x = 900;
		pointer(header, 'pointerdown', x, y);
		const select = new Event('selectstart', { bubbles: true, cancelable: true });
		header.dispatchEvent(select);
		expect(select.defaultPrevented).toBe(true);
		for (let i = 1; i <= 8; i++) {
			pointer(header, 'pointermove', x - i * 50, y);
			await frame();
		}
		expect(gliding()).toBe(true);
		await frames(10);
		pointer(header, 'pointerup', x - 400, y);
		const title = panes()[1]!.querySelector<HTMLElement>('header span.title[role=button]')!;
		title.click();
		expect(app.noteMenu).toBe(null);
		for (let i = 0; i < 120 && gliding(); i++) await frame();
		expect(app.ws).toBe(1);
		title.click();
		expect(app.noteMenu).not.toBe(null);
		app.noteMenu?.close();
	});

	it('moves the crests of the panes it squeezes with their right edges', async () => {
		stack().setPointerCapture = () => {};
		const header = panes()[1]!.querySelector('header')!;
		const y = header.getBoundingClientRect().top + 10;
		pointer(header, 'pointerdown', 900, y);
		for (let i = 1; i <= 5; i++) {
			pointer(header, 'pointermove', 900 - i * 50, y);
			await frame();
		}
		await frames(2);
		expect(gliding()).toBe(true);
		const shown = panes().filter((el) => el.querySelector('header canvas'));
		expect(shown.map((el) => el.dataset.idx)).toEqual(['0', '1', '2']);
		for (const el of shown) {
			const { header, canvas, pole, want } = crestOf(el);
			expect(pole).toBeCloseTo(want, 0);
			expect(canvas.left).toBeLessThanOrEqual(header.left + 0.5);
			expect(canvas.right).toBeGreaterThanOrEqual(header.right - 0.5);
		}
		expect(shown.filter((el) => crestOf(el).want < POLE_X)).toHaveLength(2);
		pointer(header, 'pointerup', 650, y);
	});

	it('ends a press whose release landed outside the stack', async () => {
		const header = panes()[1]!.querySelector('header')!;
		const y = header.getBoundingClientRect().top + 10;
		pointer(header, 'pointerdown', 900, y);
		pointer(header, 'pointermove', 600, y, true);
		await frame();
		expect(gliding()).toBe(false);
		const select = new Event('selectstart', { bubbles: true, cancelable: true });
		panes()[0]!.querySelector('.body')!.dispatchEvent(select);
		expect(select.defaultPrevented).toBe(false);
	});

	it('leaves the title to select and click', async () => {
		const title = panes()[1]!.querySelector<HTMLElement>('header span.title[role=button]')!;
		const y = title.getBoundingClientRect().top + 5;
		pointer(title, 'pointerdown', 700, y);
		const select = new Event('selectstart', { bubbles: true, cancelable: true });
		title.dispatchEvent(select);
		expect(select.defaultPrevented).toBe(false);
		for (let i = 1; i <= 4; i++) {
			pointer(title, 'pointermove', 700 - i * 50, y);
			await frame();
		}
		pointer(title, 'pointerup', 500, y);
		expect(gliding()).toBe(false);
		expect(app.ws).toBe(0);
		title.click();
		expect(app.noteMenu).not.toBe(null);
		app.noteMenu?.close();
	});
});
