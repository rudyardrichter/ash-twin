const TAU = Math.PI * 2;

export type Pt = [number, number];

interface Poly {
	pts: Pt[];
	close: boolean;
}

export interface Glyph {
	verts: Pt[];
	polys: Poly[];
	/** The glyph's place on its curve, before the hand's jitter. */
	ox: number;
	oy: number;
	th: number;
	s: number;
}

export interface Link {
	pa: Pt;
	pb: Pt;
}

export interface Thread {
	glyphs: Glyph[];
	links: Link[];
	/** The stroke from the host glyph to a branch's first; null on the trunk. */
	tie: Link | null;
}

/** px per unit of a glyph's outline (the hexagons have radius 1). */
export const K = 1.8;
const STEP = 3.2 * K;
const HAND = 0.45;
/** The start radius and unwind of the golden spiral: φ per quarter turn. */
const C0 = 2;
const B = 0.306;
const DIR = 1;
/** Widening a band past `POLE_X + POLE_INSET` doesn't move any writing. */
export const POLE_X = 420;
export const POLE_INSET = 120;
export const poleX = (w: number) => Math.min(POLE_X, w - POLE_INSET);
/** The writing only depends on a band's width through `poleX`. Rounding up
    means the layout changes on few frames of a resize. */
export const bandOf = (w: number) => Math.min(POLE_X + POLE_INSET, Math.ceil(w / 64) * 64);
const LEAVE = (45 * Math.PI) / 180;
const BRANCH_RHO = 2;
const BRANCH_MAX = 60;
/** Placement is quadratic in sentence count. */
const MAX_BRANCHES = 16;
const HALF = 1.5 * K;
const GAP = K;
/** Trunk kept clear of branches past the fixed part, for the title. A title
    past about 190 characters can run into a branch. */
const RESERVE = 256 * STEP;

function xmur3(str: string): () => number {
	let h = 1779033703 ^ str.length;
	for (let i = 0; i < str.length; i++) {
		h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
		h = (h << 13) | (h >>> 19);
	}
	return () => {
		h = Math.imul(h ^ (h >>> 16), 2246822507);
		h = Math.imul(h ^ (h >>> 13), 3266489909);
		h ^= h >>> 16;
		return h >>> 0;
	};
}

function mulberry32(a: number): () => number {
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const rng = (seed: string) => mulberry32(xmur3(seed)());
const pick01 = (seed: string) => rng(seed)();

function gauss(rand: () => number): number {
	const u = 1 - rand();
	const v = rand();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v);
}

const pol = (r: number, a: number): Pt => [r * Math.cos(a), r * Math.sin(a)];
const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];
const mul = (a: Pt, k: number): Pt => [a[0] * k, a[1] * k];
const unit = (a: Pt): Pt => mul(a, 1 / Math.hypot(a[0], a[1]));
function turn(p: Pt, c: Pt, ang: number): Pt {
	const v = sub(p, c);
	const cs = Math.cos(ang);
	const sn = Math.sin(ang);
	return [c[0] + v[0] * cs - v[1] * sn, c[1] + v[0] * sn + v[1] * cs];
}
const poly = (pts: Pt[], close: boolean): Poly => ({ pts, close });
const at = (pts: Pt[], idx: number[]) => idx.map((i) => pts[i - 1]!);

// y is down. Square corners clockwise from bottom-right; hexagon from the bottom.
const SQ = [0, 1, 2, 3].map((i) => pol(Math.SQRT1_2, Math.PI / 4 + (Math.PI / 2) * i));
const PENT = [1, 2, 3, 4, 5].map((n) => pol(Math.sqrt(0.5 + Math.sqrt(5) / 10), (TAU * n) / 5));
const HEX = [1, 2, 3, 4, 5, 6].map((n) => pol(1, Math.PI / 6 + (Math.PI / 3) * n));

