import {
	BOX_DIAL,
	BREAKS,
	BULLETS,
	FORMAT_BARS,
	GUTTERS,
	HEADING_DIAL,
	HEADING_SERIFS,
	JUSTIFIES,
	LIST_DIAL,
	LIST_FACES,
	MONOS,
	NAVS,
	NOTE_DIAL,
	PREF_DEFAULTS,
	SANS,
	SERIFS,
	SPELLCHECKS,
	TABLES,
	THEMES,
	TITLE_DIAL,
	TWINS,
	UI_DIAL,
	VIMS,
	dialOptions,
	monoVariations,
	prefs,
	type PrefKey
} from '$lib/app/prefs.svelte';
import { remembered } from '$lib/auth/remembered';
import { notes } from '$lib/notes/store.svelte';

import { color, defaultHue, PALETTE } from './color.svelte';
import { surfaceError } from './errors';

export type SettingsGroup = 'Reading' | 'Interface' | 'Editing';

export type RowKind = 'face' | 'size' | 'choice' | 'color';

/** A page that a link on the sheet's first page opens. */
export type SettingsPage = 'fonts' | 'sizes' | 'layout' | 'appearance' | 'editing' | 'account';

/** Each hint must be true on the phone too, where a page has fewer rows. */
export const SETTINGS_PAGES: Record<SettingsPage, { label: string; hint: string }> = {
	fonts: {
		label: 'Fonts',
		hint: 'The font of body text, headings, titles, lists and the interface.'
	},
	sizes: {
		label: 'Font sizes',
		hint: 'The size of body text, headings, titles, lists and the interface.'
	},
	layout: {
		label: 'Text layout',
		hint: 'Alignment, line breaks, bullets and tables.'
	},
	appearance: {
		label: 'Appearance',
		hint: "The theme, and the look of the app's controls."
	},
	editing: {
		label: 'Editing',
		hint: 'Vim keys, the format bar and spellcheck.'
	},
	account: {
		label: 'Account',
		hint: 'Your color, passkeys, devices and connected apps, and sign out.'
	}
};

export interface SettingsRow {
	key: PrefKey | 'color';
	page: SettingsPage;
	group?: SettingsGroup;
	label: string;
	hint: string;
	kind: RowKind;
	options: string[];
	values: string[];
	/** index into `options` of the value in force */
	current: number;
	/** index of the option a fresh install starts on, -1 for none */
	def: number;
	styleOf?: (i: number) => string | undefined;
	desktopOnly?: boolean;
	set: (i: number) => void;
	/** Any allowed hue, including ones off the ring. */
	hue?: { value: number; set: (hue: number) => void };
}

type RowCopy = Pick<
	SettingsRow,
	'page' | 'group' | 'kind' | 'label' | 'hint' | 'styleOf' | 'desktopOnly'
>;

function row<K extends PrefKey>(
	key: K,
	table: readonly (readonly [string, (typeof prefs)[K]])[],
	copy: RowCopy
): SettingsRow {
	return {
		key,
		...copy,
		options: table.map(([name]) => name),
		values: table.map(([, v]) => v),
		current: Math.max(
			0,
			table.findIndex(([, v]) => v === prefs[key])
		),
		def: table.findIndex(([, v]) => v === PREF_DEFAULTS[key]),
		set: (i) => prefs.set(key, table[i]![1])
	};
}

function colorRow(): SettingsRow[] {
	const me = remembered();
	if (!me) return [];
	const hue = color.hue ?? defaultHue(me.handle);
	const ring = PALETTE.some(([, h]) => h === hue)
		? PALETTE
		: [...PALETTE, [`custom ${hue}°`, hue] as const];
	const save = (h: number) => void color.set(h).catch(surfaceError("Your color didn't save."));
	return [
		{
			key: 'color',
			page: 'account',
			label: 'Your color',
			hint: 'Other people see your notes and your cursor in this color.',
			kind: 'color',
			options: ring.map(([name]) => name),
			values: ring.map(([, h]) => String(h)),
			current: ring.findIndex(([, h]) => h === hue),
			def: ring.findIndex(([, h]) => h === defaultHue(me.handle)),
			styleOf: (i) => `color:light-dark(hsl(${ring[i]![1]} 50% 38%),hsl(${ring[i]![1]} 50% 68%))`,
			set: (i) => save(ring[i]![1]),
			hue: { value: hue, set: save }
		}
	];
}

/** Call inside a `$derived` to stay live. `phone` only picks which shell the
    size dials are labeled for. */
