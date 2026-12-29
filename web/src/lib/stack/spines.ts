export const SPINE_W = 30;
export const SPINE_COLS = 3;
export const COL_STRIP = 12;
export const COL_MAX_STRIPS = 10;

export interface SpineTab {
	col: number;
	top: number;
	h: number;
	z: number;
}

export interface SpinePack {
	/** Indexed like `labels`; only the first `count` entries are meaningful. */
	pos: SpineTab[];
	ncols: number;
	colX: number[];
	gutW: number;
}

/** `scale` is the ui dial, which sizes a spine tab's title. 6.6px is about
    one character at scale 1, serif or mono. */
export function packSpines(labels: string[], H: number, count: number, scale = 1): SpinePack {
	const cap = H / 3;
	const nat = labels.map((t) => Math.min(cap, Math.max(40, 22 + t.length * 6.6 * scale)));
	let cur: number[] = [];
	const cols: number[][] = [cur];
	let curH = 0;
	for (const [i, n] of nat.entries()) {
		if (curH + n > H && cur.length) {
			cur = [];
			cols.push(cur);
			curH = 0;
		}
		cur.push(i);
		curH += n;
	}
	// Spread each whole column's slack before `count` filters the tabs, so a
	// tab's height doesn't change as the window pages.
	const height = nat.slice();
	cols.forEach((ci) => {
		let slack = H - ci.reduce((a, i) => a + nat[i]!, 0);
		for (let pass = 0; pass < 3 && slack > 1; pass++) {
			ci.forEach((i) => {
				const h = height[i]!;
				const max = Math.min(cap, nat[i]! * 1.35);
				const g = Math.max(0, Math.min(max - h, slack / ci.length));
				height[i] = h + g;
				slack -= g;
			});
		}
	});
	// Outermost column first.
	const pcols = cols.map((ci) => ci.filter((i) => i < count)).filter((ci) => ci.length);
	const ncols = pcols.length;
	const strips = Math.max(0, ncols - SPINE_COLS);
	const colX: number[] = [];
	let x = 0;
	for (let c = 0; c < ncols; c++) {
		colX.push(x);
		if (c < strips) x += c < strips - COL_MAX_STRIPS ? 0 : COL_STRIP;
		else x += SPINE_W;
	}
	const pos: SpineTab[] = new Array(labels.length);
	pcols.forEach((ci, c) => {
		// Bottom up, so a tab's position only depends on the tabs below it.
		let yb = H;
		ci.forEach((i) => {
			const h = height[i]!;
			yb -= h;
			pos[i] = { col: c, top: yb, h, z: 200 + c };
		});
	});
	return { pos, ncols, colX, gutW: x };
}
