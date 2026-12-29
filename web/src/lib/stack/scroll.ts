// Touches no DOM. Key steps don't use this module; Stack.svelte's CSS
// transition animates them.

import { TAB_H, computeK, layoutWidths, type Layout } from './layout';

/* The studio, docs/mockups/pane-scroll.html, prints this block from its dials.
   Paste its output over it. */
export const PANE_SCROLL = {
	track: 'squeeze',
	gain: 1,
	axisRatio: 1.4,
	gapMs: 110,
	shiftWheel: true,
	dragHeaders: true,
	momentum: 'own',
	decayRun: 4,
	decayRatio: 0.8,
	velWindowMs: 70,
	snap: 'settle',
	projectMs: 150,
	maxFling: 8,
	pageThreshold: 0.2,
	flickVel: 1.5,
	friction: 0.997,
	response: 0.32,
	damping: 1.02,
	stepPx: 60,
	stepMs: 180,
	rubber: 0.55,
	rubberDim: 0.35,
	focus: 'clamp'
} as const;

/** The app builds neither the studio's `slide` track nor its `stay` focus, so
    a pasted block that picks either fails the type check here. */
export const TRACKS = ['squeeze'] as const;
export const MOMENTA = ['own', 'native'] as const;
export const SNAPS = ['settle', 'paged', 'free', 'step'] as const;
export const FOCI = ['clamp'] as const;
export type Track = (typeof TRACKS)[number];
export type Momentum = (typeof MOMENTA)[number];
export type Snap = (typeof SNAPS)[number];
export type FocusRule = (typeof FOCI)[number];

export interface PaneScrollConfig {
	track: Track;
	gain: number;
	axisRatio: number;
	gapMs: number;
	shiftWheel: boolean;
	dragHeaders: boolean;
	momentum: Momentum;
	decayRun: number;
	decayRatio: number;
	velWindowMs: number;
	snap: Snap;
	projectMs: number;
	maxFling: number;
	pageThreshold: number;
	flickVel: number;
	friction: number;
	response: number;
	damping: number;
	stepPx: number;
	stepMs: number;
	rubber: number;
	rubberDim: number;
	focus: FocusRule;
}

let current: PaneScrollConfig = PANE_SCROLL;
/** Read dials through this, not PANE_SCROLL, so the dev tuner's override applies. */
export const feel = (): PaneScrollConfig => current;
export function setFeel(next: PaneScrollConfig) {
	current = next;
}
/** Stack.svelte loads the tuner outside dev whenever this localStorage key exists. */
export const TUNE_KEY = 'ashtwin.paneScroll';

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function smooth(a: number, b: number, x: number) {
	const u = clamp((x - a) / (b - a), 0, 1);
	return u * u * (3 - 2 * u);
}

function bezier(x1: number, y1: number, x2: number, y2: number) {
	const at = (u: number, p1: number, p2: number) =>
		3 * (1 - u) * (1 - u) * u * p1 + 3 * (1 - u) * u * u * p2 + u * u * u;
	return (x: number) => {
		let lo = 0;
		let hi = 1;
		let u = x;
		for (let i = 0; i < 30; i++) {
			const v = at(u, x1, x2);
			if (Math.abs(v - x) < 1e-5) break;
			if (v < x) lo = u;
			else hi = u;
			u = (lo + hi) / 2;
		}
		return at(u, y1, y2);
	};
}
/** The CSS `ease` of Stack.svelte's pane transition, so a gesture step eases
    as a key step does. */
export const ease = bezier(0.25, 0.1, 0.25, 1);

/** Runs in 4ms substeps so a long frame can't make the spring diverge.
    `response` is the undamped period and `dt` the frame time, both in s. */
export function springStep(
	pos: number,
	vel: number,
	target: number,
	dt: number,
	response: number,
	damping: number
): [number, number] {
	const w = (2 * Math.PI) / response;
	for (let rem = dt; rem > 0; rem -= 0.004) {
		const h = Math.min(rem, 0.004);
		vel += (-w * w * (pos - target) - 2 * damping * w * vel) * h;
		pos += vel * h;
	}
	return [pos, vel];
}

