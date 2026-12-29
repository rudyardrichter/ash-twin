export interface Box {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface Size {
	width: number;
	height: number;
}

const GAP = 12;
const EDGE = 8;

export function placeCard(ring: Box, card: Size, view: Size): { left: number; top: number } {
	const right = Math.max(EDGE, view.width - card.width - EDGE);
	const foot = Math.max(EDGE, view.height - card.height - EDGE);
	const clamp = (v: number, max: number) => Math.min(max, Math.max(EDGE, v));
	const left = clamp(ring.left, right);
	const top = clamp(ring.top, foot);
	const sides = [
		{ left, top: ring.top + ring.height + GAP },
		{ left, top: ring.top - GAP - card.height },
		{ left: ring.left + ring.width + GAP, top },
		{ left: ring.left - GAP - card.width, top }
	];
	const fits = (at: { left: number; top: number }) =>
		at.left >= EDGE && at.left <= right && at.top >= EDGE && at.top <= foot;
	return sides.find(fits) ?? { left: right, top: foot };
}
