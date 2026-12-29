import { prefersReducedMotion } from 'svelte/motion';
import { SvelteSet } from 'svelte/reactivity';

import { prefs } from '$lib/app/prefs.svelte';
import type { App } from '$lib/app/state.svelte';
import { targetEl } from '$lib/dom';

import { computeK } from './layout';
import { Glide, Steps, WheelReader, feel, foldersAt, type Sink } from './scroll';

const OWN_PRESS = 'a, button, input, textarea, select, [role="button"], [contenteditable], .title';

interface Drag {
	id: number;
	x: number;
	y: number;
	live: boolean;
}

function scrollsAcross(t: Element | null, stop: Element | null): boolean {
	for (let el = t; el && el !== stop; el = el.parentElement)
		if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX))
			return true;
	return false;
}

/** While set, `pos` is the window position in panes and the stack renders from
    it; while null, the stack renders `app.layout`. A gesture that steps the
    window leaves it null. `app.ws` follows the nearest whole position
    throughout. */
export class StackGlide {
	pos = $state<number | null>(null);
	/** Panes whose content stays mounted while `pos` is set. Mounting a note acquires
	    its live doc, so a pane the glide only passes is drawn as a folder instead. */
	readonly shown = new SvelteSet<number>();

	#app: App;
	#el: HTMLElement | null = null;
	#model = new Glide(feel);
	#wheel = new WheelReader(feel);
	#steps = new Steps();
	/** A gesture steps the window instead of gliding. squeeze() only builds
	    folders layouts. */
	#stepping = false;
	#drag: Drag | null = null;
	#swallowClick = false;
	#raf = 0;
	#last = 0;
	#N = 0;
	#W = 0;
	#sink: Sink = {
		grab: (now) => this.#grab(now),
		move: (dx, now) => this.#move(dx, now),
		release: (now, ref) => this.#model.release(now, ref),
		tracking: () => this.#model.tracking(),
		lifts: () => !this.#stepping && this.#model.lifts()
	};

	constructor(app: App) {
		this.#app = app;
	}

	attach(el: HTMLElement) {
		this.#el = el;
		el.addEventListener('wheel', this.#onWheel, { passive: false });
		el.addEventListener('pointerdown', this.#onDown);
		el.addEventListener('pointermove', this.#onMove);
		el.addEventListener('pointerup', this.#onUp);
		el.addEventListener('pointercancel', this.#onUp);
		el.addEventListener('click', this.#onClick, true);
		el.addEventListener('selectstart', this.#onSelectStart);
		this.#app.stopGlide = () => this.stop();
		return () => {
			el.removeEventListener('wheel', this.#onWheel);
			el.removeEventListener('pointerdown', this.#onDown);
			el.removeEventListener('pointermove', this.#onMove);
			el.removeEventListener('pointerup', this.#onUp);
			el.removeEventListener('pointercancel', this.#onUp);
			el.removeEventListener('click', this.#onClick, true);
			el.removeEventListener('selectstart', this.#onSelectStart);
			this.stop();
			this.#app.stopGlide = null;
			this.#el = null;
		};
	}

	/** Leaves the window at the nearest whole position, which is `app.ws`; with
	    transitions back on, the stack eases there from the glide's last frame. */
	stop() {
		if (this.pos === null) return;
		cancelAnimationFrame(this.#raf);
		this.#raf = 0;
		this.#model.halt();
		this.pos = null;
		this.shown.clear();
	}

	#scrollable() {
		const N = this.#app.panes.length;
		return N > computeK(this.#app.stackW, N);
	}

	#onWheel = (e: WheelEvent) => {
		if (this.#drag?.live) {
			if (e.cancelable) e.preventDefault();
			return;
		}
		if (!this.#scrollable()) return;
		const { shiftWheel } = feel();
		let dx = e.deltaX;
		let dy = e.deltaY;
		if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
			dx *= 16;
			dy *= 16;
		} else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
			dx *= this.#app.stackW;
			dy *= this.#app.stackH;
		}
		if (shiftWheel && e.shiftKey && dx === 0) {
			dx = dy;
			dy = 0;
		}
		const inner = () => scrollsAcross(targetEl(e), this.#el);
		if (this.#wheel.read(dx, dy, e.timeStamp, this.#sink, inner) && e.cancelable)
			e.preventDefault();
	};

	#onDown = (e: PointerEvent) => {
		this.#swallowClick = false;
		this.#endDrag(false);
		const t = targetEl(e);
		const blankHeader = t?.closest('.pane > header') != null && t.closest(OWN_PRESS) === null;
		const mouse = e.pointerType !== 'touch' && e.button === 0;
		if (feel().dragHeaders && mouse && blankHeader && this.#scrollable())
			this.#drag = { id: e.pointerId, x: e.clientX, y: e.clientY, live: false };
	};

	#onMove = (e: PointerEvent) => {
		const d = this.#drag;
		if (d?.id !== e.pointerId) return;
		// a release outside the stack, which never reached it
		if ((e.buttons & 1) === 0) return this.#endDrag(false);
		const now = performance.now();
		const dx = e.clientX - d.x;
		const dy = e.clientY - d.y;
		if (!d.live) {
			if (Math.hypot(dx, dy) < 4) return;
			if (Math.abs(dx) < Math.abs(dy)) {
				this.#drag = null;
				return;
			}
			d.live = true;
			this.#el?.setPointerCapture(e.pointerId);
			this.#wheel.reset();
			this.#grab(now);
		}
		d.x = e.clientX;
		d.y = e.clientY;
		this.#move(-dx, now);
	};

	#onUp = (e: PointerEvent) => {
		if (this.#drag?.id === e.pointerId) this.#endDrag(e.type === 'pointerup');
	};

	#endDrag(click: boolean) {
		const d = this.#drag;
		this.#drag = null;
		if (!d?.live) return;
		this.#model.letGo(performance.now());
		this.#wheel.reset();
		if (!click) return;
		this.#swallowClick = true;
		// the click follows its pointerup in the same task, or never
		setTimeout(() => (this.#swallowClick = false));
	}

	#onClick = (e: MouseEvent) => {
		if (!this.#swallowClick) return;
		this.#swallowClick = false;
		e.stopPropagation();
		e.preventDefault();
	};

	#onSelectStart = (e: Event) => {
		if (this.#drag) e.preventDefault();
	};

	#grab(now: number) {
		this.#stepping = prefersReducedMotion.current || prefs.gutter !== 'folders';
		this.#steps.reset();
		if (!this.#stepping && this.#start()) {
			this.#model.grab(now);
			this.#kick();
		}
	}

	#move(dx: number, now: number) {
		if (this.#stepping) {
			const n = this.#steps.take(dx, feel().stepPx);
			for (let i = 0; i < Math.abs(n); i++) this.#app.stepWindow(Math.sign(n));
		} else if (this.#start()) {
			const L = this.#app.layout;
			this.#model.paneW = L.widths[L.ws] ?? 1;
			this.#model.move(dx, now);
			this.#kick();
		}
	}

	#start(): boolean {
		if (this.pos !== null) return true;
		const app = this.#app;
		const N = app.panes.length;
		const k = computeK(app.stackW, N);
		if (N <= k) return false;
		this.#N = N;
		this.#W = app.stackW;
		this.#model.maxS = N - k;
		// a gesture step eases from a whole position, not from partway through a key step
		this.#model.reset(feel().snap === 'step' ? app.ws : this.#here());
		this.pos = this.#model.pos;
		this.shown.clear();
		this.#show([app.ws, app.ws + k - 1]);
		return true;
	}

	/** Returns `app.ws`, or a position partway there while a key step's
	    transition is still running. */
	#here(): number {
		const app = this.#app;
		const { ws, xs } = app.layout;
		const N = this.#N;
		for (const from of [ws - 1, ws + 1]) {
			if (from < 0 || from > this.#model.maxS) continue;
			const was = foldersAt(this.#W, app.stackH, N, from).xs;
			let j = 0;
			for (let i = 1; i < N; i++)
				if (Math.abs(xs[i]! - was[i]!) > Math.abs(xs[j]! - was[j]!)) j = i;
			const el = this.#el?.querySelector<HTMLElement>(`:scope > .pane[data-idx="${j}"]`);
			if (!el || xs[j] === was[j]) continue;
			const x = new DOMMatrixReadOnly(getComputedStyle(el).transform).m41;
			const e = (x - was[j]!) / (xs[j]! - was[j]!);
			if (e > 0.001 && e < 0.999) return from + e * (ws - from);
		}
		return ws;
	}

	#kick() {
		if (this.#raf) return;
		this.#last = performance.now();
		this.#raf = requestAnimationFrame(this.#tick);
	}

	#tick = (now: number) => {
		this.#raf = 0;
		const app = this.#app;
		if (this.pos === null) return;
		if (app.panes.length !== this.#N || app.stackW !== this.#W) return this.stop();
		const m = this.#model;
		const dt = Math.min(0.05, Math.max(0, now - this.#last) / 1000);
		this.#last = now;
		const lastT = this.#wheel.lastT;
		if (m.tracking() && !this.#drag && lastT !== null && now - lastT > feel().gapMs)
			m.release(now, lastT);
		const drawn = this.pos;
		m.frame(now, dt);
		this.#publish();
		if (this.pos === null) return;
		if (m.phase !== 'idle') this.#raf = requestAnimationFrame(this.#tick);
		else if (!Number.isInteger(m.pos)) this.#show(this.#visible());
		// Only ends once the whole position is drawn; ending on the frame that
		// snaps the last fraction of a px would ease that px by transition.
		else if (drawn === m.pos) this.stop();
		else this.#raf = requestAnimationFrame(this.#tick);
	};

	#publish() {
		const m = this.#model;
		this.pos = m.pos;
		const ws = Math.round(Math.max(0, Math.min(m.pos, m.maxS)));
		if (ws !== this.#app.ws) this.#app.glideTo(ws);
		if (this.pos === null) return;
		const [lo, hi] = this.#visible();
		const k = this.#N - m.maxS;
		if (m.phase === 'track') this.#show([lo, hi]);
		else if (m.phase === 'spring' || m.phase === 'tween')
			this.#show([Math.max(lo, m.target), Math.min(hi, m.target + k - 1)]);
	}

	#visible(): [number, number] {
		const m = this.#model;
		const lo = Math.floor(Math.max(0, Math.min(m.pos, m.maxS)));
		return [lo, Math.min(lo + 1, m.maxS) + this.#N - m.maxS - 1];
	}

	#show([lo, hi]: [number, number]) {
		for (let i = lo; i <= hi; i++) if (!this.shown.has(i)) this.shown.add(i);
	}
}
