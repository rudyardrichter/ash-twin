import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';
import { session } from '$lib/auth/session.svelte';
import { search } from '$lib/mobile/search.svelte';
import { closeSettings, openSettings, shell } from '$lib/mobile/shell.svelte';
import { USER_KEY } from '$lib/auth/remembered';
import { wordsOf } from '$lib/report/spot';

import BottomSheet from '$lib/components/BottomSheet.svelte';

import { page } from './page-fake.svelte';
import SettingsSheet from './SettingsSheet.svelte';
// the sheet's height uses --safe-top and --tap-target
import '$lib/styles/tokens.css';

vi.mock('$lib/auth/account.svelte', () => ({
	account: { load() {}, user: null, leaving: 'idle', failed: null }
}));
vi.mock('$app/state', async () => ({ page: (await import('./page-fake.svelte')).page }));
vi.mock('$app/navigation', async (original) => {
	const { page } = await import('./page-fake.svelte');
	return {
		...(await original<object>()),
		pushState: (_url: string, state: App.PageState) => {
			pushes.push(state);
			page.state = state;
		},
		replaceState: (_url: string, state: App.PageState) => {
			pushes[pushes.length - 1] = state;
			page.state = state;
		}
	};
});

const pushes: App.PageState[] = [];

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

function open() {
	// Spec files running in parallel share this localStorage and write this key,
	// which adds the color row. Clear it in the same task as the mount.
	localStorage.removeItem(USER_KEY);
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(SettingsSheet, { target });
	openSettings();
	flushSync();
}

const sheet = () => document.getElementById('settings-sheet');
const header = () => sheet()!.querySelector('header')!;
const room = () => sheet()!.offsetHeight;
const top = () => sheet()!.getBoundingClientRect().top;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pauses before lifting, so the release goes by position and not by a flick. */
async function drag(dy: number) {
	const y0 = 400;
	header()
		.querySelector('h2')!
		.dispatchEvent(new PointerEvent('pointerdown', { clientY: y0, button: 0, bubbles: true }));
	const steps = 10;
	for (let i = 1; i <= steps; i++) {
		window.dispatchEvent(new PointerEvent('pointermove', { clientY: y0 + (dy * i) / steps }));
		await pause(5);
	}
	await pause(120);
	window.dispatchEvent(new PointerEvent('pointerup', { clientY: y0 + dy }));
	flushSync();
}

function tapTitle() {
	header()
		.querySelector('h2')!
		.dispatchEvent(new PointerEvent('pointerdown', { clientY: 300, button: 0, bubbles: true }));
	window.dispatchEvent(new PointerEvent('pointerup', { clientY: 300 }));
}

beforeEach(() => {
	vi.spyOn(history, 'back').mockImplementation(() => {
		page.state = {};
	});
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	page.state = {};
	pushes.length = 0;
	shell.editing = false;
	search.open = false;
	vi.restoreAllMocks();
	prefs.set('settingsHPhone', PREF_DEFAULTS.settingsHPhone);
	prefs.set('tables', PREF_DEFAULTS.tables);
});

