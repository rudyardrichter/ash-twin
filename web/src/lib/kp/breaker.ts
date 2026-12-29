// Knuth-Plass line breaking, with one width for every line. The early exit
// depends on that, and on the active list staying sorted by line start.

import { BOX, GLUE, PENALTY, type Items } from './items';

const TIGHT = 0;
const DECENT = 1;

const EMERGENCY_DEMERITS = 1e7;

export interface BreakOptions {
	lineWidth: number;
	/** Max adjustment ratio of an acceptable line. TeX's \tolerance=200 is ~1.26 here. */
	tolerance?: number;
	/** TeX's \linepenalty, a cost per line. */
	linePenalty?: number;
	/** TeX's \doublehyphendemerits, for two consecutive lines that end flagged. */
	flaggedPenalty?: number;
	/** TeX's \adjdemerits, for adjacent lines more than one fitness class apart. */
	fitnessPenalty?: number;
	/** TeX's \rightskip, stretch added to every line. Nonzero sets ragged right. */
	rightSkip?: number;
	/** TeX's \emergencystretch. Extra stretch when choosing breaks, not in the returned ratios. */
	emergencyStretch?: number;
	allowOverfull?: boolean;
	breaker?: Breaker;
}

export const DEFAULTS = {
	tolerance: 1,
	linePenalty: 10,
	flaggedPenalty: 3000,
	fitnessPenalty: 3000,
	rightSkip: 0,
	emergencyStretch: 0,
	allowOverfull: false
};

export interface Line {
	/** Half-open item range [start, end); `end` is the breakpoint item. */
	start: number;
	end: number;
	/** Adjustment ratio, in units of each glue's stretch (>= 0) or shrink (< 0). */
	ratio: number;
}

/** At a stretch of half a space, a line past this ratio has gaps wider than eight spaces. */
export const RAGGED_ABOVE = 14;

type Opts = Required<Omit<BreakOptions, 'breaker'>>;

/** Reuses its node arrays from one run to the next, so repeated layouts don't reallocate. */
export class Breaker {
	private cap = 0;
	private count = 0;
	private head = -1;
	private visits = 0;

	/** Item index of the break, or -1 at the paragraph start. */
	private pos!: Int32Array;
	private fit!: Uint8Array;
	private dem!: Float64Array;
	private prev!: Int32Array;
	/** First item of the line after the break. */
	private lineStart!: Int32Array;
	private next!: Int32Array;

	// Best candidate per fitness class at the position being considered.
	private cD = new Float64Array(4);
	private cA = new Int32Array(4);

	private fbNode = -1;
	private fbScore = Infinity;

	constructor(capacity = 1024) {
		this.reserve(Math.max(16, capacity | 0));
	}

	private reserve(cap: number) {
		if (cap <= this.cap) return;
		const g = <A extends Uint8Array | Float64Array | Int32Array>(
			ctor: new (n: number) => A,
			old: A | undefined
		): A => {
			const a = new ctor(cap);
			if (old) a.set(old as never);
			return a;
		};
		this.pos = g(Int32Array, this.pos);
		this.fit = g(Uint8Array, this.fit);
		this.dem = g(Float64Array, this.dem);
		this.prev = g(Int32Array, this.prev);
		this.lineStart = g(Int32Array, this.lineStart);
		this.next = g(Int32Array, this.next);
		this.cap = cap;
	}

	private alloc(pos: number, fit: number, dem: number, prev: number, start: number): number {
		if (this.count === this.cap) this.reserve(this.cap * 2);
		const i = this.count++;
		this.pos[i] = pos;
		this.fit[i] = fit;
		this.dem[i] = dem;
		this.prev[i] = prev;
		this.lineStart[i] = start;
		this.next[i] = -1;
		return i;
	}