export class Steps {
	#acc = 0;
	reset() {
		this.#acc = 0;
	}
	take(dxPx: number, stepPx: number): number {
		this.#acc += dxPx;
		const n = Math.trunc(this.#acc / stepPx);
		this.#acc -= n * stepPx;
		return n || 0;
	}
}

export interface Sink {
	grab(now: number): void;
	move(dxPx: number, now: number): void;
	release(now: number, ref?: number): void;
	tracking(): boolean;
	/** Whether a run of decaying deltas counts as the fingers lifting. */
	lifts(): boolean;
}

export type Phase = 'idle' | 'track' | 'spring' | 'glide' | 'tween';
interface Sample {
	t: number;
	s: number;
}
interface Tween {
	from: number;
	to: number;
	t0: number;
	ms: number;
}

/** `pos` and `target` are window positions in panes, `vel` is panes/s, and
    `paneW`, a reading pane's width in px, turns a gesture's px into panes. */
export class Glide implements Sink {
	pos = 0;
	vel = 0;
	target = 0;
	phase: Phase = 'idle';
	paneW = 1;
	maxS = 0;
	#feel: () => PaneScrollConfig;
	#raw = 0;
	#samples: Sample[] = [];
	#start = 0;
	#tween: Tween | null = null;
	#lastStep = -Infinity;
	#steps = new Steps();

	constructor(f: () => PaneScrollConfig) {
		this.#feel = f;
	}

	reset(pos: number) {
		this.halt();
		this.pos = pos;
		this.target = this.#start = clamp(Math.round(pos), 0, this.maxS);
	}

	halt() {
		this.phase = 'idle';
		this.vel = 0;
		this.#tween = null;
	}

	tracking() {
		return this.phase === 'track';
	}

	lifts() {
		const f = this.#feel();
		return f.momentum === 'own' && f.snap !== 'step';
	}

