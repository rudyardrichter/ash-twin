import { browser } from '$app/environment';

import type { GutterMode } from '$lib/stack/layout';
import { phoneShell } from '$lib/twins';

type Face = [name: string, stack: string];

const SERIF_FACES: Face[] = [
	['Source Serif 4', "'Source Serif 4', serif"],
	['Junicode', "'Junicode', 'Source Serif 4', serif"],
	['Literata', "'Literata', 'Source Serif 4', serif"],
	['Vollkorn', "'Vollkorn', 'Source Serif 4', serif"],
	['IBM Plex Serif', "'IBM Plex Serif', 'Source Serif 4', serif"]
];
const PLEX_SANS: Face = ['Plex Sans', "'IBM Plex Sans', system-ui, sans-serif"];

export const SERIFS: Face[] = [...SERIF_FACES, PLEX_SANS];

export const HEADING_SERIFS: Face[] = [['Match', 'match'], ...SERIFS];

/** The interface's face, set as --sans even when it's a serif. */
export const SANS: Face[] = [PLEX_SANS, ...SERIF_FACES];

/* The face of a note's title in a list row and in a backlink. */
export const LIST_FACES: [name: string, value: string][] = [
	['Interface', 'sans'],
	['Body', 'serif'],
	...SERIFS
];

export interface MonoFace {
	name: string;
	stack: string;
	/** Axes the family needs set to be the face in `name` (Recursive's MONO
	    axis defaults to 0, a proportional sans). WebKit ignores the @font-face
	    descriptor, so they're set on the element itself, as --mono-edit-vf. */
	variations?: string;
}

/** The editor's face, NORMAL and INSERT; chrome stays on --mono. Each stack
    lists IBM Plex Mono before the platform default, so a glyph a face lacks
    falls back to the mono of the rest of the app. */
export const MONOS: MonoFace[] = [
	{ name: 'Fira Code', stack: "'Fira Code Variable', 'IBM Plex Mono', ui-monospace, monospace" },
	{ name: 'IBM Plex Mono', stack: "'IBM Plex Mono', ui-monospace, monospace" },
	{
		name: 'Inconsolata',
		stack: "'Inconsolata Variable', 'IBM Plex Mono', ui-monospace, monospace"
	},
	{ name: 'Fragment Mono', stack: "'Fragment Mono', 'IBM Plex Mono', ui-monospace, monospace" },
	{
		name: 'Recursive',
		stack: "'Recursive Variable', 'IBM Plex Mono', ui-monospace, monospace",
		variations: "'MONO' 1"
	}
];

export function monoVariations(stack: string): string {
	return MONOS.find((m) => m.stack === stack)?.variations ?? 'normal';
}

export const GUTTERS: [name: string, mode: GutterMode][] = [
	['Folders', 'folders'],
	['Spines', 'spines'],
	['Accordion', 'accordion']
];

export type ThemePref = 'system' | 'light' | 'dark';
export const THEMES: [name: string, value: ThemePref][] = [
	['System', 'system'],
	['Light', 'light'],
	['Dark', 'dark']
];

/* The rules drawn in a table block, styled per value by $lib/styles/tables.css. */
export type TablePref = 'rules' | 'booktabs' | 'frame' | 'grid' | 'ledger';
export const TABLES: [name: string, value: TablePref][] = [
	['Booktabs', 'booktabs'],
	['Rules', 'rules'],
	['Frame', 'frame'],
	['Grid', 'grid'],
	['Ledger', 'ledger']
];

export interface SizeDial {
	/** per shell, the px size at scale 1 of the text whose size the labels show */
	base: { desktop: number; phone: number };
	unit: 'pt' | 'px';
	/** every multiplier offered, 1 among them, ascending so h/l steps in order */
	scales: string[];
}

const PX_PER_PT = 4 / 3;

const tidy = (x: number) => String(Number(x.toFixed(4)));

function ptDial(base: SizeDial['base'], pts: number[]): SizeDial {
	const label = (scale: number) => Math.round((base.desktop * scale) / PX_PER_PT);
	const scales = pts
		.map((pt) => (pt * PX_PER_PT) / base.desktop)
		.filter((s) => label(s) !== label(1))
		.concat(1)
		.sort((a, b) => a - b)
		.map(tidy);
	return { base, unit: 'pt', scales };
}