const CORE = [
	poly(at(SQ, [2, 3, 4, 1]), false),
	poly(at(SQ, [1, 2, 3, 4]), false),
	poly(at(SQ, [4, 1, 2, 3]), false),
	poly(at(SQ, [1, 2, 3, 4]), true),
	poly(PENT.slice(), true),
	poly(at(HEX, [2, 3, 4]), false),
	poly(at(HEX, [1, 2, 3]), false),
	poly(at(HEX, [2, 3, 4, 5]), false),
	poly(at(HEX, [1, 2, 3, 4]), false),
	poly(at(HEX, [6, 1, 2, 3]), false),
	poly(at(HEX, [1, 2, 3, 4, 5]), false),
	poly(at(HEX, [6, 1, 2, 3, 4]), false),
	poly(at(HEX, [1, 2, 3, 4, 5, 6]), false),
	poly(at(HEX, [6, 1, 2, 3, 4, 5]), false),
	poly(at(HEX, [5, 6, 1, 2, 3, 4]), false),
	poly(at(HEX, [1, 2, 3, 4, 5, 6]), true)
];

/** A square on the outside of the edge from A to B. */
const square = (A: Pt, B: Pt) =>
	poly([A, B, turn(A, B, Math.PI / 2), turn(B, A, -Math.PI / 2)], true);
function spikePt(A: Pt, B: Pt, C: Pt, len = 0.75): Pt {
	return sub(B, mul(unit(add(unit(sub(A, B)), unit(sub(C, B)))), len));
}
const spike = (A: Pt, B: Pt, C: Pt) => poly([B, spikePt(A, B, C)], false);
const horns = (A: Pt, B: Pt, C: Pt, D: Pt) =>
	poly([spikePt(A, B, C), B, C, spikePt(B, C, D)], false);
const P = (n: number, idx: number[]) => at(CORE[n]!.pts, idx);
const P3 = (n: number, idx: number[]) => P(n, idx) as [Pt, Pt, Pt];
const P4 = (n: number, idx: number[]) => P(n, idx) as [Pt, Pt, Pt, Pt];
const PENT_RIGHT = (() => {
	const r = 1 / (2 * Math.sin(Math.PI / 5));
	const pts = [1, 2, 3, 4, 5].map((n) => pol(r, (TAU * n) / 5));
	const minx = Math.min(...pts.map((p) => p[0]));
	return poly(
		pts.map((p) => add(p, [Math.sqrt(3) / 2 - minx, 0])),
		true
	);
})();

/** A glyph's distinct vertices, and its strokes as indices into them, so a
    vertex two strokes share jitters once. */
interface Shape {
	verts: Pt[];
	strokes: { idx: number[]; close: boolean }[];
}

function glyph(core: Poly, ann: Poly | null = null, k = 1): Shape {
	const verts: Pt[] = [];
	const seen = new Map<string, number>();
	const strokes = [core, ann]
		.filter((p): p is Poly => p !== null)
		.map((p) => ({
			close: p.close,
			idx: p.pts.map((q) => {
				const v = mul(q, k);
				const key = v[0].toFixed(6) + ',' + v[1].toFixed(6);
				let i = seen.get(key);
				if (i === undefined) seen.set(key, (i = verts.push(v) - 1));
				return i;
			})
		}));
	return { verts, strokes };
}