	grab(now: number) {
		const moving = this.phase === 'spring' || this.phase === 'tween';
		this.#start = moving ? this.target : clamp(Math.round(this.pos), 0, this.maxS);
		this.#steps.reset();
		if (this.#feel().snap === 'step') return;
		this.#raw = this.#grabRaw();
		this.#samples = [{ t: now, s: this.pos }];
		this.phase = 'track';
		this.#tween = null;
	}

	move(dxPx: number, now: number) {
		const f = this.#feel();
		if (f.snap === 'step') {
			const n = this.#steps.take(dxPx, f.stepPx);
			for (let i = 0; i < Math.abs(n); i++) {
				const from = this.phase === 'tween' ? this.target : Math.round(this.pos);
				this.stepTo(clamp(from + Math.sign(n), 0, this.maxS), now, f.stepMs);
			}
			return;
		}
		if (this.phase !== 'track') {
			this.#raw = this.#grabRaw();
			this.phase = 'track';
			this.#samples = [];
			this.#tween = null;
		}
		this.#raw += (dxPx * f.gain) / this.paneW;
		if (f.rubber <= 0) this.#raw = clamp(this.#raw, 0, this.maxS);
		this.pos = this.#rubberize(this.#raw);
		this.#samples.push({ t: now, s: this.pos });
		while (this.#samples.length > 2 && now - this.#samples[0]!.t > f.velWindowMs + 40)
			this.#samples.shift();
	}

	/** When the caller infers the release from a quiet gap, `ref` is the last
	    input's time. */
	release(now: number, ref = now) {
		if (this.phase !== 'track') return;
		const f = this.#feel();
		const v = this.#velocity(ref);
		this.vel = v;
		if (f.snap === 'free') {
			if (this.pos < 0 || this.pos > this.maxS) this.#springTo(clamp(this.pos, 0, this.maxS), v);
			else if (f.momentum === 'own') this.phase = 'glide';
			else this.halt();
		} else if (f.snap === 'paged') {
			const moved = this.pos - this.#start;
			let dir = 0;
			if (Math.abs(v) >= f.flickVel) dir = Math.sign(v);
			else if (Math.abs(moved) >= f.pageThreshold) dir = Math.sign(moved);
			this.#springTo(clamp(this.#start + dir, 0, this.maxS), v);
		} else {
			const flung = Math.round(this.pos + (v * f.projectMs) / 1000);
			const t = clamp(flung, this.#start - f.maxFling, this.#start + f.maxFling);
			this.#springTo(clamp(t, 0, this.maxS), v);
		}
	}

	/** A pointer released after a pause doesn't send a last move, so a paused
	    drag would otherwise fling on the velocity it had before it stopped. */
	letGo(now: number) {
		if (this.phase === 'track') this.#samples.push({ t: now, s: this.pos });
		this.release(now);
	}

	stepTo(t: number, now: number, ms: number) {
		if (t === this.pos && this.phase === 'idle') return;
		if (t === this.target && this.phase === 'tween') return;
		this.target = t;
		this.vel = 0;
		if (ms <= 0 || now - this.#lastStep < ms) {
			this.pos = t;
			this.halt();
		} else {
			this.#tween = { from: this.pos, to: t, t0: now, ms };
			this.phase = 'tween';
		}
		this.#lastStep = now;
	}

	/** `dt` is in seconds. */
	frame(now: number, dt: number) {
		const f = this.#feel();
		if (this.phase === 'glide') {
			this.vel *= Math.pow(f.friction, dt * 1000);
			this.pos += this.vel * dt;
			if (this.pos < 0 || this.pos > this.maxS)
				this.#springTo(clamp(this.pos, 0, this.maxS), this.vel);
			else if (Math.abs(this.vel) < 0.03) this.halt();
		} else if (this.phase === 'spring') {
			[this.pos, this.vel] = springStep(this.pos, this.vel, this.target, dt, f.response, f.damping);
			if (Math.abs(this.pos - this.target) < 4e-4 && Math.abs(this.vel) < 0.02) {
				this.pos = this.target;
				this.halt();
			}
		} else if (this.phase === 'tween' && this.#tween) {
			const tw = this.#tween;
			const u = clamp((now - tw.t0) / tw.ms, 0, 1);
			this.pos = u >= 1 ? tw.to : lerp(tw.from, tw.to, ease(u));
			if (u >= 1) this.halt();
		}
		if (this.phase === 'spring' || this.phase === 'glide') {
			const lim = f.rubber > 0 ? f.rubberDim : 0;
			if (this.pos < -lim || this.pos > this.maxS + lim) {
				this.pos = clamp(this.pos, -lim, this.maxS + lim);
				this.vel = 0;
				if (this.phase === 'glide') this.#springTo(clamp(this.pos, 0, this.maxS), 0);
			}
		}
	}

	#springTo(t: number, v: number) {
		this.target = t;
		this.vel = v;
		this.phase = 'spring';
		this.#tween = null;
	}

	#velocity(ref: number): number {
		const win = this.#feel().velWindowMs;
		let pts = this.#samples.filter((p) => p.t <= ref && ref - p.t <= win);
		if (pts.length < 2)
			pts = this.#samples.filter((p) => p.t <= ref && ref - p.t <= 2 * win).slice(-2);
		const a = pts[0];
		const b = pts.at(-1);
		if (pts.length < 2 || !a || !b) return 0;
		const dt = (b.t - a.t) / 1000;
		return dt > 0.004 ? (b.s - a.s) / dt : 0;
	}

	#rb(x: number) {
		const { rubber: c, rubberDim: d } = this.#feel();
		return c <= 0 ? 0 : (1 - 1 / ((x * c) / d + 1)) * d;
	}
	#rbInv(y: number) {
		const { rubber: c, rubberDim: d } = this.#feel();
		if (c <= 0) return 0;
		return (d / c) * (1 / (1 - Math.min(y, d * 0.999) / d) - 1);
	}
	#rubberize(r: number) {
		if (r < 0) return -this.#rb(-r);
		return r > this.maxS ? this.maxS + this.#rb(r - this.maxS) : r;
	}
	// rbInv diverges near rubberDim, so a grab past the end is clamped short of it
	#grabRaw() {
		const d = this.#feel().rubberDim * 0.6;
		const s = clamp(this.pos, -d, this.maxS + d);
		if (s < 0) return -this.#rbInv(-s);
		return s > this.maxS ? this.maxS + this.#rbInv(s - this.maxS) : s;
	}
}

