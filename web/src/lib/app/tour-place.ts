// This file doesn't read the DOM, so tests don't require a layout.

export interface Box {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

export interface Beside {
	/** The line or link the card points at. */
	anchor: Box;
	/** Every line box of the note's text. */
	text: Box[];
	/** The bottom of the note's last rendered block. */
	end: number;
	/** The top of the checklist's first line. */
	checklist: number;
	pane: Box;
	card: { width: number; height: number };
	view: { width: number; height: number };
}

export const GAP = 10;
export const GUTTER = 16;
/** The ring's padding around what it marks. */
export const RING_X = 4;
export const RING_Y = 2;

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));

export function besideText(g: Beside): { top: number; left: number } {
	const { anchor, card, view, pane } = g;
	const top = clamp(anchor.top - RING_Y, GUTTER, view.height - card.height - GUTTER);
	let reach = anchor.right + RING_X;
	for (const r of g.text)
		if (r.bottom > top && r.top < top + card.height) reach = Math.max(reach, r.right);
	if (reach + GAP + card.width <= pane.right - GUTTER) return { top, left: reach + GAP };
	const left = clamp(anchor.left, GUTTER, Math.min(view.width, pane.right) - card.width - GUTTER);
	const end = Math.max(g.end, anchor.bottom);
	if (end + GAP + card.height <= view.height - GUTTER) return { top: end + GAP, left };
	return { top: Math.max(GUTTER, g.checklist - GAP - card.height), left };
}
