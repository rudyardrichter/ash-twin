// Keep this file plain JS with no imports. scripts/twins-boot.mjs inlines it
// into the built page, and scripts/favicon.mjs imports it under node.

/**
 * The pose comes from the wall clock, so every client draws the same twins.
 * Coordinates are in the logo's units, with Ash at x = 0 and Ember at x = EMBER_X.
 */

/** The logo's planets, centered at (c, c) on its 512 canvas. */
export const ash = { c: 150, r: 82 };
export const ember = { c: 352, r: 114 };
const ashSpread = 0.5;
const emberSpread = 0.36;
const neck = 16;

/**
 * The x axis is the twins' axis, with Ash's center at 0 and Ember's at `dist`.
 *
 * @param {number} ashR
 * @param {number} emberR
 * @param {number} dist
 * @param {number} bow
 * @param {(x: number, y: number) => string} xy
 */
export function sandColumn(ashR, emberR, dist, bow, xy) {
	const ax = ashR * Math.cos(ashSpread);
	const ay = ashR * Math.sin(ashSpread);
	const ex = dist - emberR * Math.cos(emberSpread);
	const ey = emberR * Math.sin(emberSpread);
	const mid = (ashR + dist - emberR) / 2;
	return (
		`M${xy(ax, ay)}Q${xy(mid, neck + bow)} ${xy(ex, ey)}` +
		`L${xy(ex, -ey)}Q${xy(mid, bow - neck)} ${xy(ax, -ay)}Z`
	);
}

export const LOOP = 22 * 60;
/** Divides LOOP, so every loop starts and ends in the logo's pose. */
export const TURN = 60;
export const EMBER_X = (ember.c - ash.c) * Math.SQRT2;

const FLOW_ON = 60;
const FLOW_OFF = 21 * 60;
const REACH = 8;
const FADE = 2;
const DRAINED = 0.7;
/** The column's middle bows in the direction the pair turns; negate BOW if the turn reverses. */
const BOW = 10;
/** Between settling windows the drain moves Ash's rim about 0.05px in this long. */
const SLOW = 30;
const AREA = ash.r ** 2 + ember.r ** 2;

/**
 * @typedef {object} Twins
 * @property {number} ashR
 * @property {number} emberR
 * @property {number} pivot
 * @property {string} column
 * @property {number} from The span of the axis where the column shows.
 * @property {number} to
 * @property {number} opacity
 */

/** @param {number} x */
const clamp = (x) => Math.min(1, Math.max(0, x));
/** @param {number} x */
const smooth = (x) => x * x * (3 - 2 * x);
/** @type {(x: number, y: number) => string} */
const xy = (x, y) => `${x.toFixed(2)},${y.toFixed(2)}`;

/**
 * @param {number} moved
 * @param {number} head
 * @param {number} tail
 * @param {number} opacity
 * @returns {Twins}
 */
function pose(moved, head, tail, opacity) {
	const ash2 = ash.r ** 2 * (1 - moved) + (ash.r * DRAINED) ** 2 * moved;
	const ashR = Math.sqrt(ash2);
	const emberR = Math.sqrt(AREA - ash2);
	return {
		ashR,
		emberR,
		pivot: (EMBER_X * emberR ** 2) / AREA,
		column: sandColumn(ashR, emberR, EMBER_X, BOW, xy),
		from: tail * (EMBER_X - emberR / 2),
		to: ashR / 2 + head * (EMBER_X - ashR / 2),
		opacity
	};
}

const full = pose(0, 1, 0, 1);
const drained = pose(1, 0, 0, 1);

/**
 * Matches the favicon.
 * @type {Twins}
 */
export const STILL = {
	...full,
	pivot: (EMBER_X + ember.r - ash.r) / 2,
	column: sandColumn(ash.r, ember.r, EMBER_X, 0, xy)
};

