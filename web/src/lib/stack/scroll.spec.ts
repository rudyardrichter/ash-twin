import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { TAB_H, layoutWidths } from './layout';
import {
	Glide,
	PANE_SCROLL,
	Steps,
	WheelReader,
	ease,
	placeAt,
	springStep,
	squeeze,
	type PaneScrollConfig
} from './scroll';
import { print, sanitize } from './tune';

const PANE_W = 560;
const with_ = (over: Partial<PaneScrollConfig> = {}): (() => PaneScrollConfig) => {
	const c = { ...PANE_SCROLL, ...over };
	return () => c;
};

function glide(over: Partial<PaneScrollConfig> = {}, maxS = 6, at = 2) {
	const g = new Glide(with_(over));
	g.maxS = maxS;
	g.paneW = PANE_W;
	g.reset(at);
	return g;
}

function settle(g: Glide, t: number, ms = 1000 / 60): number {
	for (let i = 0; i < 600 && g.phase !== 'idle'; i++) g.frame((t += ms), ms / 1000);
	return t;
}

describe('springStep', () => {
	const run = (damping: number, response = 0.32) => {
		let [pos, vel] = [0, 0];
		const path: number[] = [];
		for (let i = 0; i < 120; i++) {
			[pos, vel] = springStep(pos, vel, 1, 1 / 60, response, damping);
			path.push(pos);
		}
		return path;
	};

	it('lands without overshoot when damped past critical', () => {
		const path = run(1.02);
		expect(Math.max(...path)).toBeLessThanOrEqual(1);
		for (let i = 1; i < path.length; i++) expect(path[i]!).toBeGreaterThanOrEqual(path[i - 1]!);
		expect(path.at(-1)!).toBeCloseTo(1, 4);
	});

	it('rings below critical damping', () => {
		expect(Math.max(...run(0.6))).toBeGreaterThan(1.05);
	});

	it('settles about one response period in', () => {
		const path = run(1.02);
		const in95 = path.findIndex((p) => p > 0.95) / 60;
		expect(in95).toBeGreaterThan(0.2);
		expect(in95).toBeLessThan(0.45);
	});

	it('gives the same path for one long frame as for two short ones', () => {
		const [a] = springStep(0, 3, 1, 0.032, 0.32, 1.02);
		const [b1, v1] = springStep(0, 3, 1, 0.016, 0.32, 1.02);
		const [b] = springStep(b1, v1, 1, 0.016, 0.32, 1.02);
		expect(a).toBeCloseTo(b, 6);
	});
});

describe('release projection, settle', () => {
	function drag(g: Glide, px: number, ms: number, t = 1000) {
		g.grab(t);
		const n = Math.max(1, Math.round(ms / 8));
		for (let i = 1; i <= n; i++) g.move(px / n, t + (i * ms) / n);
		g.release(t + ms);
		return t + ms;
	}

	it('springs back from a slow drag under half a pane', () => {
		const g = glide();
		drag(g, 0.3 * PANE_W, 900);
		expect(g.target).toBe(2);
	});

	it('lands on the next pane from a slow drag past half', () => {
		const g = glide();
		drag(g, 0.6 * PANE_W, 900);
		expect(g.target).toBe(3);
	});

	it('carries a flick projectMs of its release velocity', () => {
		const g = glide();
		drag(g, 0.4 * PANE_W, 80);
		expect(g.vel).toBeCloseTo(5, 0);
		expect(g.target).toBe(Math.round(2.4 + g.vel * 0.15));
		expect(g.target).toBe(3);
	});

	it('caps a fling at maxFling panes from where the gesture started', () => {
		const g = glide({ maxFling: 2 }, 20, 2);
		drag(g, 0.5 * PANE_W, 16);
		expect(g.target).toBe(4);
	});

	it('never lands past either end', () => {
		const g = glide({}, 3, 2);
		drag(g, 0.5 * PANE_W, 16);
		expect(g.target).toBe(3);
		const h = glide({}, 3, 1);
		drag(h, -0.5 * PANE_W, 16);
		expect(h.target).toBe(0);
	});

	it('lands exactly on the target and rests', () => {
		const g = glide();
		const t = drag(g, 0.4 * PANE_W, 80);
		settle(g, t);
		expect(g.phase).toBe('idle');
		expect(g.pos).toBe(3);
		expect(g.vel).toBe(0);
	});

	it('does not fling a drag that held still before letting go', () => {
		const g = glide();
		g.grab(1000);
		for (let i = 1; i <= 10; i++) g.move(0.04 * PANE_W, 1000 + i * 8);
		g.letGo(1400);
		expect(g.target).toBe(2);
	});
});

