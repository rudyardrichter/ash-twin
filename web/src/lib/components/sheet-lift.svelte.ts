import { SvelteMap } from 'svelte/reactivity';

/** How far each bottom sheet stands above the screen foot, in px. */
const lifts = new SvelteMap<symbol, number>();

export function setSheetLift(sheet: symbol, px: number): void {
	if (px >= 1) lifts.set(sheet, px);
	else lifts.delete(sheet);
}

/** The top edge of the highest sheet, as a distance up from the foot. */
export function sheetLift(): number {
	let top = 0;
	for (const px of lifts.values()) top = Math.max(top, px);
	return top;
}
