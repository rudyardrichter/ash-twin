// Nothing here touches the DOM or globals.

import { packSpines, type SpinePack } from './spines';

export const PANE_MIN = 560;
/* Reserving less per gutter than a gutter may render at lets a tight fit
   squeeze the open panes below PANE_MIN instead of dropping a pane. */
export const GUTTER_RESERVE = 44;
export const GUTTER_RENDER_MIN = 64;
export const GUTTER_RENDER_MAX = 168;
export const TAB_H = 26;

/** The pane transition in ms; keep in step with the `.pane` transition in
    Stack.svelte. */
export const STEP_MS = 180;

/** How many folder tabs a gutter shows before deeper sheets go behind the
    frontmost one. */
export const folderTabs = (H: number) => Math.max(1, Math.floor(H / TAB_H));

export const ACC0 = 34;
export const ACC_R = 0.9;
export const ACC_HEAD = 6;
export const ACC_TAIL = 24;

const accHeadSum = (m: number) => {
	let s = 0;
	for (let d = 0; d < m; d++) s += ACC0 * Math.pow(ACC_R, d);
	return s;
};
export const accTotal = (n: number) =>
	n ? accHeadSum(Math.min(n, ACC_HEAD)) + (n > ACC_HEAD ? ACC_TAIL : 0) : 0;
export const accW = (d: number, n: number) =>
	d < ACC_HEAD ? ACC0 * Math.pow(ACC_R, d) : Math.max(1.5, ACC_TAIL / (n - ACC_HEAD));

export type GutterMode = 'folders' | 'spines' | 'accordion';

/** How many panes the reading window fits at width W. */
export function computeK(W: number, N: number): number {
	let k = 1;
	for (let t = Math.min(N, Math.floor(W / PANE_MIN)); t > 1; t--) {
		if (t * PANE_MIN + (N > t ? 2 * GUTTER_RESERVE : 0) <= W) {
			k = t;
			break;
		}
	}
	return k;
}

/** Slide the window minimally so it stays in range and contains `focus`. */
export function clampWindow(ws: number, focus: number, N: number, k: number): number {
	ws = Math.max(0, Math.min(ws, N - k));
	if (focus < ws) ws = focus;
	if (focus >= ws + k) ws = focus - k + 1;
	return ws;
}

/** `W` and `H` are the stack's size in px, `labels` the pane labels in stack
    order, and `tabScale` the ui dial. */
export interface LayoutInput {
	W: number;
	H: number;
	N: number;
	ws: number;
	focus: number;
	mode: GutterMode;
	labels: string[];
	tabScale: number;
}

export interface Layout {
	widths: number[];
	/** Left edge of each pane, in stack coordinates. */
	xs: number[];
	k: number;
	ws: number;
	vtabs: number;
	packL: SpinePack | null;
	packR: SpinePack | null;
}

export function layoutWidths({ W, H, N, ws, focus, mode, labels, tabScale }: LayoutInput): Layout {
	if (!N)
		return { widths: [], xs: [], k: 0, ws: 0, vtabs: folderTabs(H), packL: null, packR: null };
	const k = computeK(W, N);
	ws = clampWindow(ws, focus, N, k);
	const L = ws,
		R = N - (ws + k);

	let gutWL: number,
		gutWR: number,
		packL: SpinePack | null = null,
		packR: SpinePack | null = null;
	if (mode === 'spines') {
		// Each side packs the whole stack, deepest first, and shows a prefix,
		// so a spine's height doesn't change as the window moves.
		if (L) packL = packSpines(labels, H, L, tabScale);
		if (R) packR = packSpines(labels.slice().reverse(), H, R, tabScale);
		gutWL = packL ? packL.gutW : 0;
		gutWR = packR ? packR.gutW : 0;
	} else if (mode === 'accordion') {
		gutWL = accTotal(L);
		gutWR = accTotal(R);
	} else {
		const sides = (L ? 1 : 0) + (R ? 1 : 0);
		const g = sides
			? Math.max(GUTTER_RENDER_MIN, Math.min(GUTTER_RENDER_MAX, (W - k * PANE_MIN) / sides))
			: 0;
		gutWL = L ? g : 0;
		gutWR = R ? g : 0;
	}
	const paneW = Math.max(240, (W - gutWL - gutWR) / k);
	const widths = new Array<number>(N);
	for (let i = 0; i < L; i++) widths[i] = mode === 'accordion' ? accW(L - 1 - i, L) : gutWL;
	for (let i = 0; i < k; i++) widths[ws + i] = paneW;
	for (let i = 0; i < R; i++) widths[ws + k + i] = mode === 'accordion' ? accW(i, R) : gutWR;

	/* Panes are placed at xs, not by document flow, so a pane's x doesn't move
	   while its neighbors' widths animate. */
	const xs = new Array<number>(N);
	const stacked = mode !== 'accordion';
	let x = 0;
	for (let i = 0; i < L; i++) {
		xs[i] = stacked ? 0 : x;
		x += widths[i]!;
	}
	if (stacked) x = gutWL;
	for (let i = 0; i < k; i++) xs[ws + i] = x + i * paneW;
	x += k * paneW;
	for (let i = 0; i < R; i++) {
		xs[ws + k + i] = x;
		if (!stacked) x += widths[ws + k + i]!;
	}
	return { widths, xs, k, ws, vtabs: folderTabs(H), packL, packR };
}