describe('release projection, paged and free', () => {
	it('paged turns one page on a flick, whatever its speed', () => {
		const g = glide({ snap: 'paged' });
		g.grab(0);
		g.move(0.5 * PANE_W, 8);
		g.move(0.5 * PANE_W, 16);
		g.release(16);
		expect(g.target).toBe(3);
	});

	it('paged turns on distance past the threshold, and not short of it', () => {
		const g = glide({ snap: 'paged' });
		g.grab(0);
		g.move(0.25 * PANE_W, 500);
		g.release(900);
		expect(g.target).toBe(3);
		const h = glide({ snap: 'paged' });
		h.grab(0);
		h.move(0.1 * PANE_W, 500);
		h.release(900);
		expect(h.target).toBe(2);
	});

	it('free glides on friction and stops between panes', () => {
		const g = glide({ snap: 'free' });
		g.grab(0);
		for (let i = 1; i <= 8; i++) g.move(0.05 * PANE_W, i * 8);
		g.release(64);
		expect(g.phase).toBe('glide');
		settle(g, 64);
		expect(g.pos).toBeGreaterThan(2.4);
		expect(Number.isInteger(g.pos)).toBe(false);
	});

	it('free springs back inside the stack from past an end', () => {
		const g = glide({ snap: 'free' }, 3, 3);
		g.grab(0);
		for (let i = 1; i <= 8; i++) g.move(0.05 * PANE_W, i * 8);
		g.release(64);
		settle(g, 64);
		expect(g.pos).toBe(3);
	});
});

describe('the ends', () => {
	it('stretches past the first pane by less and less, never past rubberDim', () => {
		const g = glide({}, 4, 0);
		g.grab(0);
		g.move(-0.5 * PANE_W, 10);
		const a = g.pos;
		g.move(-5 * PANE_W, 20);
		expect(a).toBeLessThan(0);
		expect(a).toBeGreaterThan(-0.5);
		expect(g.pos).toBeLessThan(a);
		expect(g.pos).toBeGreaterThan(-PANE_SCROLL.rubberDim);
	});

	it('springs back to the first pane on release', () => {
		const g = glide({}, 4, 0);
		g.grab(0);
		g.move(-0.5 * PANE_W, 500);
		g.release(900);
		expect(g.target).toBe(0);
		settle(g, 900);
		expect(g.pos).toBe(0);
	});

	it('is a hard wall with no rubber', () => {
		const g = glide({ rubber: 0 }, 4, 4);
		g.grab(0);
		g.move(2 * PANE_W, 10);
		expect(g.pos).toBe(4);
	});

	it('picks up a grab past the end where the stack stands', () => {
		const g = glide({}, 4, 4);
		g.grab(0);
		g.move(1 * PANE_W, 10);
		const over = g.pos;
		g.release(500);
		g.frame(516, 0.016);
		const mid = g.pos;
		g.grab(520);
		expect(g.pos).toBe(mid);
		g.move(0, 528);
		expect(g.pos).toBeCloseTo(mid, 9);
		expect(over).toBeGreaterThan(4);
	});
});

describe('step snap', () => {
	it('eases one pane per stepPx over stepMs, as a key step does', () => {
		const g = glide({ snap: 'step' });
		g.grab(0);
		g.move(30, 0);
		expect(g.phase).toBe('idle');
		g.move(30, 0);
		expect(g.phase).toBe('tween');
		g.frame(90, 0.09);
		expect(g.pos).toBeCloseTo(2 + ease(0.5), 6);
		g.frame(180, 0.09);
		expect(g.pos).toBe(3);
		expect(g.phase).toBe('idle');
	});

	it('snaps a step that comes before the last one finished', () => {
		const g = glide({ snap: 'step' });
		g.grab(0);
		g.move(60, 0);
		g.move(60, 50);
		expect(g.pos).toBe(4);
		expect(g.phase).toBe('idle');
	});

	it('counts whole steps either way and keeps the rest', () => {
		const s = new Steps();
		expect(s.take(130, 60)).toBe(2);
		expect(s.take(-20, 60)).toBe(0);
		expect(s.take(-60, 60)).toBe(-1);
		expect(s.take(-10, 60)).toBe(0);
	});
});