const GLYPHS: Shape[] = [
	...CORE.map((c) => glyph(c)),
	glyph(CORE[3]!, square(...(P(3, [3, 4]) as [Pt, Pt])), 0.7),
	glyph(CORE[7]!, square(...(P(7, [3, 4]) as [Pt, Pt])), 0.9),
	glyph(CORE[9]!, square(...(P(9, [1, 2]) as [Pt, Pt])), 0.9),
	glyph(CORE[10]!, square(...(P(10, [4, 5]) as [Pt, Pt])), 0.9),
	glyph(CORE[11]!, square(...(P(11, [1, 2]) as [Pt, Pt])), 0.9),
	glyph(CORE[15]!, square(...(P(15, [6, 1]) as [Pt, Pt])), 0.9),
	glyph(CORE[0]!, spike(...P3(0, [2, 3, 4]))),
	glyph(CORE[1]!, spike(...P3(1, [1, 2, 3]))),
	glyph(CORE[2]!, spike(...P3(2, [2, 3, 4]))),
	glyph(CORE[4]!, spike(...P3(4, [3, 4, 5]))),
	glyph(CORE[4]!, spike(...P3(4, [5, 1, 2]))),
	glyph(CORE[4]!, spike(...P3(4, [4, 5, 1]))),
	glyph(CORE[0]!, horns(...P4(0, [1, 2, 3, 4]))),
	glyph(CORE[1]!, horns(...P4(1, [1, 2, 3, 4]))),
	glyph(CORE[2]!, horns(...P4(2, [1, 2, 3, 4]))),
	glyph(CORE[3]!, horns(...P4(3, [3, 4, 1, 2]))),
	glyph(CORE[15]!, PENT_RIGHT, 0.65)
];

const RANKS = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function glyphIndex(ch: string): number {
	const c = ch.toLowerCase();
	const r = RANKS.indexOf(c);
	if (r >= 0) return (r * 7 + 3) % GLYPHS.length;
	return Math.floor(pick01('ch|' + c) * GLYPHS.length);
}

export const GLYPH_COUNT = GLYPHS.length;

interface Curve {
	at(s: number): { x: number; y: number; th: number };
}

/** A curve of curvature `kappa(s)`, integrated from (x0, y0) heading th0. */
function trace(
	kappa: (s: number) => number,
	length: number,
	x0: number,
	y0: number,
	th0: number,
	ds = 0.5
): Curve {
	const n = Math.ceil(length / ds) + 2;
	const xs = new Float64Array(n);
	const ys = new Float64Array(n);
	const ths = new Float64Array(n);
	let x = x0;
	let y = y0;
	let th = th0;
	for (let i = 0; i < n; i++) {
		xs[i] = x;
		ys[i] = y;
		ths[i] = th;
		// the midpoint heading, so the stored heading is the tangent at its sample
		const dth = kappa(i * ds + ds / 2) * ds;
		x += Math.cos(th + dth / 2) * ds;
		y += Math.sin(th + dth / 2) * ds;
		th += dth;
	}
	return {
		at(s) {
			const f = Math.max(0, Math.min(n - 1, s / ds));
			const i = Math.floor(f);
			const t = f - i;
			const j = Math.min(i + 1, n - 1);
			return {
				x: xs[i]! + (xs[j]! - xs[i]!) * t,
				y: ys[i]! + (ys[j]! - ys[i]!) * t,
				th: ths[i]! + (ths[j]! - ths[i]!) * t
			};
		}
	};
}

const columns = (n: number, s0 = 0) => Array.from({ length: n }, (_, i) => s0 + i * STEP);

function layout(chars: string[], cols: number[], curve: Curve, seed: string): Glyph[] {
	return chars.map((ch, i) => {
		const s = cols[i]!;
		const p = curve.at(s);
		const rand = rng(`${seed}|hw|${i}`);
		const tx = ((K * HAND) / 8) * gauss(rand);
		const ty = ((K * HAND) / 8) * gauss(rand);
		const cs = Math.cos(p.th);
		const sn = Math.sin(p.th);
		const g = GLYPHS[glyphIndex(ch)]!;
		const verts = g.verts.map((v): Pt => {
			const X = (v[0] + (HAND / 20) * gauss(rand)) * K;
			const Y = (v[1] + (HAND / 20) * gauss(rand)) * K;
			return [p.x + tx + X * cs - Y * sn, p.y + ty + X * sn + Y * cs];
		});
		const polys = g.strokes.map((q) =>
			poly(
				q.idx.map((j) => verts[j]!),
				q.close
			)
		);
		return { verts, polys, ox: p.x, oy: p.y, th: p.th, s };
	});
}

