// A tap that dismisses a text selection must stay inert, and the platform
// collapses the selection between pointerdown and click, so sample at pointerdown.

export function selectionSampler(): { sample(): void; readonly active: boolean } {
	let active = false;
	return {
		sample() {
			const s = getSelection();
			active = s !== null && !s.isCollapsed;
		},
		get active() {
			return active;
		}
	};
}
