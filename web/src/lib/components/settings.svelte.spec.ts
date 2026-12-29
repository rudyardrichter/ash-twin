import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { color } from '$lib/app/color.svelte';
import { PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';
import { handleKeydown } from '$lib/app/keys';
import type { SettingsPage } from '$lib/app/settings';
import { app } from '$lib/app/state.svelte';
import { USER_KEY } from '$lib/auth/remembered';
import { notes } from '$lib/notes/store.svelte';
import { wordsOf } from '$lib/report/spot';

import Settings from '$lib/components/Settings.svelte';
// the sheet's width scales with the ui dial, so the drag math requires the tokens
import '$lib/styles/tokens.css';

vi.mock('$lib/auth/account.svelte', () => ({
	account: { load() {}, user: null, leaving: 'idle', failed: null }
}));

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

function open(page: SettingsPage | null = null) {
	app.openSettings(page);
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Settings, { target });
	flushSync();
}

const rowEl = (label: string) =>
	[...target!.querySelectorAll<HTMLElement>('.row')].find(
		(r) => r.querySelector('.name')!.textContent === label
	)!;

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	app.overlay = null;
	app.settingsSel = 0;
	app.settingsPage = null;
	color.hue = null;
	notes.self = null;
	localStorage.removeItem(USER_KEY);
	prefs.set('settingsH', PREF_DEFAULTS.settingsH);
	prefs.set('settingsW', PREF_DEFAULTS.settingsW);
	prefs.set('tables', PREF_DEFAULTS.tables);
	prefs.set('noteSize', PREF_DEFAULTS.noteSize);
});

const stopOf = (key: string) =>
	app.settingsPageStops.findIndex((s) => (typeof s === 'string' ? s === key : s.key === key));
const names = () => [...target!.querySelectorAll('.row .label .name')].map((n) => n.textContent);
const heading = () => target!.querySelector('header h2')!.textContent;