/** Each of `pxs` is a tap-target and bar height. */
function pxDial(base: number, pxs: number[]): SizeDial {
	return {
		base: { desktop: base, phone: base },
		unit: 'px',
		scales: pxs.map((px) => tidy(px / base))
	};
}

/* Each base is, on its shell, the size of the paragraph, the largest heading,
   the note's title and a list row's title in the shell's default face,
   and the mono label of the chrome. */
export const NOTE_DIAL = ptDial({ desktop: 14.5, phone: 17 }, [9, 10, 11, 12, 13, 14, 16]);
export const HEADING_DIAL = ptDial({ desktop: 19, phone: 21.25 }, [12, 13, 14, 15, 16, 18, 21]);
export const TITLE_DIAL = ptDial({ desktop: 15.5, phone: 22 }, [9, 10, 11, 12, 13, 14, 16]);
export const LIST_DIAL = ptDial({ desktop: 14, phone: 17 }, [8, 9, 10, 11, 12, 13, 14]);
export const UI_DIAL = ptDial({ desktop: 12, phone: 12 }, [7, 8, 9, 10, 11, 12]);
export const BOX_DIAL = pxDial(44, [36, 40, 44, 48, 52]);

export function dialOptions(d: SizeDial, phone: boolean): [name: string, scale: string][] {
	const base = phone ? d.base.phone : d.base.desktop;
	const per = d.unit === 'pt' ? PX_PER_PT : 1;
	return d.scales.map((s) => [`${Math.round((base * Number(s)) / per)}${d.unit}`, s]);
}

/* Off is modeless. A click edits a block in place, and no bare key is a
   command. */
export type VimPref = 'off' | 'on';
export const VIMS: [name: string, value: VimPref][] = [
	['Off', 'off'],
	['On', 'on']
];

/* Vim keys hide the bar at either value: read `prefs.formatBarOn`, not `prefs.formatBar`. */
export type FormatBarPref = 'on' | 'off';
export const FORMAT_BARS: [name: string, value: FormatBarPref][] = [
	['On', 'on'],
	['Off', 'off']
];

/* stackW and stackH (state.svelte.ts) subtract the nav's footprint for each value. */
export type NavPref = 'rail' | 'strip';
export const NAVS: [name: string, value: NavPref][] = [
	['Rail', 'rail'],
	['Strip', 'strip']
];

export type TwinsPref = 'on' | 'off';
export const TWINS: [name: string, value: TwinsPref][] = [
	['On', 'on'],
	['Off', 'off']
];

/* Off draws a newline inside a paragraph or a quote as a space, as CommonMark
   does. */
export type BreaksPref = 'on' | 'off';
export const BREAKS: [name: string, value: BreaksPref][] = [
	['On', 'on'],
	['Off', 'off']
];

export type SpellcheckPref = 'on' | 'off';
export const SPELLCHECKS: [name: string, value: SpellcheckPref][] = [
	['On', 'on'],
	['Off', 'off']
];

export type JustifyPref = 'off' | 'kp' | 'kp-hyphen';
export const JUSTIFIES: [name: string, value: JustifyPref][] = [
	['Left', 'off'],
	['Justified', 'kp'],
	['Hyphenated', 'kp-hyphen']
];

/* tokens.css sets --bullet per value. */
export type BulletPref = 'dot' | 'dash';
export const BULLETS: [name: string, value: BulletPref][] = [
	['Dot', 'dot'],
	['Dash', 'dash']
];

function values<T extends string>(options: readonly (readonly [string, T])[]): T[] {
	return options.map(([, v]) => v);
}

function storedIn<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
	const v = browser ? localStorage.getItem(key) : null;
	return allowed.some((a) => a === v) ? (v as T) : fallback;
}

/** A stored scale not among `dial.scales` isn't reset to 1. */
export function storedScale(key: string, dial: SizeDial): string {
	const v = browser ? Number(localStorage.getItem(key)) : NaN;
	if (!Number.isFinite(v) || v <= 0) return '1';
	return dial.scales.reduce((a, b) => (Math.abs(+b - v) < Math.abs(+a - v) ? b : a));
}

function storedShare(key: string, fallback: string): string {
	const v = browser ? Number(localStorage.getItem(key) ?? NaN) : NaN;
	return v >= 0 && v <= 1 ? String(v) : fallback;
}

function storedPx(key: string, fallback: string): string {
	const v = browser ? Number(localStorage.getItem(key) || NaN) : NaN;
	return v > 0 ? String(Math.round(v)) : fallback;
}

