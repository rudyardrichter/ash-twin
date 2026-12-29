import { flushSync, mount, unmount } from 'svelte';
import { page as browser, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';
import { passkeys, sessions } from '$lib/auth/account.svelte';
import type { PasskeyInfo, SessionInfo } from '$lib/auth/apert';
import { openSettings, shell } from '$lib/mobile/shell.svelte';
import { tapLight } from '$lib/haptics';

import { page } from './page-fake.svelte';
import SettingsSheet from './SettingsSheet.svelte';
import '$lib/styles/tokens.css';

const fake = vi.hoisted(() => ({
	me: vi.fn(),
	passkeys: { list: vi.fn(), rename: vi.fn() },
	sessions: { list: vi.fn(), revokeOthers: vi.fn() }
}));
vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));
// Spec files running in parallel share localStorage, and the color row only
// shows for a remembered user.
vi.mock('$lib/auth/remembered', async (original) => ({
	...(await original<typeof import('$lib/auth/remembered')>()),
	remember: () => {},
	remembered: () => ({ id: 'u1', handle: 'dev' })
}));
vi.mock('$lib/haptics', () => ({ tapLight: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/state', async () => ({ page: (await import('./page-fake.svelte')).page }));
vi.mock('$app/navigation', async (original) => {
	const { page } = await import('./page-fake.svelte');
	return {
		...(await original<object>()),
		pushState: (_url: string, state: App.PageState) => {
			page.state = state;
		}
	};
});

const NOW = Date.now();
const mac: PasskeyInfo = {
	id: 'cred-mac',
	label: 'MacBook',
	created_at: NOW,
	last_used_at: NOW,
	publicKey: 'c3BraQ',
	alg: -7
};
const here: SessionInfo = {
	id: 's-here',
	label: 'iPhone · Safari',
	created_at: NOW,
	last_seen_at: NOW,
	current: true
};
const android: SessionInfo = {
	...here,
	id: 's-android',
	label: 'Android · Chrome',
	current: false
};

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

const sheet = () => document.getElementById('settings-sheet')!;
const names = () => [...sheet().querySelectorAll('.part .what b')].map((b) => b.textContent);
const button = (label: string) =>
	[...sheet().querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === label)!;
const dialog = () => sheet().querySelector('dialog');
const field = () => sheet().querySelector<HTMLInputElement>('.part input');

async function open(frame?: string) {
	target = document.createElement('div');
	if (frame) target.style.cssText = frame;
	document.body.append(target);
	mounted = mount(SettingsSheet, { target });
	openSettings('account');
	flushSync();
	await vi.waitFor(() => expect(names()).toHaveLength(3));
}

beforeEach(async () => {
	await browser.viewport(390, 844);
	fake.me.mockResolvedValue({
		user: { id: 'u1', handle: 'dev', display_name: 'Dev Person', created_at: 0, disabled_at: null }
	});
	fake.passkeys.list.mockResolvedValue([mac]);
	fake.sessions.list.mockResolvedValue([here, android]);
	vi.spyOn(history, 'back').mockImplementation(() => {
		page.state = {};
	});
	vi.spyOn(history, 'go').mockImplementation(() => {
		page.state = {};
	});
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	page.state = {};
	shell.keys = false;
	passkeys.rows = sessions.rows = null;
	passkeys.failed = sessions.failed = null;
	prefs.set('settingsHPhone', PREF_DEFAULTS.settingsHPhone);
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

describe('the account lists in the phone settings sheet', () => {
	it('show the passkeys and the sessions', async () => {
		await open();
		expect(names()).toEqual(['MacBook', 'iPhone · Safari', 'Android · Chrome']);
		expect(button('Add a passkey')).toBeDefined();
		expect(button('Sign out everywhere else')).toBeDefined();
	});

	it('line up their icons and names with those of the signed-in row', async () => {
		await open();
		const rows = [...sheet().querySelectorAll('.who, .part .row:has(> svg)')];
		expect(rows).toHaveLength(4);
		const middles = rows.map((r) => {
			const icon = r.querySelector('svg')!.getBoundingClientRect();
			return icon.left + icon.width / 2;
		});
		const names = rows.map((r) => r.querySelector('.label, .what')!.getBoundingClientRect().left);
		for (const x of middles) expect(x).toBeCloseTo(middles[0]!, 1);
		for (const x of names) expect(x).toBeCloseTo(names[0]!, 1);
	});

	it('tick once for each press of a button in the block, the popup included', async () => {
		await open();
		button('rename').click();
		expect(tapLight).toHaveBeenCalledTimes(1);
		button('Sign out everywhere else').click();
		flushSync();
		dialog()!.querySelector('button')!.click();
		expect(tapLight).toHaveBeenCalledTimes(3);
		sheet().querySelector<HTMLElement>('.part .what')!.click();
		expect(tapLight).toHaveBeenCalledTimes(3);
	});

	it('open the popup over the sheet, and its Escape leaves the sheet open', async () => {
		await open();
		button('Sign out everywhere else').click();
		flushSync();
		expect(dialog()!.matches(':modal')).toBe(true);
		const cancel = [...dialog()!.querySelectorAll('button')][0]!;
		const at = cancel.getBoundingClientRect();
		expect(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)).toBe(cancel);
		const box = dialog()!.getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(0);
		expect(box.right).toBeLessThanOrEqual(innerWidth);

		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(dialog()).toBeNull();
		expect(shell.settings).toBe(true);
		expect(fake.sessions.revokeOthers).not.toHaveBeenCalled();
		await userEvent.keyboard('{Escape}');
		expect(shell.settings).toBe(false);
	});

	it('keep Escape in the rename field, which closes alone', async () => {
		await open();
		button('rename').click();
		flushSync();
		expect(document.activeElement).toBe(field());
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(field()).toBeNull();
		expect(shell.settings).toBe(true);
	});

	it('stay open when the keyboard comes up for the rename field', async () => {
		await open();
		button('rename').click();
		flushSync();
		shell.keys = true;
		flushSync();
		expect(shell.settings).toBe(true);
	});

	it('still give the screen up to a keyboard that is not for the sheet', async () => {
		await open();
		shell.keys = true;
		flushSync();
		expect(shell.settings).toBe(false);
	});

	it('give the screen up when the focus goes from the rename field to a field of the page', async () => {
		const title = document.createElement('input');
		const pin = document.createElement('button');
		document.body.append(title, pin);
		try {
			await open();
			button('rename').click();
			flushSync();
			shell.keys = true;
			flushSync();
			// Android gives a tapped button the focus, and the keys haven't gone down yet
			pin.focus();
			flushSync();
			expect(shell.settings).toBe(true);
			title.focus();
			flushSync();
			expect(shell.settings).toBe(false);
		} finally {
			title.remove();
			pin.remove();
		}
	});

	it('fit the strip the keyboard leaves, at any height', async () => {
		prefs.set('settingsHPhone', '1');
		await open('position: fixed; inset: 0 0 auto; height: 420px; transform: translate3d(0, 0, 0)');
		// the sheet's top border is one px above its box
		await vi.waitFor(() => expect(Math.abs(sheet().getBoundingClientRect().top)).toBeLessThan(1.5));
		expect(sheet().getBoundingClientRect().bottom).toBeCloseTo(420, 0);
		expect(sheet().querySelector('.pane')!.getBoundingClientRect().height).toBeCloseTo(420, 0);
	});
});