describe('the phone settings sheet', () => {
	it('draws an icon on every row of every page', () => {
		open();
		const bare = () =>
			[...sheet()!.querySelectorAll('.row, .report')]
				.filter((r) => !r.querySelector('svg path[d]'))
				.map((r) => r.textContent.trim());
		expect(bare()).toEqual([]);
		for (const settings of ['fonts', 'sizes', 'layout', 'appearance'] as const) {
			page.state = { settings };
			flushSync();
			expect(sheet()!.querySelectorAll('.row').length, settings).toBeGreaterThan(0);
			expect(bare(), settings).toEqual([]);
		}
	});

	it('gives none of its words to a problem report', () => {
		open();
		expect(wordsOf(header())).toBeNull();
	});

	it('offers a link for each page of the phone, and each row of a page as a groove', () => {
		open();
		const names = () =>
			[...sheet()!.querySelectorAll('.row .label .name')].map((n) => n.textContent);
		expect(names()).toEqual(['Fonts', 'Font sizes', 'Text layout', 'Appearance']);
		expect(sheet()!.querySelector('.row [role="radiogroup"]')).toBeNull();
		page.state = { settings: 'layout' };
		flushSync();
		expect(names()).toEqual(['Alignment', 'Line breaks', 'Bullets', 'Table style']);
		expect(sheet()!.querySelectorAll('.row [role="radiogroup"]')).toHaveLength(4);
		page.state = { settings: 'appearance' };
		flushSync();
		expect(names()).toEqual(['Theme', 'Control size']);
		expect(sheet()!.querySelectorAll('.row [role="radiogroup"]')).toHaveLength(2);
	});

	it('opens Font sizes as a history entry, and goes back to the first page', async () => {
		open();
		const names = () =>
			[...sheet()!.querySelectorAll('.row .label .name')].map((n) => n.textContent);
		const heading = () => sheet()!.querySelector('h2')!.textContent;
		const link = [...sheet()!.querySelectorAll<HTMLElement>('.row.link')].find((r) =>
			r.textContent.includes('Font sizes')
		)!;
		await userEvent.click(link);
		flushSync();
		expect(page.state.settings).toBe('sizes');
		expect(heading()).toBe('Font sizes');
		expect(names()).toEqual([
			'Body size',
			'Heading size',
			'Title size',
			'List size',
			'Interface size'
		]);
		vi.mocked(history.back).mockImplementation(() => {
			page.state = { settings: true };
		});
		await userEvent.click(sheet()!.querySelector('[aria-label="back to settings"]')!);
		flushSync();
		expect(history.back).toHaveBeenCalledOnce();
		expect(heading()).toBe('Settings');
		expect(names()).toContain('Font sizes');
	});

	it('offers a font for each kind of text on the Fonts page, and no editing font', () => {
		open();
		page.state = { settings: 'fonts' };
		flushSync();
		expect(sheet()!.querySelector('h2')!.textContent).toBe('Fonts');
		expect([...sheet()!.querySelectorAll('.row .label .name')].map((n) => n.textContent)).toEqual([
			'Body font',
			'Heading font',
			'Title font',
			'List font',
			'Interface font'
		]);
	});

	it('closes from a page past both history entries', async () => {
		const go = vi.spyOn(history, 'go').mockImplementation(() => {
			page.state = {};
		});
		open();
		page.state = { settings: 'sizes' };
		flushSync();
		await userEvent.click(sheet()!.querySelector('[aria-label="close settings"]')!);
		expect(go).toHaveBeenCalledExactlyOnceWith(-2);
		expect(history.back).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(sheet()).toBeNull());
	});

	it('opens straight on a page as two entries, so back from it shows the first page', () => {
		localStorage.removeItem(USER_KEY);
		target = document.createElement('div');
		document.body.append(target);
		mounted = mount(SettingsSheet, { target });
		openSettings('appearance');
		flushSync();
		expect(pushes).toEqual([{ settings: true }, { settings: 'appearance' }]);
		expect(sheet()!.querySelector('h2')!.textContent).toBe('Appearance');
	});

	it("swaps the page it is on for the one asked for, and doesn't add an entry", () => {
		open();
		page.state = { settings: 'fonts' };
		pushes.push(page.state);
		flushSync();
		openSettings('account');
		flushSync();
		expect(pushes).toEqual([{ settings: true }, { settings: 'account' }]);
		expect(shell.settingsPage).toBe('account');
	});

	it('goes back once for two closes before the history moves', () => {
		const go = vi.spyOn(history, 'go').mockImplementation(() => {});
		open();
		page.state = { settings: 'sizes' };
		flushSync();
		closeSettings();
		closeSettings();
		expect(go).toHaveBeenCalledExactlyOnceWith(-2);
	});

	it("doesn't open a page on the entry that a close is leaving", () => {
		vi.spyOn(history, 'go').mockImplementation(() => {});
		open();
		page.state = { settings: 'sizes' };
		pushes.push(page.state);
		flushSync();
		closeSettings();
		openSettings('account');
		expect(pushes).toEqual([{ settings: true }, { settings: 'sizes' }]);
	});

	it('picks an option with a tap', async () => {
		open();
		page.state = { settings: 'layout' };
		flushSync();
		const groove = sheet()!.querySelector('[role="radiogroup"][aria-label="Table style"]')!;
		await userEvent.click(groove.querySelectorAll('[role="radio"]')[1]!);
		expect(prefs.tables).toBe('rules');
	});

	it('picks an option on a click with no press, as a screen reader sends', () => {
		open();
		page.state = { settings: 'layout' };
		flushSync();
		const groove = sheet()!.querySelector('[role="radiogroup"][aria-label="Table style"]')!;
		groove.querySelectorAll<HTMLElement>('[role="radio"]')[2]!.click();
		expect(prefs.tables).toBe('frame');
	});

	it('opens a history entry of its own, which back closes', async () => {
		open();
		expect(page.state.settings).toBe(true);
		page.state = {};
		flushSync();
		await vi.waitFor(() => expect(sheet()).toBeNull());
	});

	it('closes from its × button by going back', async () => {
		open();
		await userEvent.click(sheet()!.querySelector('[aria-label="close settings"]')!);
		expect(history.back).toHaveBeenCalledOnce();
		expect(shell.settings).toBe(false);
		await vi.waitFor(() => expect(sheet()).toBeNull());
	});

	it('maximizes and restores from its button, and keeps each height', async () => {
		open();
		const btn = () => sheet()!.querySelector<HTMLElement>('.bar [aria-label$="settings"]')!;
		expect(btn().getAttribute('aria-label')).toBe('maximize settings');
		await userEvent.click(btn());
		expect(prefs.settingsHPhone).toBe('1');
		flushSync();
		expect(btn().getAttribute('aria-label')).toBe('restore settings');
		await vi.waitFor(() => expect(top()).toBeCloseTo(innerHeight - room(), -1));
		await userEvent.click(btn());
		expect(prefs.settingsHPhone).toBe(PREF_DEFAULTS.settingsHPhone);
	});

	it('takes the height its title bar is dragged to', async () => {
		open();
		const before = Number(prefs.settingsHPhone);
		await drag(-0.2 * room());
		expect(Number(prefs.settingsHPhone)).toBeCloseTo(before + 0.2, 1);
	});

	it('maximizes on a drag that ends near the top, and restores to the height before it', async () => {
		open();
		await drag(-room());
		expect(prefs.settingsHPhone).toBe('1');
		flushSync();
		await userEvent.click(sheet()!.querySelector('[aria-label="restore settings"]')!);
		expect(prefs.settingsHPhone).toBe(PREF_DEFAULTS.settingsHPhone);
	});

	it('closes on a drag down past its lowest height, and keeps the height it had', async () => {
		open();
		await drag(0.5 * room());
		expect(shell.settings).toBe(false);
		expect(prefs.settingsHPhone).toBe(PREF_DEFAULTS.settingsHPhone);
	});

	it('reopens mid-slide at the height it keeps, not the one a drag let go at', async () => {
		open();
		await drag(0.5 * room());
		openSettings();
		flushSync();
		const rest = room() * (1 - Number(PREF_DEFAULTS.settingsHPhone));
		await vi.waitFor(() => expect(top() - (innerHeight - room())).toBeCloseTo(rest, -1));
	});

	it("doesn't take a tap while it slides away", () => {
		open();
		page.state = {};
		flushSync();
		expect(getComputedStyle(sheet()!).pointerEvents).toBe('none');
	});

	it('takes its controls out of reach while it slides away', () => {
		open();
		expect(sheet()!.getAttribute('role')).toBe('dialog');
		page.state = {};
		flushSync();
		expect(sheet()!.inert).toBe(true);
		expect(sheet()!.hasAttribute('role')).toBe(false);
		const btn = sheet()!.querySelector<HTMLElement>('[aria-label="close settings"]')!;
		btn.focus();
		expect(document.activeElement).not.toBe(btn);
	});

	it('toggles maximized on a tap of its title bar', () => {
		open();
		tapTitle();
		expect(prefs.settingsHPhone).toBe('1');
	});

	it('resizes from the grip with the arrow keys, Home, End and Enter', async () => {
		open();
		const grip = sheet()!.querySelector<HTMLElement>('[role="separator"]')!;
		grip.focus();
		await userEvent.keyboard('{ArrowUp}');
		expect(prefs.settingsHPhone).toBe('0.66');
		await userEvent.keyboard('{End}');
		expect(prefs.settingsHPhone).toBe('1');
		await userEvent.keyboard('{Home}');
		expect(prefs.settingsHPhone).toBe('0.25');
		await userEvent.keyboard('{Enter}');
		expect(prefs.settingsHPhone).toBe('1');
		await userEvent.keyboard('{Enter}');
		expect(prefs.settingsHPhone).toBe('0.25');
	});

	it('closes on Escape, unless a sheet over it takes that Escape', async () => {
		open();
		const over = document.createElement('section');
		over.className = 'sheet';
		document.body.append(over);
		await userEvent.keyboard('{Escape}');
		expect(shell.settings).toBe(true);
		// a closed sheet stays mounted and inert, and the rail's is on every screen
		over.inert = true;
		await userEvent.keyboard('{Escape}');
		expect(shell.settings).toBe(false);
		over.remove();
	});

	// The note page mounts its sheets before settings first loads, so theirs is
	// the first Escape listener on the window; a sheet mounted later is the second.
	it.each(['before', 'after'])(
		'only closes a real sheet over it on Escape, mounted %s it',
		async (when) => {
			const host = document.createElement('div');
			document.body.append(host);
			const props = $state({
				open: false,
				children: createRawSnippet(() => ({ render: () => '<p>tags</p>' }))
			});
			const mountSheet = () => mount(BottomSheet, { target: host, props });
			const over = when === 'before' ? mountSheet() : null;
			open();
			const app = over ?? mountSheet();
			try {
				props.open = true;
				flushSync();
				await userEvent.keyboard('{Escape}');
				expect(props.open).toBe(false);
				expect(shell.settings).toBe(true);
				await userEvent.keyboard('{Escape}');
				expect(shell.settings).toBe(false);
			} finally {
				void unmount(app);
				host.remove();
			}
		}
	);

	it('leaves Escape to the sign-in dialog over it', async () => {
		open();
		session.required = true;
		try {
			await userEvent.keyboard('{Escape}');
			expect(shell.settings).toBe(true);
		} finally {
			session.required = false;
		}
	});

	it('gives the screen up to a note edit or the search bar', () => {
		open();
		shell.editing = true;
		flushSync();
		expect(shell.settings).toBe(false);
		shell.editing = false;
		openSettings();
		flushSync();
		search.open = true;
		flushSync();
		expect(shell.settings).toBe(false);
	});

	it('keeps its title bar and buttons out of the separator', () => {
		open();
		const grip = sheet()!.querySelector('[role="separator"]')!;
		expect(grip.querySelector('h2, button')).toBeNull();
	});
});