const KEYS = {
	serif: 'ashtwin-serif',
	noteSize: 'ashtwin-note-size',
	headingSize: 'ashtwin-heading-size',
	titleSize: 'ashtwin-title-size',
	listSize: 'ashtwin-list-size',
	uiSize: 'ashtwin-ui-size',
	uiBox: 'ashtwin-ui-box',
	serifH: 'ashtwin-serif-h',
	serifT: 'ashtwin-serif-t',
	sans: 'ashtwin-sans',
	mono: 'ashtwin-mono',
	gutter: 'ashtwin-gutter',
	theme: 'ashtwin-theme',
	justify: 'ashtwin-justify',
	breaks: 'ashtwin-breaks',
	tables: 'ashtwin-tables',
	bullets: 'ashtwin-bullets',
	listTitles: 'ashtwin-list-titles',
	vim: 'ashtwin-vim',
	formatBar: 'ashtwin-format-bar',
	spellcheck: 'ashtwin-spellcheck',
	nav: 'ashtwin-nav',
	twins: 'ashtwin-twins',
	settingsH: 'ashtwin-settings-h',
	settingsW: 'ashtwin-settings-w',
	settingsHPhone: 'ashtwin-settings-h-phone'
} as const;

export type PrefKey = keyof typeof KEYS;

/** True for any device at /m, and for a phone at any other path (the root page
    redirects a phone at / or at a permalink to /m). */
export function phoneSurface(url: URL): boolean {
	return phoneShell(url) || /^\/m(\/|$)/.test(url.pathname);
}

const phone = browser && phoneSurface(new URL(location.href));

export const PREF_DEFAULTS = {
	serif: SERIFS[0]![1],
	noteSize: '1',
	headingSize: '1',
	titleSize: '1',
	listSize: '1',
	uiSize: '1',
	uiBox: '1',
	serifH: 'match',
	serifT: 'match',
	sans: PLEX_SANS[1],
	mono: MONOS[0]!.stack,
	gutter: 'folders',
	theme: 'system',
	justify: phone ? 'kp-hyphen' : 'kp',
	breaks: 'on',
	tables: 'booktabs',
	bullets: 'dot',
	listTitles: phone ? 'serif' : 'sans',
	vim: 'off',
	formatBar: 'on',
	spellcheck: 'on',
	nav: 'rail',
	twins: 'on',
	// the settings sheet's height, as a share of the room above its foot
	settingsH: '0.8',
	// its width in px; '' follows Interface text until a drag or a width key sets one
	settingsW: '',
	// the phone sheet's height, as a share of the screen below the status bar
	settingsHPhone: '0.56'
} as const satisfies Record<PrefKey, string>;

/** --ground of tokens.css, which the theme-color metas of app.html repeat. */
export const GROUND = { light: '#f6f2e9', dark: '#15171a' } as const;

/** Device settings, which outlive a sign-out. */
export const PREF_KEYS: readonly string[] = Object.values(KEYS);

/** Stores the inherited scale whatever its value, or the heading and list
    dials would follow the note and Interface dials on every load. */
export function inheritDials(): void {
	for (const [key, dial, from] of [
		[KEYS.headingSize, HEADING_DIAL, KEYS.noteSize],
		[KEYS.listSize, LIST_DIAL, KEYS.uiSize]
	] as const) {
		if (localStorage.getItem(key) === null) localStorage.setItem(key, storedScale(from, dial));
	}
}
if (browser) {
	try {
		inheritDials();
	} catch {
		// A failed write leaves each unstored dial at 1.
	}
}