describe('ease', () => {
	it('is CSS ease', () => {
		expect(ease(0)).toBeCloseTo(0, 4);
		expect(ease(1)).toBeCloseTo(1, 4);
		expect(ease(0.25)).toBeCloseTo(0.4085, 3);
		expect(ease(0.5)).toBeCloseTo(0.8024, 3);
	});
});

describe('lift detection', () => {
	interface Ev {
		dx: number;
		dy?: number;
		t: number;
	}
	const run = (dxs: number[], t0 = 1000, dy = 0): Ev[] =>
		dxs.map((dx, i) => ({ dx, dy, t: t0 + i * 8 }));
	const tail = (from: number, n: number) =>
		Array.from({ length: n }, (_, i) => from * 0.95 ** (i + 1));

	function feed(evs: Ev[], over: Partial<PaneScrollConfig> = {}, inner = false) {
		const f = with_(over);
		const g = new Glide(f);
		g.maxS = 10;
		g.paneW = PANE_W;
		g.reset(4);
		const r = new WheelReader(f);
		const claimed = evs.map((e) => r.read(e.dx, e.dy ?? 0, e.t, g, () => inner));
		return { g, r, claimed };
	}
	const finger = [2, 6, 14, 24, 30, 28];

	it('reads a flick and its inertia tail as one lift, and swallows the tail', () => {
		const evs = run([...finger, ...tail(28, 40)]);
		const { g } = feed(evs.slice(0, finger.length + 4));
		expect(g.phase).toBe('spring');
		const at = g.pos;
		const target = g.target;
		const rest = feed(evs);
		expect(rest.g.pos).toBe(at);
		expect(rest.g.target).toBe(target);
		expect(rest.claimed.every(Boolean)).toBe(true);
		expect(target).toBe(5);
	});

	it('keeps tracking a finger that slows to turn around, and follows it back', () => {
		const deltas = [10, 20, 30, 30, 20, 10, 4, 1, -2, -8, -16, -20];
		const { g } = feed(run(deltas));
		expect(g.phase).toBe('track');
		const sum = deltas.reduce((a, b) => a + b, 0);
		expect(g.pos).toBeCloseTo(4 + sum / PANE_W, 9);
	});

	it('takes the slowing for a lift when decayRatio lets any shrink count', () => {
		const slowing = run([10, 20, 30, 30, 20, 10, 4, 1]);
		expect(feed(slowing).g.phase).toBe('track');
		expect(feed(slowing, { decayRatio: 0 }).g.phase).toBe('spring');
	});

	it('never lifts a slow steady drag', () => {
		const { g } = feed(run(Array.from({ length: 60 }, () => 3)));
		expect(g.phase).toBe('track');
	});

	it('gives the stack back to fingers that push again in the tail', () => {
		const evs = run([...finger, ...tail(28, 10), 20, 30]);
		const { g } = feed(evs);
		expect(g.phase).toBe('track');
	});

	it('lets OS inertia move the stack in native momentum', () => {
		const evs = run([...finger, ...tail(28, 40)]);
		const { g } = feed(evs, { momentum: 'native' });
		expect(g.phase).toBe('track');
		const moved = [...finger, ...tail(28, 40)].reduce((a, b) => a + b, 0);
		expect(g.pos).toBeCloseTo(4 + moved / PANE_W, 9);
	});

	function merged(evs: Ev[], counts: number[]): Ev[] {
		const out: Ev[] = [];
		for (let i = 0, k = 0; i < evs.length; k++) {
			const group = evs.slice(i, (i += counts[k % counts.length]!));
			out.push({ dx: group.reduce((a, e) => a + e.dx, 0), t: group.at(-1)!.t });
		}
		return out;
	}
	const UNEVEN = [3, 2, 4, 2, 3];

	it('reads the lift in a tail that a slow page gets merged unevenly, and swallows the rest', () => {
		const all = run([...finger, ...tail(28, 60)]);
		const evs = [...all.slice(0, finger.length), ...merged(all.slice(finger.length), UNEVEN)];
		expect(feed(evs.slice(0, finger.length + 2)).g.phase).toBe('track');
		const { g } = feed(evs.slice(0, finger.length + 3));
		expect(g.phase).toBe('spring');
		const rest = feed(evs);
		expect(rest.g.pos).toBe(g.pos);
		expect(rest.g.target).toBe(g.target);
		expect(rest.claimed.every(Boolean)).toBe(true);
	});

	it('reads the lift after a merged event of fingers that still speed up', () => {
		const counts = [1, 5, 2, 2, 2, 2, 4, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1];
		const evs = merged(run([...finger, ...tail(28, 60)]).slice(0, 29), counts);
		expect(feed(evs).g.phase).toBe('spring');
	});

	it.each([60, 75, 90, 100, 144])(
		'lifts on the same event and swallows the tail at %i events a second and uneven times',
		(hz) => {
			const evs = [...finger, ...tail(28, 40)].map((dx, i) => ({
				dx,
				t: 1000 + (i * 1000) / hz + (i % 2 ? 1.5 : -1.5)
			}));
			expect(feed(evs.slice(0, finger.length + 2)).g.phase).toBe('track');
			const { g } = feed(evs.slice(0, finger.length + 3));
			expect(g.phase).toBe('spring');
			expect(feed(evs).g.pos).toBe(g.pos);
		}
	);

	const at = (dxs: number[], gaps: number[]): Ev[] => {
		let t = 1000;
		return dxs.map((dx, i) => ({ dx, t: (t += gaps[Math.min(i, gaps.length - 1)]!) }));
	};

	it('never lifts a wheel whose equal notches slow down or come at a steady pace', () => {
		const notches = Array.from({ length: 14 }, () => 100);
		expect(feed(at(notches, [25, 25, 33, 42, 50, 58, 60])).g.phase).toBe('track');
		expect(feed(at(notches, [92])).g.phase).toBe('track');
	});

	it('reads the lift when every other event merges four', () => {
		const all = run([...finger, ...tail(28, 60)]);
		const evs = [...all.slice(0, finger.length), ...merged(all.slice(finger.length), [1, 4])];
		const { g, claimed } = feed(evs);
		expect(g.phase).toBe('spring');
		expect(g.target).toBe(5);
		expect(claimed.every(Boolean)).toBe(true);
	});

	it('reads the lift when every event merges five', () => {
		const all = run([...finger, ...tail(28, 80)]);
		const evs = [...all.slice(0, finger.length), ...merged(all.slice(finger.length), [5])];
		expect(feed(evs).g.phase).toBe('spring');
	});

	it('swallows a merged tail whose spans are off by 1.5 ms after the lift', () => {
		const all = run([...finger, ...tail(28, 60)]);
		const lift = finger.length + 3;
		const evs = [...all.slice(0, finger.length), ...merged(all.slice(finger.length), UNEVEN)].map(
			(e, i) => (i < lift ? e : { ...e, t: e.t + (i % 2 ? 0.75 : -0.75) })
		);
		const { g } = feed(evs.slice(0, lift));
		expect(g.phase).toBe('spring');
		const rest = feed(evs);
		expect(rest.g.pos).toBe(g.pos);
		expect(rest.g.target).toBe(g.target);
	});

	it('gives the stack back by the second event of a steady push after a stop in the tail', () => {
		const flung = run([...finger, ...tail(28, 14)]);
		const push = run([30, 30], flung.at(-1)!.t + 50);
		expect(feed([...flung, ...push.slice(0, 1)]).g.phase).toBe('spring');
		expect(feed([...flung, ...push]).g.phase).toBe('track');
	});

	it('keeps tracking fingers that speed up at 90 events a second and uneven times', () => {
		const dxs = [2, 6, 14, 24, 30, 28, 26, 44, 40, 42, 44];
		const ts = [0, 11.1, 22.2, 33.3, 44.4, 55.5, 66.6, 80.2, 89.7, 100.8, 111.9];
		expect(feed(dxs.map((dx, i) => ({ dx, t: 1000 + ts[i]! }))).g.phase).toBe('track');
	});

	it('keeps tracking a finger that eases off, stops for a moment and pushes harder', () => {
		const evs = at(
			[4, 12, 28, 30, 28, 25, 22, 40, 45, 50],
			[16.7, 16.7, 16.7, 16.7, 16.7, 16.7, 16.7, 83, 16.7]
		);
		expect(feed(evs.slice(0, 8)).g.phase).toBe('track');
		expect(feed(evs).g.phase).toBe('track');
		const harder = evs.slice(0, 8).map((e, i) => (i === 7 ? { ...e, dx: 60 } : e));
		expect(feed(harder).g.phase).toBe('track');
	});

	it('lifts on the same event when the clock ticks once in two events', () => {
		const evs = run([...finger, ...tail(28, 40)]).map((e) => ({ ...e, t: e.t - (e.t % 16) }));
		expect(feed(evs.slice(0, finger.length + 2)).g.phase).toBe('track');
		expect(feed(evs.slice(0, finger.length + 3)).g.phase).toBe('spring');
	});

	it('keeps tracking a finger that slows to a stop on a slow page', () => {
		const slowing = Array.from({ length: 24 }, (_, i) => 30 * 0.7 ** i);
		expect(feed(run([...finger, ...slowing])).g.phase).toBe('track');
		expect(feed(merged(run([...finger, ...slowing]), UNEVEN)).g.phase).toBe('track');
	});

	it('never lifts a steady drag on a slow page', () => {
		const { g } = feed(merged(run(Array.from({ length: 60 }, () => 9)), UNEVEN));
		expect(g.phase).toBe('track');
	});

	it('releases at the last event when a quiet gap ends the gesture', () => {
		const evs = [...run([10, 10, 10, 10]), { dx: 0, dy: 12, t: 1300 }];
		const { g, claimed } = feed(evs);
		expect(g.phase).toBe('spring');
		expect(claimed.at(-1)).toBe(false);
	});
});