export type Axis = 'x' | 'y' | null;
interface Run {
	lastT: number;
	axis: Axis;
	ax: number;
	ay: number;
	n: number;
	/** consecutive deltas shrinking as OS inertia does */
	run: number;
	lastAbs: number;
	/** how many PACE_MS of events the last delta sums */
	lastN: number;
	peak: number;
	dir: number;
	/** the lift was inferred; later events that fit the OS inertia tail are swallowed */
	released: boolean;
	inner: boolean | null;
}
const fresh = (now: number): Run => ({
	lastT: now,
	axis: null,
	ax: 0,
	ay: 0,
	n: 0,
	run: 0,
	lastAbs: 0,
	lastN: 1,
	peak: 0,
	dir: 0,
	released: false,
	inner: null
});

/** The shortest time between a trackpad's wheel events. */
const PACE_MS = 1000 / 120;

/** Wheel events have no phase, so read() infers the lift. OS inertia keeps
    about 95% of each delta and never reverses; the deltas of a finger slowing
    to stop or turn shrink faster. */
export class WheelReader {
	#run: Run | null = null;
	#feel: () => PaneScrollConfig;

	constructor(f: () => PaneScrollConfig) {
		this.#feel = f;
	}

	get lastT(): number | null {
		return this.#run?.lastT ?? null;
	}

	reset() {
		this.#run = null;
	}

	/** `dx` and `dy` are px. `inner` returns whether the pointer is over
	    something that scrolls sideways itself. Returns true when the caller
	    must cancel the event. */
	read(dx: number, dy: number, now: number, sink: Sink, inner: () => boolean): boolean {
		const f = this.#feel();
		let g = this.#run;
		if (!g || now - g.lastT > f.gapMs) {
			if (sink.tracking()) sink.release(now, g ? g.lastT : now);
			g = this.#run = fresh(now);
		}
		// A vertical event means new fingers scrolling a note. While tracking, a
		// small one is only a sideways swipe's wobble; in a swallowed tail, none is.
		const vertical = Math.abs(dy) > f.axisRatio * Math.abs(dx);
		if (g.axis === 'x' && vertical && (g.released || Math.abs(dy) >= 4)) {
			if (sink.tracking()) sink.release(now, g.lastT);
			g = this.#run = fresh(now);
		}
		const span = now - g.lastT;
		g.lastT = now;
		if (g.axis === null) {
			const open = g;
			const across = () => (open.inner ??= inner());
			g.ax += Math.abs(dx);
			g.ay += Math.abs(dy);
			if (g.ax + g.ay < 3) return Math.abs(dx) > Math.abs(dy) && !across();
			if (g.ax > f.axisRatio * g.ay && !across()) {
				const ax = g.ax;
				g = this.#begin(now, sink);
				dx = Math.sign(dx || 1) * ax;
			} else g.axis = 'y';
		}
		if (g.axis !== 'x') return false;
		const a = Math.abs(dx);
		const sgn = Math.sign(dx);
		// A slow page gets several wheel events merged into one, their deltas summed.
		// A span that changed while the delta didn't is a finger or wheel at another pace.
		const n = Math.max(1, Math.round(span / PACE_MS));
		const whole = Math.abs(span / PACE_MS - n) < 0.25;
		const scaled = (g.lastAbs * n) / g.lastN;
		// After the lift a tail event's span need not be a whole count.
		const merged =
			(whole || g.released) &&
			(n > g.lastN ? a > g.lastAbs : n < g.lastN && a <= scaled * 1.05 + 0.5);
		const was = merged ? scaled : g.lastAbs;
		// A push after a stop also reads as merged. Kept at the last count, its
		// delta is small, and the push's next event is too large for the tail.
		const [keptAbs, keptN] = merged && n > g.lastN ? [(a * g.lastN) / n, g.lastN] : [a, n];
		const reversed = sgn !== 0 && g.dir !== 0 && sgn !== g.dir;
		if (g.released) {
			if (!reversed && (a < 3 || a <= was * 1.05 + 0.5)) {
				g.lastAbs = keptAbs;
				g.lastN = keptN;
				return true;
			}
			g = this.#begin(now, sink);
		}
		if (sgn) g.dir = sgn;
		if (reversed) {
			g.run = 0;
			g.peak = 0;
		} else if (sink.lifts() && g.n >= 2) {
			const one = a < g.lastAbs && a >= g.lastAbs * f.decayRatio;
			const here = a * g.lastN;
			const last = g.lastAbs * n;
			// Sums of 3 or more tail events shrink faster than decayRatio, so equal
			// counts of 3 or more compare as rates too.
			const rates = merged || (whole && n === g.lastN && n >= 3);
			// A stop and a harder push also give a longer span and a larger delta.
			const stop = n > 6 && n > 3 * g.lastN;
			// decayRatio is per 1/60 s over merged events, and never less than per event.
			const many =
				rates &&
				!stop &&
				here < last &&
				here >= last * f.decayRatio ** Math.max(1, (n + g.lastN) / 4);
			g.run = one || many ? g.run + 1 : 0;
			if (g.run >= f.decayRun && g.peak > 8) {
				g.lastAbs = keptAbs;
				g.lastN = keptN;
				sink.move(dx, now);
				sink.release(now);
				g.released = true;
				return true;
			}
		}
		g.n++;
		g.lastAbs = a;
		g.lastN = n;
		g.peak = Math.max(g.peak, a);
		sink.move(dx, now);
		return true;
	}