/** The nearest pair of vertices, one from each glyph. */
function link(a: Glyph, b: Glyph): Link {
	let best = Infinity;
	let pa = a.verts[0]!;
	let pb = b.verts[0]!;
	for (const u of a.verts)
		for (const v of b.verts) {
			const d = (u[0] - v[0]) ** 2 + (u[1] - v[1]) ** 2;
			if (d < best) {
				best = d;
				pa = u;
				pb = v;
			}
		}
	return { pa, pb };
}

const chain = (glyphs: Glyph[]) => glyphs.slice(1).map((g, i) => link(glyphs[i]!, g));

interface Sample {
	x: number;
	y: number;
	s: number;
}

function sample(c: Curve, len: number): Sample[] {
	const out: Sample[] = [];
	for (let s = 0; s <= len; s += K) {
		const p = c.at(s);
		out.push({ x: p.x, y: p.y, s });
	}
	return out;
}

const shapes = new Map<string, { curve: Curve; pts: Sample[] }>();

function shape(full: number, sense: number) {
	const key = `${full}|${sense}`;
	let sh = shapes.get(key);
	if (!sh) {
		const len = full * STEP + K * 2;
		const rho = (s: number) => Math.max(BRANCH_RHO, BRANCH_RHO + B * (len - s));
		const curve = trace((s) => -sense / rho(s), len, 0, 0, 0);
		shapes.set(key, (sh = { curve, pts: sample(curve, len) }));
	}
	return sh;
}

/** A rotation by `ang` then a move by (dx, dy). */
interface Frame {
	cs: number;
	sn: number;
	dx: number;
	dy: number;
}

const frame = (ang: number, dx: number, dy: number): Frame => ({
	cs: Math.cos(ang),
	sn: Math.sin(ang),
	dx,
	dy
});

function placed(c: Curve, f: Frame): Curve {
	const ang = Math.atan2(f.sn, f.cs);
	return {
		at(s) {
			const p = c.at(s);
			return {
				x: p.x * f.cs - p.y * f.sn + f.dx,
				y: p.x * f.sn + p.y * f.cs + f.dy,
				th: p.th + ang
			};
		}
	};
}

const moved = (pts: Sample[], f: Frame): Sample[] =>
	pts.map((p) => ({
		x: p.x * f.cs - p.y * f.sn + f.dx,
		y: p.x * f.sn + p.y * f.cs + f.dy,
		s: p.s
	}));

/** Outside the square of half-side `r` around (cx, cy) counts as taken, so a
    branch is cut where it leaves the square. */