class Prefs {
	serif = $state(storedIn(KEYS.serif, values(SERIFS), PREF_DEFAULTS.serif));
	noteSize = $state(storedScale(KEYS.noteSize, NOTE_DIAL));
	headingSize = $state(storedScale(KEYS.headingSize, HEADING_DIAL));
	titleSize = $state(storedScale(KEYS.titleSize, TITLE_DIAL));
	listSize = $state(storedScale(KEYS.listSize, LIST_DIAL));
	uiSize = $state(storedScale(KEYS.uiSize, UI_DIAL));
	uiBox = $state(storedScale(KEYS.uiBox, BOX_DIAL));
	serifH = $state(storedIn(KEYS.serifH, values(HEADING_SERIFS), PREF_DEFAULTS.serifH));
	serifT = $state(storedIn(KEYS.serifT, values(HEADING_SERIFS), PREF_DEFAULTS.serifT));
	sans = $state(storedIn(KEYS.sans, values(SANS), PREF_DEFAULTS.sans));
	mono = $state(
		storedIn(
			KEYS.mono,
			MONOS.map((m) => m.stack),
			PREF_DEFAULTS.mono
		)
	);
	gutter = $state(storedIn(KEYS.gutter, values(GUTTERS), PREF_DEFAULTS.gutter));
	theme = $state(storedIn(KEYS.theme, values(THEMES), PREF_DEFAULTS.theme));
	justify = $state(storedIn(KEYS.justify, values(JUSTIFIES), PREF_DEFAULTS.justify));
	breaks = $state(storedIn(KEYS.breaks, values(BREAKS), PREF_DEFAULTS.breaks));
	tables = $state(storedIn(KEYS.tables, values(TABLES), PREF_DEFAULTS.tables));
	bullets = $state(storedIn(KEYS.bullets, values(BULLETS), PREF_DEFAULTS.bullets));
	listTitles = $state(storedIn(KEYS.listTitles, values(LIST_FACES), PREF_DEFAULTS.listTitles));
	vim = $state(storedIn(KEYS.vim, values(VIMS), PREF_DEFAULTS.vim));
	formatBar = $state(storedIn(KEYS.formatBar, values(FORMAT_BARS), PREF_DEFAULTS.formatBar));
	spellcheck = $state(storedIn(KEYS.spellcheck, values(SPELLCHECKS), PREF_DEFAULTS.spellcheck));
	nav = $state(storedIn(KEYS.nav, values(NAVS), PREF_DEFAULTS.nav));
	twins = $state(storedIn(KEYS.twins, values(TWINS), PREF_DEFAULTS.twins));
	settingsH = $state(storedShare(KEYS.settingsH, PREF_DEFAULTS.settingsH));
	settingsW = $state(storedPx(KEYS.settingsW, PREF_DEFAULTS.settingsW));
	settingsHPhone = $state(storedShare(KEYS.settingsHPhone, PREF_DEFAULTS.settingsHPhone));

	get formatBarOn(): boolean {
		return this.vim === 'off' && this.formatBar === 'on';
	}

	/** Runs at startup and after every set(), so it must stay idempotent. */
	apply() {
		if (!browser) return;
		const root = document.documentElement;
		root.style.setProperty('--serif', this.serif);
		root.style.setProperty('--sans', this.sans);
		root.style.setProperty('--mono-edit', this.mono);
		root.style.setProperty('--mono-edit-vf', monoVariations(this.mono));
		root.style.setProperty('--note-scale', this.noteSize);
		root.style.setProperty('--heading-scale', this.headingSize);
		root.style.setProperty('--title-scale', this.titleSize);
		root.style.setProperty('--list-scale', this.listSize);
		root.style.setProperty('--ui-scale', this.uiSize);
		root.style.setProperty('--box-scale', this.uiBox);
		// With the inline override cleared, the `var(--serif)` of tokens.css applies.
		for (const [token, face] of [
			['--serif-h', this.serifH],
			['--serif-t', this.serifT]
		] as const) {
			if (face === 'match') root.style.removeProperty(token);
			else root.style.setProperty(token, face);
		}
		const list =
			this.listTitles === 'sans'
				? this.sans
				: this.listTitles === 'serif'
					? this.serif
					: this.listTitles;
		root.style.setProperty('--list-face', list);
		// The list CSS sets a serif a size larger in a row than Plex Sans.
		root.dataset.listTitles = list === PLEX_SANS[1] ? 'sans' : 'serif';
		root.dataset.tables = this.tables;
		root.dataset.bullets = this.bullets;
		root.dataset.vim = this.vim;
		// tokens.css sets every color with light-dark().
		root.style.colorScheme = this.theme === 'system' ? 'light dark' : this.theme;
		// The theme-color metas of app.html pick a color by the OS scheme, so a
		// forced theme sets both to its own --ground.
		for (const scheme of ['light', 'dark'] as const) {
			document
				.querySelector(`meta[name="theme-color"][media*="${scheme}"]`)
				?.setAttribute('content', GROUND[this.theme === 'system' ? scheme : this.theme]);
		}
	}

	set<K extends PrefKey>(key: K, value: Prefs[K]) {
		(this as Prefs)[key] = value;
		if (browser) localStorage.setItem(KEYS[key], value);
		this.apply();
	}
}

export const prefs = new Prefs();