	#begin(now: number, sink: Sink): Run {
		const g = (this.#run = fresh(now));
		g.axis = 'x';
		sink.grab(now);
		return g;
	}
}

export const foldersAt = (W: number, H: number, N: number, ws: number): Layout =>
	layoutWidths({ W, H, N, ws, focus: ws, mode: 'folders', labels: [], tabScale: 1 });

export const paneWidth = (L: Layout) => L.widths[L.ws] ?? 0;
const inWindow = (L: Layout, i: number) => i >= L.ws && i < L.ws + L.k;
const depth = (L: Layout, i: number) => (i < L.ws ? L.ws - i : i - (L.ws + L.k) + 1);
export const cascade = (L: Layout, i: number) =>
	inWindow(L, i) ? 0 : (Math.min(depth(L, i), L.vtabs) - 1) * TAB_H;

/** Every pane is lerped between the layouts at the whole positions either
    side, which is where a key step's transition places it. */
export interface Squeeze {
	A: Layout;
	B: Layout;
	t: number;
	at: number;
	ws: number;
	shift: number;
	N: number;
}

export function squeeze(W: number, H: number, N: number, pos: number): Squeeze {
	const maxS = Math.max(0, N - computeK(W, N));
	const at = clamp(pos, 0, maxS);
	const i0 = Math.floor(at);
	const t = at - i0;
	const A = foldersAt(W, H, N, i0);
	// B must be A at a whole position, or a pane's z differs from the resting stack's
	const B = t > 0 ? foldersAt(W, H, N, Math.min(i0 + 1, maxS)) : A;
	return { A, B, t, at, ws: Math.round(at), shift: -(pos - at) * paneWidth(A), N };
}

export interface Placed {
	x: number;
	w: number;
	cascade: number;
	z: number;
	pres: number;
	gut: boolean;
	face: number;
	castsLeft: boolean;
	castsRight: boolean;
}

export function placeAt(s: Squeeze, i: number): Placed {
	const { A, B, t } = s;
	const inA = inWindow(A, i);
	const inB = inWindow(B, i);
	const pres = lerp(+inA, +inB, t);
	const gut = pres < 0.5;
	return {
		x: lerp(A.xs[i]!, B.xs[i]!, t) + s.shift,
		w: lerp(A.widths[i]!, B.widths[i]!, t),
		cascade: lerp(cascade(A, i), cascade(B, i), t),
		// a pane leaving the window passes behind the gutter's sheets
		z: inB ? 500 : inA ? 600 : 600 + Math.min(depth(B, i), 199),
		pres,
		gut,
		face: 1 - smooth(0.2, 0.85, pres),
		castsLeft: !gut && i === s.ws && s.ws > 0,
		castsRight: !gut && i === s.ws + A.k - 1 && s.ws + A.k < s.N
	};
}
