import { describe, expect, it } from 'vitest';

import { PREF_DEFAULTS } from './prefs.svelte';
import {
	mobileSettingsRows,
	pageStops,
	settingsRows,
	stepSetting,
	type SettingsPage,
	type SettingsRow,
	type SettingsStop
} from './settings';

const rowOf = (key: SettingsRow['key'], rows = settingsRows()) => rows.find((r) => r.key === key)!;

const PAGES: SettingsPage[] = ['fonts', 'sizes', 'layout', 'appearance', 'editing', 'account'];
const FONTS = [
	'Body font',
	'Heading font',
	'Title font',
	'List font',
	'Interface font',
	'Editing font'
];
const SIZES = ['Body size', 'Heading size', 'Title size', 'List size', 'Interface size'];
const LAYOUT = ['Alignment', 'Line breaks', 'Bullets', 'Table style'];
const APPEARANCE = ['Theme', 'Control size', 'Navigation', 'Logo animation', 'Stacked notes'];
const EDITING = ['Vim keys', 'Format bar', 'Spellcheck'];

describe('settingsRows', () => {
	it('gives every row a non-empty option list and an in-range current', () => {
		const rows = settingsRows();
		expect(rows.length).toBeGreaterThan(0);
		for (const r of rows) {
			expect(r.options.length).toBeGreaterThan(0);
			expect(r.values).toHaveLength(r.options.length);
			expect(r.current).toBeGreaterThanOrEqual(0);
			expect(r.current).toBeLessThan(r.options.length);
		}
	});

	it('offers exactly the settled rows, in order', () => {
		expect(settingsRows().map((r) => r.label)).toEqual([
			...FONTS,
			...SIZES,
			...LAYOUT,
			...APPEARANCE,
			...EDITING
		]);
	});

	it('keeps each group in one run on every page', () => {
		for (const page of PAGES) {
			const runs = settingsRows()
				.filter((r) => r.page === page)
				.map((r) => r.group)
				.filter((g, i, all) => g !== all[i - 1]);
			expect(new Set(runs).size, String(page)).toBe(runs.length);
		}
	});

	it('marks the option each pref starts on', () => {
		for (const r of settingsRows()) {
			expect(r.def, r.label).toBeGreaterThanOrEqual(0);
			expect(r.values[r.def]).toBe(PREF_DEFAULTS[r.key as keyof typeof PREF_DEFAULTS]);
		}
	});

	it('opens modeless and round-trips the vim pref through its row', async () => {
		const { prefs } = await import('./prefs.svelte');
		const row = rowOf('vim');
		expect(prefs.vim).toBe('off');
		expect(row.options).toEqual(['Off', 'On']);
		row.set(1);
		expect(prefs.vim).toBe('on');
		row.set(0);
		expect(prefs.vim).toBe('off');
	});

	it('opens justified, without hyphens, and round-trips the justify pref', async () => {
		const { prefs } = await import('./prefs.svelte');
		const row = rowOf('justify');
		expect(prefs.justify).toBe('kp');
		expect(row.options).toEqual(['Left', 'Justified', 'Hyphenated']);
		expect(row.def).toBe(1);
		row.set(0);
		expect(prefs.justify).toBe('off');
		row.set(2);
		expect(prefs.justify).toBe('kp-hyphen');
		row.set(1);
		expect(prefs.justify).toBe('kp');
	});

	it('opens on the size the app has always drawn and round-trips it', async () => {
		const { prefs } = await import('./prefs.svelte');
		const row = rowOf('noteSize');
		expect(prefs.noteSize).toBe('1');
		expect(row.options[row.current]).toBe('11pt');
		row.set(row.options.indexOf('13pt'));
		expect(prefs.noteSize).toBe('1.1954');
		row.set(row.options.indexOf('11pt'));
		expect(prefs.noteSize).toBe('1');
	});

	it('names the same rung by what each shell renders', () => {
		const label = (r: SettingsRow) => r.options[r.current];
		expect(label(rowOf('noteSize'))).toBe('11pt');
		expect(label(rowOf('noteSize', mobileSettingsRows()))).toBe('13pt');
	});

	it('round-trips the table pref through its row', async () => {
		const { prefs } = await import('./prefs.svelte');
		const row = rowOf('tables');
		expect(prefs.tables).toBe('booktabs');
		row.set(1);
		expect(prefs.tables).toBe('rules');
		row.set(4);
		expect(prefs.tables).toBe('ledger');
		row.set(0);
		expect(prefs.tables).toBe('booktabs');
	});
});

describe('mobileSettingsRows', () => {
	it('offers every row but the desktop-only ones', () => {
		expect(mobileSettingsRows().map((r) => r.label)).toEqual([
			...FONTS.filter((f) => f !== 'Editing font'),
			...SIZES,
			...LAYOUT,
			'Theme',
			'Control size'
		]);
	});
});

describe('pageStops', () => {
	const names = (stops: SettingsStop[]) =>
		stops.map((s) => (typeof s === 'string' ? `> ${s}` : s.label));

	it('makes the first page one link for each page, and puts the rows on the pages', () => {
		expect(names(pageStops(settingsRows(), null))).toEqual([
			'> fonts',
			'> sizes',
			'> layout',
			'> appearance',
			'> editing'
		]);
		expect(names(pageStops(settingsRows(), 'fonts'))).toEqual(FONTS);
		expect(names(pageStops(settingsRows(), 'sizes'))).toEqual(SIZES);
		expect(names(pageStops(settingsRows(), 'layout'))).toEqual(LAYOUT);
		expect(names(pageStops(settingsRows(), 'appearance'))).toEqual(APPEARANCE);
		expect(names(pageStops(settingsRows(), 'editing'))).toEqual(EDITING);
	});

	it('links no page that has no row on the phone', () => {
		expect(names(pageStops(mobileSettingsRows(), null))).toEqual([
			'> fonts',
			'> sizes',
			'> layout',
			'> appearance'
		]);
		expect(names(pageStops(mobileSettingsRows(), 'appearance'))).toEqual(['Theme', 'Control size']);
	});

	it('puts every row on exactly one page', () => {
		const rows = settingsRows();
		const onSomePage = PAGES.flatMap((page) => pageStops(rows, page)).filter(
			(s) => typeof s === 'object'
		);
		expect(onSomePage.map((r) => r.key).sort()).toEqual(rows.map((r) => r.key).sort());
	});
});

describe('stepSetting', () => {
	it('steps every row, including the last, and only that row', () => {
		for (const i of settingsRows().keys()) {
			const rows = settingsRows();
			const before = rows[i]!.current;
			const d = before < rows[i]!.options.length - 1 ? 1 : -1;
			stepSetting(rows[i]!, d);
			expect(settingsRows()[i]!.current).toBe(before + d);
			settingsRows().forEach((r, j) => {
				if (j !== i) expect(r.current).toBe(rows[j]!.current);
			});
			stepSetting(settingsRows()[i]!, d === 1 ? -1 : 1);
			expect(settingsRows()[i]!.current).toBe(before);
		}
	});

	it('stops at either end instead of wrapping', () => {
		const row = () => rowOf('tables');
		const n = row().options.length;
		for (let k = 0; k <= n; k++) stepSetting(row(), -1);
		expect(row().current).toBe(0);
		for (let k = 0; k <= n; k++) stepSetting(row(), 1);
		expect(row().current).toBe(n - 1);
		row().set(0);
	});
});