describe('the wheel axis', () => {
	function reader() {
		const f = with_();
		const g = new Glide(f);
		g.maxS = 10;
		g.paneW = PANE_W;
		g.reset(4);
		return { g, r: new WheelReader(f) };
	}

	it('never claims a vertical scroll', () => {
		const { g, r } = reader();
		for (let i = 0; i < 30; i++) expect(r.read(0, 12, 1000 + i * 8, g, () => false)).toBe(false);
		expect(g.phase).toBe('idle');
		expect(g.pos).toBe(4);
	});

	it('never claims a diagonal that leans vertical', () => {
		const { g, r } = reader();
		for (let i = 0; i < 30; i++) expect(r.read(5, 9, 1000 + i * 8, g, () => false)).toBe(false);
		expect(g.pos).toBe(4);
	});

	it('claims a diagonal that leans across', () => {
		const { g, r } = reader();
		expect(r.read(9, 4, 1000, g, () => false)).toBe(true);
		expect(g.phase).toBe('track');
	});

	it('leaves a sideways scroller its own gesture', () => {
		const { g, r } = reader();
		for (let i = 0; i < 10; i++) expect(r.read(2 + i, 0, 1000 + i * 8, g, () => true)).toBe(false);
		expect(g.pos).toBe(4);
	});

	it('hands a vertical scroll in a fling tail to the note', () => {
		const { g, r } = reader();
		let t = 1000;
		for (const dx of [2, 6, 14, 24, 30, 28, 26, 25, 24, 23, 22])
			r.read(dx, 0, (t += 8), g, () => false);
		expect(g.phase).toBe('spring');
		const claims = Array.from({ length: 10 }, () => r.read(0, 10, (t += 8), g, () => false));
		expect(claims.some(Boolean)).toBe(false);
	});

	it('hands even a slow vertical scroll in a fling tail to the note', () => {
		const { g, r } = reader();
		let t = 1000;
		for (const dx of [2, 6, 14, 24, 30, 28, 26, 25, 24, 23, 22])
			r.read(dx, 0, (t += 8), g, () => false);
		expect(g.phase).toBe('spring');
		const claims = [1, 2, 1, 3, 2, 1, 2].map((dy) => r.read(0, dy, (t += 8), g, () => false));
		expect(claims.some(Boolean)).toBe(false);
	});
});