function occupancy(cx: number, cy: number, r: number) {
	const cell = 2 * HALF + GAP;
	const near = cell * cell;
	const side = Math.ceil((2 * r) / cell) + 1;
	const x0 = cx - r;
	const y0 = cy - r;
	const head = new Int32Array(side * side).fill(-1);
	let next = new Int32Array(1024);
	let xs = new Float64Array(1024);
	let ys = new Float64Array(1024);
	let ss = new Float64Array(1024);
	let ids = new Int32Array(1024);
	let n = 0;
	const grow = <T extends Int32Array | Float64Array>(a: T): T => {
		const b = new (a.constructor as new (n: number) => T)(a.length * 2);
		b.set(a);
		return b;
	};
	return {
		add(pts: Sample[], id: number) {
			for (const p of pts) {
				const ix = Math.floor((p.x - x0) / cell);
				const iy = Math.floor((p.y - y0) / cell);
				if (ix < 0 || iy < 0 || ix >= side || iy >= side) continue;
				if (n === next.length) {
					next = grow(next);
					xs = grow(xs);
					ys = grow(ys);
					ss = grow(ss);
					ids = grow(ids);
				}
				const c = iy * side + ix;
				xs[n] = p.x;
				ys[n] = p.y;
				ss[n] = p.s;
				ids[n] = id;
				next[n] = head[c]!;
				head[c] = n++;
			}
		},
		/** The arc length of the first of `pts`, moved by `f`, too close to a laid
		    sample, skipping the host's samples near the fork. */
		hit(pts: Sample[], f: Frame, host: number, skip: number, s0: number): number {
			for (const p of pts) {
				const x = p.x * f.cs - p.y * f.sn + f.dx;
				const y = p.x * f.sn + p.y * f.cs + f.dy;
				const ix = Math.floor((x - x0) / cell);
				const iy = Math.floor((y - y0) / cell);
				if (ix < 0 || iy < 0 || ix >= side || iy >= side) return p.s;
				for (let gy = Math.max(iy - 1, 0); gy <= Math.min(iy + 1, side - 1); gy++)
					for (let gx = Math.max(ix - 1, 0); gx <= Math.min(ix + 1, side - 1); gx++)
						for (let q = head[gy * side + gx]!; q >= 0; q = next[q]!) {
							if (ids[q] === host && Math.abs(ss[q]! - s0) < skip) continue;
							if ((x - xs[q]!) ** 2 + (y - ys[q]!) ** 2 < near) return p.s;
						}
			}
			return Infinity;
		}
	};
}

const nonSpace = (s: string) => [...s].filter((c) => !/\s/.test(c));

function base64(text: string): string {
	return btoa(Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join(''));
}

export interface Record {
	/** Author and creation time, which don't change as the title is typed. */
	fixed: string;
	title: string;
}

/** The glyphs that never re-spell as the title is typed: whole base64 quanta of
    the fixed part and its newline. */
function stableGlyphs(fixed: string): number {
	return fixed ? Math.floor(new TextEncoder().encode(fixed + '\n').length / 3) * 4 : 0;
}

/** The fixed part, then the title, so typing the title appends. The newline is
    written with no title too, or titling a note would re-spell its tail. */
export function spelled(r: Record): string {
	const text = r.fixed ? `${r.fixed}\n${r.title}` : r.title;
	return text.trim() ? base64(text) : '';
}

interface Host {
	glyphs: Glyph[];
	sense: number;
	/** Reserved length in glyphs, which fork sites are drawn from. */
	slots: number;
}

const lengthOf = (glyphs: number) => Math.max((glyphs - 1) * STEP, 1) + STEP * 2 + 4;

function spineOf(seed: string, reach: number, w: number, h: number): Curve {
	const kappa = (s: number) => DIR / (C0 + B * s);
	// the trace starts C0 from the origin heading right, so the pole is its first
	// center of curvature
	const raw = trace(kappa, reach, 0, -DIR * C0, 0);
	return placed(raw, frame(TAU * pick01(`${seed}|rot`), poleX(w), h / 2));
}

/** The record, one glyph per spelled character, on a band `w` by `h`. */
export function trunk(r: Record, seed: string, w: number, h: number): Thread {
	const chars = [...spelled(r)];
	const glyphs = layout(
		chars,
		columns(chars.length),
		spineOf(seed, lengthOf(chars.length), w, h),
		seed
	);
	return { glyphs, links: chain(glyphs), tie: null };
}

/**
 * Sentences of the body as branches forking off the record's fixed part or an
 * earlier branch; a sentence with no room gets none. A sentence only moves the
 * sentences after it.
 */
