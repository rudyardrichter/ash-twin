// Knuth's box, glue and penalty model. A break can be at glue right after a
// box, or at any penalty below `INFINITE`.

export const BOX = 0;
export const GLUE = 1;
export const PENALTY = 2;

/** A penalty of `INFINITE` forbids a break; `-INFINITE` forces one. */
export const INFINITE = Infinity;

/**
 * Stretch of the glue that fills out the last line. Finite, so the prefix sums
 * never compute Infinity - Infinity.
 */
export const FIL = 1e8;

export interface Items {
	n: number;
	type: Uint8Array;
	width: Float64Array;
	stretch: Float64Array;
	shrink: Float64Array;
	penalty: Float64Array;
	flagged: Uint8Array;
	leaf: Int32Array;
	start: Int32Array;
	end: Int32Array;
	/** Totals over items [0, i); penalty widths excluded. */
	sumW: Float64Array;
	sumY: Float64Array;
	sumZ: Float64Array;
	/** First index >= i that is a box or a forced penalty, where a line that
	    begins at i starts once its leading glue and penalties are discarded. */
	nextStart: Int32Array;
}

export class ItemBuilder {
	n = 0;
	private cap: number;
	private _type: Uint8Array;
	private _width: Float64Array;
	private _stretch: Float64Array;
	private _shrink: Float64Array;
	private _penalty: Float64Array;
	private _flagged: Uint8Array;
	private _leaf: Int32Array;
	private _start: Int32Array;
	private _end: Int32Array;

	constructor(capacity = 64) {
		this.cap = Math.max(8, capacity | 0);
		this._type = new Uint8Array(this.cap);
		this._width = new Float64Array(this.cap);
		this._stretch = new Float64Array(this.cap);
		this._shrink = new Float64Array(this.cap);
		this._penalty = new Float64Array(this.cap);
		this._flagged = new Uint8Array(this.cap);
		this._leaf = new Int32Array(this.cap);
		this._start = new Int32Array(this.cap);
		this._end = new Int32Array(this.cap);
	}

	private ensure() {
		if (this.n < this.cap) return;
		const cap = this.cap * 2;
		const g = <A extends Uint8Array | Float64Array | Int32Array>(a: A): A => {
			const b = new (a.constructor as new (n: number) => A)(cap);
			b.set(a as never);
			return b;
		};
		this._type = g(this._type);
		this._width = g(this._width);
		this._stretch = g(this._stretch);
		this._shrink = g(this._shrink);
		this._penalty = g(this._penalty);
		this._flagged = g(this._flagged);
		this._leaf = g(this._leaf);
		this._start = g(this._start);
		this._end = g(this._end);
		this.cap = cap;
	}

	/** `[start, end)` is the box's char range in leaf `leaf`'s canonical text. */
	box(width: number, leaf: number, start: number, end: number): this {
		this.ensure();
		const i = this.n++;
		this._type[i] = BOX;
		this._width[i] = width;
		this._leaf[i] = leaf;
		this._start[i] = start;
		this._end[i] = end;
		return this;
	}

	/** A space: one canonical char at `start` of leaf `leaf` (-1 for fill glue). */
	glue(width: number, stretch: number, shrink: number, leaf = -1, start = -1): this {
		this.ensure();
		const i = this.n++;
		this._type[i] = GLUE;
		this._width[i] = width;
		this._stretch[i] = stretch;
		this._shrink[i] = shrink;
		this._leaf[i] = leaf;
		this._start[i] = start;
		this._end[i] = start < 0 ? -1 : start + 1;
		return this;
	}

	penalty(penalty: number, width = 0, flagged = false): this {
		this.ensure();
		const i = this.n++;
		this._type[i] = PENALTY;
		this._penalty[i] = penalty;
		this._width[i] = width;
		this._flagged[i] = flagged ? 1 : 0;
		this._leaf[i] = -1;
		this._start[i] = -1;
		this._end[i] = -1;
		return this;
	}

	finish(): this {
		return this.penalty(INFINITE).glue(0, FIL, 0).penalty(-INFINITE, 0, true);
	}

	build(): Items {
		const n = this.n;
		if (n === 0 || this._type[n - 1] !== PENALTY || this._penalty[n - 1] !== -INFINITE) {
			throw new Error('item list must end with a forced penalty — call finish()');
		}

		const type = this._type.subarray(0, n);
		const width = this._width.subarray(0, n);
		const stretch = this._stretch.subarray(0, n);
		const shrink = this._shrink.subarray(0, n);
		const penalty = this._penalty.subarray(0, n);

		const sumW = new Float64Array(n + 1);
		const sumY = new Float64Array(n + 1);
		const sumZ = new Float64Array(n + 1);

		for (let i = 0; i < n; i++) {
			const t = type[i];
			let w = 0;
			if (t === GLUE) {
				const wi = width[i]!;
				const yi = stretch[i]!;
				const zi = shrink[i]!;
				// The breaker drops a node once its line is overfull, which is only
				// sound while shrink <= width.
				if (zi > wi) {
					throw new RangeError(`glue at ${i}: shrink (${zi}) must be <= width (${wi})`);
				}
				if (yi < 0 || zi < 0) {
					throw new RangeError(`glue at ${i}: stretch and shrink must be >= 0`);
				}
				w = wi;
			} else if (t === BOX) {
				const wi = width[i]!;
				if (wi < 0) throw new RangeError(`box at ${i}: width must be >= 0`);
				w = wi;
			}
			sumW[i + 1] = sumW[i]! + w;
			sumY[i + 1] = sumY[i]! + (t === GLUE ? stretch[i]! : 0);
			sumZ[i + 1] = sumZ[i]! + (t === GLUE ? shrink[i]! : 0);
		}

		const nextStart = new Int32Array(n + 1);
		nextStart[n] = n;
		for (let i = n - 1; i >= 0; i--) {
			const t = type[i];
			const stop = t === BOX || (t === PENALTY && penalty[i] === -INFINITE);
			nextStart[i] = stop ? i : nextStart[i + 1]!;
		}

		return {
			n,
			type,
			width,
			stretch,
			shrink,
			penalty,
			flagged: this._flagged.subarray(0, n),
			leaf: this._leaf.subarray(0, n),
			start: this._start.subarray(0, n),
			end: this._end.subarray(0, n),
			sumW,
			sumY,
			sumZ,
			nextStart
		};
	}
}