describe('squeeze', () => {
	const W = 1440;
	const H = 900;
	const N = 6;
	const rest = (ws: number) =>
		layoutWidths({ W, H, N, ws, focus: ws, mode: 'folders', labels: [], tabScale: 1 });
	/** Copies the resting cascade and z from placement() in Stack.svelte; change both together. */
	const restMargin = (ws: number, i: number) => {
		const L = rest(ws);
		if (i >= ws && i < ws + L.k) return 0;
		const left = i < ws;
		const d = left ? ws - i : i - (ws + L.k) + 1;
		const n = left ? ws : N - (ws + L.k);
		return (Math.min(d, Math.min(n, L.vtabs)) - 1) * TAB_H;
	};
	const restZ = (ws: number, i: number) => {
		const L = rest(ws);
		if (i >= ws && i < ws + L.k) return 500;
		return 600 + Math.min(i < ws ? ws - i : i - (ws + L.k) + 1, 199);
	};

	it('is the resting layout at every whole position', () => {
		for (let ws = 0; ws <= 4; ws++) {
			const s = squeeze(W, H, N, ws);
			const L = rest(ws);
			for (let i = 0; i < N; i++) {
				const p = placeAt(s, i);
				expect(p.x).toBe(L.xs[i]);
				expect(p.w).toBe(L.widths[i]);
				expect(p.cascade).toBe(restMargin(ws, i));
				expect(p.z).toBe(restZ(ws, i));
				expect(p.gut).toBe(!(i >= ws && i < ws + L.k));
			}
		}
	});

	it('only changes the two panes crossing the window edges in width, away from the ends', () => {
		const a = squeeze(W, H, N, 2.3);
		const b = squeeze(W, H, N, 2.7);
		const resized = [...Array(N).keys()].filter((i) => placeAt(a, i).w !== placeAt(b, i).w);
		expect(resized).toEqual([2, 4]);
	});

	it('opens a gutter within one pane of an end, which resizes the window', () => {
		const a = squeeze(W, H, N, 0.3);
		const b = squeeze(W, H, N, 0.7);
		expect(placeAt(a, 1).w).not.toBe(placeAt(b, 1).w);
	});

	it('shifts the whole stack by the overshoot past either end', () => {
		const at0 = squeeze(W, H, N, 0);
		const past = squeeze(W, H, N, -0.2);
		const end = squeeze(W, H, N, 4);
		const beyond = squeeze(W, H, N, 4.1);
		const paneW = rest(0).widths[0]!;
		for (let i = 0; i < N; i++) {
			expect(placeAt(past, i).x - placeAt(at0, i).x).toBeCloseTo(0.2 * paneW, 9);
			expect(placeAt(past, i).w).toBe(placeAt(at0, i).w);
			expect(placeAt(beyond, i).x).toBeLessThan(placeAt(end, i).x);
		}
	});

	it('fades a note into its folder face as it leaves the window', () => {
		const faces = [2, 2.25, 2.5, 2.75, 3].map((p) => placeAt(squeeze(W, H, N, p), 2).face);
		expect(faces[0]).toBe(0);
		expect(faces.at(-1)).toBe(1);
		for (let i = 1; i < faces.length; i++) expect(faces[i]!).toBeGreaterThan(faces[i - 1]!);
	});
});