export function settingsRows(phone = false): SettingsRow[] {
	const face = (v: string) =>
		`font-family:${{ match: 'var(--serif)', serif: 'var(--serif)', sans: 'var(--sans)' }[v] ?? v}`;
	const size = (group: SettingsGroup, label: string, hint: string): RowCopy => ({
		group,
		kind: 'size',
		page: 'sizes',
		label,
		hint
	});
	return [
		row('serif', SERIFS, {
			group: 'Reading',
			kind: 'face',
			page: 'fonts',
			label: 'Body font',
			hint: 'The font for the text of your notes.',
			styleOf: (i) => face(SERIFS[i]![1])
		}),
		row('serifH', HEADING_SERIFS, {
			group: 'Reading',
			kind: 'face',
			page: 'fonts',
			label: 'Heading font',
			hint: 'The font for headings in a note. Match uses the body font.',
			styleOf: (i) => face(HEADING_SERIFS[i]![1])
		}),
		row('serifT', HEADING_SERIFS, {
			group: 'Reading',
			kind: 'face',
			page: 'fonts',
			label: 'Title font',
			hint: 'The font for the title of a note, at its top and on its tab. Match uses the body font.',
			styleOf: (i) => face(HEADING_SERIFS[i]![1])
		}),
		row('listTitles', LIST_FACES, {
			group: 'Interface',
			kind: 'face',
			page: 'fonts',
			label: 'List font',
			hint: 'The font for note titles in lists and backlinks. Interface and Body use those fonts.',
			styleOf: (i) => face(LIST_FACES[i]![1])
		}),
		row('sans', SANS, {
			group: 'Interface',
			kind: 'face',
			page: 'fonts',
			label: 'Interface font',
			hint: 'The font for menus, buttons and labels.',
			styleOf: (i) => face(SANS[i]![1])
		}),
		row(
			'mono',
			MONOS.map((m) => [m.name, m.stack] as const),
			{
				group: 'Editing',
				kind: 'face',
				page: 'fonts',
				label: 'Editing font',
				hint: 'The font for editing markdown.',
				styleOf: (i) =>
					`font-family:${MONOS[i]!.stack};font-variation-settings:${monoVariations(MONOS[i]!.stack)}`,
				desktopOnly: true
			}
		),
		row(
			'noteSize',
			dialOptions(NOTE_DIAL, phone),
			size('Reading', 'Body size', 'The size for the text of your notes.')
		),
		row(
			'headingSize',
			dialOptions(HEADING_DIAL, phone),
			size(
				'Reading',
				'Heading size',
				'The size for headings in a note. The number is the size of the largest heading.'
			)
		),
		row(
			'titleSize',
			dialOptions(TITLE_DIAL, phone),
			size('Reading', 'Title size', 'The size for the title at the top of a note.')
		),
		row(
			'listSize',
			dialOptions(LIST_DIAL, phone),
			size('Interface', 'List size', 'The size for the rows of note lists and backlinks.')
		),
		row(
			'uiSize',
			dialOptions(UI_DIAL, phone),
			size('Interface', 'Interface size', 'The size for menus, buttons and labels.')
		),
		row('justify', JUSTIFIES, {
			page: 'layout',
			kind: 'choice',
			label: 'Alignment',
			hint: 'Justified lines all end at the same edge. Hyphenated also splits long words.'
		}),
		row('breaks', BREAKS, {
			page: 'layout',
			kind: 'choice',
			label: 'Line breaks',
			hint: 'One line break starts a new line. When off, lines join until a blank line, as in standard markdown.'
		}),
		row('bullets', BULLETS, {
			page: 'layout',
			kind: 'choice',
			label: 'Bullets',
			hint: 'The mark in front of each item of a list.'
		}),
		row('tables', TABLES, {
			page: 'layout',
			kind: 'choice',
			label: 'Table style',
			hint: 'The lines drawn in and around tables.'
		}),
		row('theme', THEMES, {
			page: 'appearance',
			kind: 'choice',
			label: 'Theme',
			hint: 'System matches your device.'
		}),
		row('uiBox', dialOptions(BOX_DIAL, phone), {
			page: 'appearance',
			kind: 'size',
			label: 'Control size',
			hint: 'The size for buttons and bars, and the space around them.'
		}),
		row('nav', NAVS, {
			page: 'appearance',
			kind: 'choice',
			label: 'Navigation',
			hint: 'Where the app keeps its buttons.',
			desktopOnly: true
		}),
		row('twins', TWINS, {
			page: 'appearance',
			kind: 'choice',
			label: 'Logo animation',
			hint: 'The Ash Twin logo turns and pours sand. When off, it holds still.',
			desktopOnly: true
		}),
		row('gutter', GUTTERS, {
			page: 'appearance',
			kind: 'choice',
			label: 'Stacked notes',
			hint: "How notes that don't fit on screen show at the sides.",
			desktopOnly: true
		}),
		row('vim', VIMS, {
			page: 'editing',
			kind: 'choice',
			label: 'Vim keys',
			hint: 'Move and edit with vim keys and modes. When off, click a line to edit it.',
			desktopOnly: true
		}),
		row('formatBar', FORMAT_BARS, {
			page: 'editing',
			kind: 'choice',
			label: 'Format bar',
			hint: 'Bold, italic, headings and lists at the foot of the note you write in. Vim keys hide it.',
			desktopOnly: true
		}),
		row('spellcheck', SPELLCHECKS, {
			page: 'editing',
			kind: 'choice',
			label: 'Spellcheck',
			hint: 'The browser underlines misspelled words in the line you edit. ⇧ right-click a word for its fixes.',
			desktopOnly: true
		}),
		...colorRow()
	];
}

export function mobileSettingsRows(): SettingsRow[] {
	return settingsRows(true).filter((r) => !r.desktopOnly);
}

export type SettingsStop = SettingsRow | SettingsPage;

/** A signed-in person always has the Account link, for Sign out. */
export function pageStops(rows: SettingsRow[], page: SettingsPage | null): SettingsStop[] {
	if (page) return rows.filter((r) => r.page === page);
	const pages = new Set(rows.map((r) => r.page));
	if (notes.self !== null) pages.add('account');
	return [...pages];
}

export function stepSetting(r: SettingsRow, d: 1 | -1): void {
	const next = Math.min(r.options.length - 1, Math.max(0, r.current + d));
	if (next !== r.current) r.set(next);
}
