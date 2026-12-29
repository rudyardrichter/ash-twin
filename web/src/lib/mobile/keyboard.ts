// Safari 26 and Android's resizes-content shrink the layout viewport for the
// keys. An installed iOS app overlays them instead: the layout viewport keeps
// its full height, and the shell must be fitted and pinned to the visual
// viewport. `keys` is non-zero in both cases, so every branch below runs in both.

import { shell } from './shell.svelte';

// tick pins the shell before readers measure. iOS can raise the whole keyboard
// in one event, and a reader run first would stay a pan off for the session.
let pinned: HTMLElement | undefined;
const readers = new Set<() => void>();
let rest = 0;
let restWidth = 0;
let zoomed = false;
/** True while `rest` may be a keys-up height. */
let restSuspect = false;
// The strip of the layout viewport the keys leave visible, in layout y. Its
// top is the reveal pan. Measuring it from the DOM races the reflow after a
// layout-viewport resize and lifts the bar off the top of the screen.
let band = { top: 0, bottom: Infinity };

function tick() {
	const vv = window.visualViewport;
	if (!vv) return;
	// A pinch-zoom changes the same offset and height as the keys do, and must
	// not count as keys.
	zoomed = vv.scale > 1.01;
	// The tallest visual viewport at this width is the one without keys.
	// innerHeight and clientHeight can't replace it; an installed iOS app moves
	// both to the visual viewport while the keys are up, but not on every frame.
	if (vv.width !== restWidth) {
		restWidth = vv.width;
		rest = 0;
		restSuspect = shell.keys;
	} else if (!zoomed && vv.height - rest >= 100) restSuspect = false;
	if (!zoomed) rest = Math.max(rest, vv.height);
	// A real keyboard, not the few px iOS shaves off mid-scroll.
	const keys = zoomed || rest - vv.height < 100 ? 0 : rest - vv.height;
	shell.keys = keys > 0;
	// Without keys the offset is the URL bar collapsing mid-scroll, and
	// translating the shell by it would push the shell's foot off screen.
	const pan = keys > 0 && vv.offsetTop > 1 ? vv.offsetTop : 0;
	if (pinned) {
		// Set even at a zero pan; it makes the shell the containing block of its
		// fixed descendants, without which a sheet's bottom is a keyboard too low.
		pinned.style.transform = keys > 0 ? `translate3d(0, ${pan}px, 0)` : '';
		// An overlaying keyboard doesn't shrink the layout viewport the shell is
		// inset to, so without this the shell's foot is a keyboard's height too low.
		pinned.style.height = keys > 0 ? `${vv.height}px` : '';
		// With the keys over the home indicator, its inset would leave a gap above
		// the keyboard.
		pinned.style.setProperty('--safe-foot', keys > 0 ? '0px' : 'var(--safe-bottom)');
	}
	band = keys > 0 ? { top: pan, bottom: pan + vv.height } : { top: 0, bottom: Infinity };
	for (const place of readers) place();
}

window.visualViewport?.addEventListener('resize', tick);
window.visualViewport?.addEventListener('scroll', tick);
// Nothing guarantees that a layout-viewport resize fires the visual viewport's
// resize event.
window.addEventListener('resize', tick);

/** `bottom` is `Infinity` while the keys are down. Layout y: subtract `top`
    before comparing against `getBoundingClientRect`, which excludes the reveal
    pan on iOS. */
export function visibleBand(): { top: number; bottom: number } {
	return band;
}

/** False while zoomed, and after a rotation with the keys up until they close.
    In both cases the keys may be up while `shell.keys` is false. */
export function keysSurelyDown(): boolean {
	return !shell.keys && !zoomed && !restSuspect;
}

/** Fit the shell to the strip the keys leave, and cancel the pan iOS reveals a
    focused input with, which would move the shell's top off screen. The fitted
    shell ends at the keys, so `clearKeyboard` lifts nothing inside it. */
export function pinShell(node: HTMLElement) {
	pinned = node;
	tick();
	return { destroy: () => (pinned = undefined) };
}

/** Move a node clear of the keys. `marginBottom` shrinks a flex child, and the
    chrome after it moves up with it; `transform` moves a bottom-anchored element
    to the keys' top edge. */
export function clearKeyboard(node: HTMLElement, prop: 'marginBottom' | 'transform') {
	let applied = 0;
	const place = () => {
		// the applied lift has moved this edge; add it back to get the
		// uncleared edge
		const covered = node.getBoundingClientRect().bottom + applied - band.bottom;
		applied = covered > 1 ? covered : 0;
		const lift = prop === 'transform' ? `translate3d(0, ${-applied}px, 0)` : `${applied}px`;
		node.style[prop] = applied ? lift : '';
	};
	readers.add(place);
	tick();
	return { destroy: () => readers.delete(place) };
}