export function branches(
	fixed: string,
	body: string,
	seed: string,
	w: number,
	h: number
): Thread[] {
	const span = stableGlyphs(fixed);
	if (span < 2) return [];
	// the title's length doesn't move any branch
	const reach = span * STEP + RESERVE;
	const spine = spineOf(seed, reach, w, h);
	const lead = [...base64(fixed + '\n')].slice(0, span);
	const glyphs = layout(lead, columns(span), spine, seed);
	const out: Thread[] = [];
	const px = poleX(w);
	// a branch only counts as shown left of here, so widening a band past this
	// moves none
	const right = px + POLE_INSET;
	const occ = occupancy(px, h / 2, C0 + B * reach + BRANCH_MAX * STEP + 4 * K);
	occ.add(sample(spine, reach), 0);
	const hosts: Host[] = [{ glyphs, sense: DIR, slots: span }];
	const s0 = STEP;
	const skip = (2 * HALF + GAP) / Math.sin(LEAVE) + K;
	const sentences = body
		.split(/(?<=[.!?;:])\s+|\n+/)
		.map((s) => nonSpace(s).slice(0, BRANCH_MAX))
		.filter((cs) => cs.length)
		.slice(0, MAX_BRANCHES)
		.map((cs, i) => [cs, `${seed}|sent${i}`] as const);
	for (const [text, key] of sentences) {
		const rand = rng(`${key}|site`);
		const sites: [number, number][] = [];
		for (let i = 0; i < 12; i++) sites.push([0, 1 + Math.floor(rand() * (span - 1))]);
		for (let t = 1; t < hosts.length; t++)
			for (let i = 0; i < 4; i++) sites.push([t, 1 + Math.floor(rand() * (hosts[t]!.slots - 2))]);
		// The whole curve is reserved at full length, so typing only extends it.
		let full = BRANCH_MAX;
		let best: {
			n: number;
			t: number;
			at: number;
			f: Frame;
			curve: Curve;
			pts: Sample[];
			cols: number[];
			seen: boolean;
		} | null = null;
		while (full >= 3) {
			const bcols = columns(full, s0);
			best = null;
			for (const [t, a] of sites) {
				const host = hosts[t]!;
				if (a >= host.glyphs.length) continue;
				const g = host.glyphs[a]!;
				const sh = shape(full, host.sense);
				const f = frame(g.th - host.sense * LEAVE, g.ox, g.oy);
				const hit = occ.hit(sh.pts, f, t, skip, g.s);
				const n = bcols.filter((c) => c < hit - K).length;
				const seen =
					n >= full &&
					sh.pts.some((p) => {
						const x = p.x * f.cs - p.y * f.sn + f.dx;
						const y = p.x * f.sn + p.y * f.cs + f.dy;
						return x >= 0 && x <= right && y >= 0 && y <= h;
					});
				if (!best || n > best.n || (seen && !best.seen))
					best = { n, t, at: a, f, pts: sh.pts, curve: sh.curve, cols: bcols, seen };
				if (seen) break;
			}
			if (!best || best.n >= full) break;
			full = best.n - 1;
		}
		if (!best || full < 3) continue;
		const host = hosts[best.t]!;
		const bglyphs = layout(text.slice(0, full), best.cols, placed(best.curve, best.f), key);
		occ.add(moved(best.pts, best.f), hosts.length);
		hosts.push({ glyphs: bglyphs, sense: -host.sense, slots: full });
		out.push({
			glyphs: bglyphs,
			links: chain(bglyphs),
			tie: link(host.glyphs[best.at]!, bglyphs[0]!)
		});
	}
	return out;
}

/** Outlives a Crest, so a pane mounted again on its way into the window doesn't
    lay its branches out again. */
const laidOut = new Map<string, { key: string; threads: Thread[] }>();
const LAID_KEPT = 48;

export function branchesOf(fixed: string, body: string, seed: string, w: number, h: number) {
	const key = `${fixed}|${w}|${h}\n${body}`;
	const hit = laidOut.get(seed);
	const threads = hit?.key === key ? hit.threads : branches(fixed, body, seed, w, h);
	laidOut.delete(seed);
	laidOut.set(seed, { key, threads });
	if (laidOut.size > LAID_KEPT) laidOut.delete(laidOut.keys().next().value!);
	return threads;
}
