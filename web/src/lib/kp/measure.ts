// Words are measured alone, without kerning across spaces, so the slack must go
// into `word-spacing` on real space characters.

export type Measure = (s: string) => number;

export function memoize(fn: Measure): Measure {
	const cache = new Map<string, number>();
	return (s) => {
		let v = cache.get(s);
		if (v === undefined) {
			v = fn(s);
			cache.set(s, v);
		}
		return v;
	};
}

/**
 * A canvas context ignores an invalid `font` without an error and keeps its
 * old font, so every later width would be wrong.
 */
function trySetFont(ctx: CanvasRenderingContext2D, value: string): boolean {
	const sentinel = '10px monospace';
	ctx.font = sentinel;
	ctx.font = value;
	return ctx.font !== sentinel;
}

export function canvasMeasurer(font: string): Measure {
	const ctx = document.createElement('canvas').getContext('2d');
	if (!ctx) throw new Error('canvasMeasurer: no 2d context');
	if (!trySetFont(ctx, font)) {
		throw new Error(
			`canvasMeasurer: the browser rejected the font shorthand ${JSON.stringify(font)}`
		);
	}
	return memoize((s) => ctx.measureText(s).width);
}