describe('the tuner', () => {
	const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

	it('prints PANE_SCROLL exactly as it is written in scroll.ts', () => {
		const src = readFileSync(here('./scroll.ts'), 'utf8');
		expect(src).toContain(print(PANE_SCROLL));
	});

	it('has the studio defaults, key for key', () => {
		const html = readFileSync(here('../../../../docs/mockups/pane-scroll.html'), 'utf8');
		const block = /const DEFAULTS = \{\n([\s\S]*?)\n\};/.exec(html)?.[1] ?? '';
		const studio = Object.fromEntries(
			block.split('\n').map((line) => {
				const [, k, v] = /^\t(\w+): (.+?),?$/.exec(line) ?? [];
				const value = /^'.*'$/.test(v ?? '')
					? v!.slice(1, -1)
					: v === 'true'
						? true
						: v === 'false'
							? false
							: Number(v);
				return [k, value];
			})
		);
		expect(studio).toEqual({ ...PANE_SCROLL });
	});

	it('drops unknown dials, wrong types, values off the studio range and choices not built', () => {
		const warn = console.warn;
		console.warn = () => {};
		try {
			expect(
				sanitize({
					response: 0.28,
					track: 'slide',
					snap: 'paged',
					bogus: 1,
					gain: '2',
					damping: NaN,
					stepPx: 0,
					maxFling: 9
				})
			).toEqual({ response: 0.28, snap: 'paged' });
		} finally {
			console.warn = warn;
		}
	});
});