describe('the settings sheet', () => {
	it('gives none of its words to a problem report', () => {
		open('layout');
		expect(wordsOf(rowEl('Table style'))).toBeNull();
	});

	it('closes from its × button', async () => {
		open();
		await userEvent.click(target!.querySelector('[aria-label="close settings"]')!);
		expect(app.overlay).toBeNull();
	});

	it('closes on a click outside the sheet, and not on one inside it', async () => {
		open('layout');
		await userEvent.click(rowEl('Table style').querySelector('.hint')!);
		expect(app.overlay).toBe('settings');
		await userEvent.click(target!.querySelector('.scrim')!, { position: { x: 4, y: 4 } });
		expect(app.overlay).toBeNull();
	});

	it('draws every option of a row, checks the one in force, and picks on a press', async () => {
		open('layout');
		const groove = rowEl('Table style').querySelector('[role="radiogroup"]')!;
		const radios = [...groove.querySelectorAll('[role="radio"]')];
		expect(radios.map((r) => r.textContent!.trim())).toEqual([
			'Booktabs',
			'Rules',
			'Frame',
			'Grid',
			'Ledger'
		]);
		expect(groove.querySelector('[aria-checked="true"]')!.textContent!.trim()).toBe('Booktabs');
		await userEvent.click(radios[1]!);
		expect(prefs.tables).toBe('rules');
		flushSync();
		expect(groove.querySelector('[aria-checked="true"]')!.textContent!.trim()).toBe('Rules');
	});

	it.each(['fonts', 'sizes', 'layout', 'appearance', 'editing'] as const)(
		'draws a sample in each option of the %s page',
		(page) => {
			open(page);
			const samples = [...document.querySelectorAll('[role="radio"] .sample')];
			expect(samples.length).toBeGreaterThan(0);
			expect(samples.filter((s) => s.childElementCount === 0)).toEqual([]);
		}
	);

	it.each(['on', 'off'] as const)(
		'turns the logo of the On option only, with the animation %s',
		(value) => {
			prefs.set('twins', value);
			open('appearance');
			const logos = [...rowEl('Logo animation').querySelectorAll('.sample svg')];
			expect(logos.map((svg) => svg.getAnimations().length)).toEqual([1, 0]);
			prefs.set('twins', PREF_DEFAULTS.twins);
		}
	);

	it('resizes its height from the top edge with the arrow keys', async () => {
		open();
		target!.querySelector<HTMLElement>('[aria-label="settings height"]')!.focus();
		await userEvent.keyboard('{ArrowDown}');
		expect(prefs.settingsH).toBe('0.7');
		await userEvent.keyboard('{End}');
		expect(prefs.settingsH).toBe('1');
		await userEvent.keyboard('{Home}');
		expect(prefs.settingsH).toBe('0');
	});

	it('resizes its width from the right edge with the arrow keys, within the window', async () => {
		open();
		const before = target!.querySelector<HTMLElement>('#settings')!.offsetWidth;
		const widest = innerWidth - 64 - 8;
		target!.querySelector<HTMLElement>('[aria-label="settings width"]')!.focus();
		await userEvent.keyboard('{ArrowLeft}');
		expect(Number(prefs.settingsW)).toBe(Math.min(widest, Math.max(320, before - 40)));
		await userEvent.keyboard('{Home}');
		expect(prefs.settingsW).toBe('320');
		await userEvent.keyboard('{End}');
		expect(prefs.settingsW).toBe(String(widest));
	});

	it('keeps Space and Enter on its close button, so the global keys never see them', async () => {
		open();
		const seen = vi.fn();
		addEventListener('keydown', seen);
		target!.querySelector<HTMLElement>('[aria-label="close settings"]')!.focus();
		await userEvent.keyboard(' ');
		removeEventListener('keydown', seen);
		expect(app.overlay).toBeNull();
		expect(seen).not.toHaveBeenCalled();
	});

	// A separator's children are presentational, so a heading or button inside one
	// would vanish from the accessibility tree.
	it('leaves its heading and buttons outside the separators', () => {
		open();
		for (const sep of target!.querySelectorAll('[role="separator"]'))
			expect(sep.querySelector('h2, button')).toBeNull();
	});

	it('marks on the page what the selected row changes, and clears the mark on close', () => {
		open('layout');
		app.settingsSel = stopOf('justify');
		flushSync();
		expect(document.documentElement.dataset.settingsMark).toBe('justify');
		app.overlay = null;
		flushSync();
		expect(document.documentElement.dataset.settingsMark).toBeUndefined();
	});

	it('draws the color row as the hue picker, and Esc from its slider goes back a page', async () => {
		localStorage.setItem(USER_KEY, JSON.stringify({ id: 'u1', handle: 'ada' }));
		color.hue = 187;
		open('account');
		const input = rowEl('Your color').querySelector<HTMLInputElement>('input[type="range"]')!;
		expect(input.valueAsNumber).toBe(187);
		input.focus();
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(app.overlay).toBe('settings');
		expect(app.settingsPage).toBeNull();
		expect(rowEl('Account').classList).toContain('sel');
	});
});

describe('the first page of the settings sheet', () => {
	const PAGES = ['Fonts', 'Font sizes', 'Text layout', 'Appearance', 'Editing'];

	it('is one link for each page, with no option and no heading', () => {
		open();
		expect(names()).toEqual(PAGES);
		expect(target!.querySelector('[role="radiogroup"]')).toBeNull();
		expect(target!.querySelector('.group h3')).toBeNull();
		for (const hint of target!.querySelectorAll('.row .hint'))
			expect(hint.textContent).not.toBe('');
	});

	it('adds the Account link for a person the device remembers', () => {
		localStorage.setItem(USER_KEY, JSON.stringify({ id: 'u1', handle: 'ada' }));
		open();
		expect(names()).toEqual([...PAGES, 'Account']);
	});

	it('adds the Account link when the sign-in answers under the open sheet', () => {
		open();
		expect(names()).toEqual(PAGES);
		notes.self = 'u1';
		flushSync();
		expect(names()).toEqual([...PAGES, 'Account']);
		expect(app.settingsPageStops.at(-1)).toBe('account');
	});

	it.each([
		['Text layout', ['Alignment', 'Line breaks', 'Bullets', 'Table style']],
		['Appearance', ['Theme', 'Control size', 'Navigation', 'Logo animation', 'Stacked notes']],
		['Editing', ['Vim keys', 'Format bar', 'Spellcheck']]
	])('opens %s from its link, with its rows under no heading', async (page, rows) => {
		open();
		await userEvent.click(rowEl(page));
		flushSync();
		expect(heading()).toBe(page);
		expect(names()).toEqual(rows);
		expect(target!.querySelector('.group h3')).toBeNull();
	});
});