/** @param {number} t seconds into the loop */
export function twinsAt(t) {
	return pose(
		clamp((t - FLOW_ON) / (FLOW_OFF - FLOW_ON)),
		smooth(clamp((t - FLOW_ON) / REACH)),
		smooth(clamp((t - FLOW_OFF) / REACH)),
		clamp(Math.min(t, LOOP - t) / FADE)
	);
}

const SETTLES = [FLOW_ON, FLOW_OFF, LOOP - FADE];

/**
 * Seconds to wait before the next redraw; 0 means redraw on the next frame.
 * @param {number} t
 */
export function idle(t) {
	const settling =
		t < FADE ||
		t >= LOOP - FADE ||
		(t >= FLOW_ON && t < FLOW_ON + REACH) ||
		(t >= FLOW_OFF && t < FLOW_OFF + REACH);
	return settling ? 0 : Math.min(SLOW, (SETTLES.find((s) => s > t) ?? LOOP) - t);
}

/** Half the side of the box that contains the pair at any angle. */
export const HALF =
	1.01 * Math.max(drained.pivot + drained.ashR, EMBER_X - full.pivot + full.emberR);
export const VIEW_BOX = `${-HALF} ${-HALF} ${2 * HALF} ${2 * HALF}`;

/** @param {number} ms */
export const loopTime = (ms) => (ms / 1000) % LOOP;

/**
 * Keep this markup the same as Twins.svelte's template.
 * @param {Twins} s
 * @param {string} id
 */
export function twinsMarkup(s, id) {
	return (
		`<clipPath id="${id}"><rect x="${s.from}" y="-100" width="${s.to - s.from}" height="200" rx="60"/></clipPath>` +
		`<g opacity="${s.opacity}" transform="translate(${-s.pivot} 0)">` +
		`<path class="sand" d="${s.column}" clip-path="url(#${id})"/>` +
		`<circle class="ash" r="${s.ashR}"/>` +
		`<circle class="ember" cx="${EMBER_X}" r="${s.emberR}"/></g>`
	);
}

/**
 * The animation's clock stops while the machine sleeps; the wall clock doesn't.
 * @param {Animation} turn
 */
export function syncTurn(turn) {
	turn.currentTime = Date.now() % (TURN * 1000);
}

/** @param {Element} svg */
export function startTurn(svg) {
	const turn = svg.animate([{ rotate: '45deg' }, { rotate: '-315deg' }], {
		duration: TURN * 1000,
		iterations: Infinity
	});
	syncTurn(turn);
	return turn;
}

/** @param {URL} url */
export function phoneShell(url) {
	return (
		matchMedia('(pointer: coarse)').matches &&
		Math.min(innerWidth, innerHeight) < 700 &&
		!url.searchParams.has('desktop')
	);
}

/**
 * Draws the mark where the desktop nav will draw it, before the bundle loads.
 * The localStorage keys it reads must match `KEYS` in prefs.svelte.ts. The root
 * layout removes the mark.
 */
export function bootTwins(url = new URL(location.href)) {
	if (phoneShell(url) || !/^\/(n\/[\w-]+\/?)?$/.test(url.pathname)) return;
	/** @param {string} key */
	const pref = (key) => localStorage.getItem(`ashtwin-${key}`);
	const theme = pref('theme');
	if (theme === 'light' || theme === 'dark') document.documentElement.style.colorScheme = theme;
	const box = Number(pref('ui-box'));
	if (box > 0) document.documentElement.style.setProperty('--box-scale', String(box));
	const still = pref('twins') === 'off' || matchMedia('(prefers-reduced-motion: reduce)').matches;
	const s = still ? STILL : twinsAt(loopTime(Date.now()));
	const el = document.createElement('span');
	el.id = 'twins-boot';
	el.className = `twins ${pref('nav') === 'strip' ? 'strip' : 'rail'}`;
	el.innerHTML = `<svg viewBox="${VIEW_BOX}" aria-hidden="true">${twinsMarkup(s, 'twins-boot-sand')}</svg>`;
	document.body.prepend(el);
	if (!still) startTurn(/** @type {Element} */ (el.firstElementChild));
}