	/** One pass at `o.tolerance`; null if no layout is feasible at it. */
	solve(items: Items, o: Opts): Line[] | null {
		const { n, type, width, penalty, flagged, sumW, sumY, sumZ, nextStart } = items;

		const tolerance = o.tolerance;
		const fitnessPenalty = o.fitnessPenalty;
		const bg = o.rightSkip + o.emergencyStretch;
		const target = o.lineWidth;

		const canExitEarly = tolerance >= 0 && bg * tolerance < target;

		this.count = 0;
		this.visits = 0;
		const root = this.alloc(-1, DECENT, 0, -1, nextStart[0]!);
		this.head = root;
		let tail = root;

		for (let b = 0; b < n; b++) {
			const t = type[b];
			if (t === GLUE) {
				if (b === 0 || type[b - 1] !== BOX) continue;
			} else if (t === PENALTY) {
				if (penalty[b] === Infinity) continue;
			} else {
				continue;
			}

			const pb = t === PENALTY ? penalty[b]! : 0;
			const forced = pb === -Infinity;
			const extraW = t === PENALTY ? width[b]! : 0;
			const bFlagged = t === PENALTY ? flagged[b]! : 0;

			this.fbNode = -1;
			this.fbScore = Infinity;

			let a = this.head;
			let prevA = -1;
			let exitedEarly = false;

			let dMin = Infinity;
			this.cD[0] = this.cD[1] = this.cD[2] = this.cD[3] = Infinity;
			this.cA[0] = this.cA[1] = this.cA[2] = this.cA[3] = -1;

			while (a !== -1) {
				this.visits++;
				const nxt = this.next[a]!;
				const j = this.lineStart[a]!;

				// If j > b the line is empty, and with `bg` > 0 it could score as feasible.
				// The item builders only put a finite penalty after a box, so j > b doesn't
				// arise.
				const w = sumW[b]! - sumW[j]! + extraW;
				let r;
				if (w < target) {
					const y = sumY[b]! - sumY[j]! + bg;
					r = y > 0 ? (target - w) / y : Infinity;
				} else if (w > target) {
					const z = sumZ[b]! - sumZ[j]!;
					r = z > 0 ? (target - w) / z : -Infinity;
				} else {
					r = 0;
				}

				if (r < -1 || forced) {
					// Keep the least-bad deactivated node in case the active list
					// empties. Rank by width, not ratio; with rigid glue every
					// overfull line has a ratio of -Infinity.
					const score = r < -1 ? 1e9 + (w - target) : w < target ? target - w : 0;
					if (score < this.fbScore) {
						this.fbScore = score;
						this.fbNode = a;
					}
					if (prevA === -1) this.head = nxt;
					else this.next[prevA] = nxt;
				} else if (canExitEarly && r > tolerance) {
					// Every later node's line is looser, and stays active.
					exitedEarly = true;
					break;
				} else {
					prevA = a;
				}

				if (r >= -1 && r <= tolerance) {
					const ar = r < 0 ? -r : r;
					const base = o.linePenalty + 100 * ar * ar * ar;
					let d = base * base;

					if (pb >= 0 && pb < Infinity) d += pb * pb;
					else if (pb > -Infinity) d -= pb * pb;

					const pa = this.pos[a]!;
					if (bFlagged && pa >= 0 && flagged[pa]) d += o.flaggedPenalty;

					const c = r < -0.5 ? TIGHT : r <= 0.5 ? DECENT : r < 1 ? 2 : 3;
					const fa = this.fit[a]!;
					if ((c > fa ? c - fa : fa - c) > 1) d += fitnessPenalty;

					d += this.dem[a]!;
					if (d < this.cD[c]!) {
						this.cD[c] = d;
						this.cA[c] = a;
						if (d < dMin) dMin = d;
					}
				}

				a = nxt;
			}

			// New nodes go at the end of the list, which keeps it sorted by line
			// start.
			if (exitedEarly) prevA = tail;

			if (dMin < Infinity) {
				const limit = dMin + fitnessPenalty;
				const start = nextStart[b + 1]!;
				for (let c = 0; c < 4; c++) {
					if (this.cD[c]! > limit) continue;
					const node = this.alloc(b, c, this.cD[c]!, this.cA[c]!, start);
					if (prevA === -1) {
						this.next[node] = this.head;
						this.head = node;
					} else {
						this.next[node] = this.next[prevA]!;
						this.next[prevA] = node;
					}
					prevA = node;
				}
			}
			tail = prevA;

			if (this.head === -1) {
				// No node reaches this breakpoint. Return null for a looser pass, or
				// force the least-bad line through.
				if (!o.allowOverfull || this.fbNode === -1) return null;
				const fb = this.fbNode;
				const node = this.alloc(
					b,
					DECENT,
					this.dem[fb]! + EMERGENCY_DEMERITS,
					fb,
					nextStart[b + 1]!
				);
				this.head = node;
				tail = node;
			}
		}

		let best = -1;
		let bestD = Infinity;
		for (let a = this.head; a !== -1; a = this.next[a]!) {
			const d = this.dem[a]!;
			if (d < bestD) {
				bestD = d;
				best = a;
			}
		}
		if (best === -1) return null;

		return this.trace(best, items, target, o.rightSkip);
	}

	/**
	 * The ratios leave out `emergencyStretch`, which only counts while choosing
	 * breaks; with it, a line would render short.
	 */
	private trace(best: number, items: Items, target: number, rightSkip: number): Line[] {
		const { type, width, sumW, sumY, sumZ } = items;

		const chain: number[] = [];
		for (let k = best; this.pos[k] !== -1; k = this.prev[k]!) chain.push(k);
		chain.reverse();

		const lines: Line[] = new Array(chain.length);
		for (let i = 0; i < chain.length; i++) {
			const k = chain[i]!;
			const start = this.lineStart[this.prev[k]!]!;
			const end = this.pos[k]!;

			const w = sumW[end]! - sumW[start]! + (type[end] === PENALTY ? width[end]! : 0);
			let r = 0;
			if (w < target) {
				const y = sumY[end]! - sumY[start]! + rightSkip;
				if (y > 0) r = (target - w) / y;
			} else if (w > target) {
				const z = sumZ[end]! - sumZ[start]!;
				r = z > 0 ? Math.max((target - w) / z, -1) : -1;
			}

			lines[i] = { start, end, ratio: r };
		}
		return lines;
	}
}

/**
 * The last pass can't fail.
 */
export function breakLines(items: Items, options: BreakOptions): Line[] {
	const o = { ...DEFAULTS, ...options };
	const breaker = options.breaker ?? new Breaker();
	const ref = o.lineWidth;
	const passes: Partial<Opts>[] = [
		{},
		{ tolerance: o.tolerance * 2.5 },
		{ tolerance: o.tolerance * 5, emergencyStretch: ref * 0.1 },
		{ tolerance: o.tolerance * 10, emergencyStretch: ref * 0.3, allowOverfull: true }
	];

	for (const pass of passes) {
		const res = breaker.solve(items, { ...o, ...pass });
		if (res) return res;
	}
	throw new Error('knuth-plass: no feasible layout');
}