describe('the Font sizes page of the settings sheet', () => {
	const SIZES = ['Body size', 'Heading size', 'Title size', 'List size', 'Interface size'];
	const key = async (keys: string) => {
		await userEvent.keyboard(keys);
		flushSync();
	};

	it('opens from its link, and its back button shows the first page again', async () => {
		open();
		expect(heading()).toBe('Settings');
		expect(names()).not.toContain('Body size');
		await userEvent.click(rowEl('Font sizes'));
		flushSync();
		expect(heading()).toBe('Font sizes');
		expect(names()).toEqual(SIZES);
		expect([...target!.querySelectorAll('.group h3')].map((h) => h.textContent)).toEqual([
			'Reading',
			'Interface'
		]);
		await userEvent.click(target!.querySelector('[aria-label="back to settings"]')!);
		flushSync();
		expect(heading()).toBe('Settings');
		expect(app.overlay).toBe('settings');
		expect(app.settingsSel).toBe(stopOf('sizes'));
		expect(rowEl('Font sizes').classList).toContain('sel');
	});

	it('has the Fonts page beside it, with a font for each kind of text', async () => {
		open();
		expect(names().slice(0, 2)).toEqual(['Fonts', 'Font sizes']);
		await userEvent.click(rowEl('Fonts'));
		flushSync();
		expect(heading()).toBe('Fonts');
		expect(names()).toEqual([
			'Body font',
			'Heading font',
			'Title font',
			'List font',
			'Interface font',
			'Editing font'
		]);
		expect([...target!.querySelectorAll('.group h3')].map((h) => h.textContent)).toEqual([
			'Reading',
			'Interface',
			'Editing'
		]);
	});

	it('draws its link as one line, the chevron beside the label', () => {
		open();
		const link = rowEl('Font sizes');
		const label = link.querySelector('.label')!.getBoundingClientRect();
		const chevron = link.querySelector('svg')!.getBoundingClientRect();
		expect(chevron.left).toBeGreaterThanOrEqual(label.right);
		expect(chevron.top).toBeLessThan(label.bottom);
		expect(link.querySelector('[role="radiogroup"]')).toBeNull();
	});

	describe('with the keys', () => {
		const listen = () => addEventListener('keydown', handleKeydown);
		afterEach(() => removeEventListener('keydown', handleKeydown));

		it('opens on Enter, steps a size with h and l, and goes back on Esc', async () => {
			open();
			listen();
			app.settingsSel = stopOf('sizes');
			await key('l');
			expect(app.settingsPage).toBeNull();
			await key('{Enter}');
			expect(app.settingsPage).toBe('sizes');
			expect(app.settingsSel).toBe(0);
			expect(document.documentElement.dataset.settingsMark).toBe('noteSize');
			await key('l');
			expect(Number(prefs.noteSize)).toBeGreaterThan(1);
			await key('h');
			expect(prefs.noteSize).toBe('1');
			await key('jjjjjj');
			expect(app.settingsSel).toBe(SIZES.length - 1);
			await key('{Escape}');
			expect(app.overlay).toBe('settings');
			expect(app.settingsPage).toBeNull();
			expect(app.settingsSel).toBe(stopOf('sizes'));
			await key('{Escape}');
			expect(app.overlay).toBeNull();
		});

		it('stays open while Enter is held on the link', () => {
			open();
			listen();
			app.settingsSel = stopOf('sizes');
			dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
			dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true }));
			flushSync();
			expect(app.settingsPage).toBe('sizes');
			expect(app.overlay).toBe('settings');
		});

		it('opens on its first page the next time', async () => {
			open();
			listen();
			app.settingsTo('sizes');
			await key(',');
			expect(app.overlay).toBeNull();
			app.openSettings();
			flushSync();
			expect(heading()).toBe('Settings');
			expect(app.settingsSel).toBe(0);
		});
	});
});
