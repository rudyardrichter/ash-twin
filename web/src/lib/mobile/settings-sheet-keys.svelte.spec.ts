import { flushSync, mount, unmount } from 'svelte';
import { cdp, page as browser } from 'vitest/browser';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { passkeys, sessions } from '$lib/auth/account.svelte';
import type { PasskeyInfo, SessionInfo } from '$lib/auth/apert';
import KeyStrip from '$lib/keys/KeyStrip.svelte';
import { keys, NO_LIST } from '$lib/keys/state.svelte';
import { openSettings, shell } from '$lib/mobile/shell.svelte';

import { page } from './page-fake.svelte';
import SettingsSheet from './SettingsSheet.svelte';
import '$lib/styles/tokens.css';
import '../../routes/layout.css';

const fake = vi.hoisted(() => ({
	me: vi.fn(),
	passkeys: { list: vi.fn() },
	sessions: { list: vi.fn() }
}));
const setup = vi.hoisted(() => ({ finishSetup: vi.fn() }));
vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));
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
vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('$lib/keys/sync', () => ({ readKeys: () => Promise.resolve(), start: () => {} }));
vi.mock('$lib/keys/setup', () => setup);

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

let target: HTMLElement | null = null;
let mounted: Record<string, unknown>[] = [];

const sheet = () => document.getElementById('settings-sheet');
const heading = () =>
	[...(sheet()?.querySelectorAll('.part h3') ?? [])].find(
		(h) => h.textContent?.trim() === 'Private notes'
	);

beforeEach(async () => {
	await browser.viewport(390, 844);
	fake.me.mockResolvedValue({
		user: { id: 'u1', handle: 'dev', display_name: 'Dev Person', created_at: 0, disabled_at: null }
	});
	fake.passkeys.list.mockResolvedValue([mac]);
	fake.sessions.list.mockResolvedValue([here]);
	vi.spyOn(history, 'back').mockImplementation(() => {
		page.state = {};
	});
});

afterEach(() => {
	for (const m of mounted) void unmount(m);
	mounted = [];
	target?.remove();
	target = null;
	page.state = {};
	shell.keys = false;
	passkeys.rows = sessions.rows = null;
	passkeys.failed = sessions.failed = null;
	Object.assign(keys, {
		offered: true,
		on: false,
		setUp: false,
		needsSetup: false,
		problem: null,
		showPart: null,
		list: NO_LIST
	});
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

// On a device that needs setup, the private notes part imports ask.ts, which imports the mocked
// setup module, and no test waits. A file that ends during that import stops the whole run.
afterAll(() => vi.dynamicImportSettled());

describe('the strip on the phone page', () => {
	it('"Set it up" opens the settings sheet with the private notes part in view', async () => {
		Object.assign(keys, {
			on: true,
			setUp: false,
			needsSetup: true,
			list: { ...NO_LIST, read: 'answered' }
		});
		target = document.createElement('div');
		document.body.append(target);
		mounted.push(mount(KeyStrip, { target, props: { open: () => openSettings('account') } }));
		mounted.push(mount(SettingsSheet, { target }));
		flushSync();
		const strip = target.querySelector('.strip')!;
		expect(strip.textContent).toContain("Encryption is on, but this device isn't set up yet.");
		strip.querySelector<HTMLButtonElement>('button.act')!.click();
		flushSync();
		expect(shell.settings).toBe(true);
		await vi.waitFor(() => expect(heading()).toBeDefined());
		await vi.waitFor(() => expect(keys.showPart).toBeNull());
		// The passkey rows and the device rows above this part have rendered by now.
		expect(sheet()!.querySelectorAll('.part .what b').length).toBeGreaterThanOrEqual(2);
		// The sheet slides up, so the part is only in view when the slide ends.
		await vi.waitFor(() => {
			const box = sheet()!.getBoundingClientRect();
			const at = heading()!.getBoundingClientRect();
			expect(at.top).toBeGreaterThanOrEqual(box.top);
			expect(at.bottom).toBeLessThanOrEqual(Math.min(box.bottom, innerHeight));
		});
		expect(heading()!.closest('.part')!.textContent).toContain(
			"Encryption is on, but this device isn't set up yet."
		);
	});
});

describe('a passkey row with "finish setup" on a touch screen', () => {
	const touch = (enabled: boolean) =>
		cdp().send('Emulation.setTouchEmulationEnabled', { enabled, maxTouchPoints: 1 });
	const row = () => sheet()!.querySelector<HTMLElement>('.part .row.two')!;
	const press = (label: string) => {
		[...row().querySelectorAll('button')].find((b) => b.textContent.trim() === label)!.click();
		flushSync();
	};
	const lines = () =>
		new Set([...row().querySelectorAll('button')].map((b) => b.getBoundingClientRect().top)).size;

	beforeEach(() => touch(true));
	afterEach(() => touch(false));

	async function open(width: number) {
		await browser.viewport(width, 844);
		expect(matchMedia('(pointer: coarse)').matches).toBe(true);
		fake.passkeys.list.mockResolvedValue([mac, { ...mac, id: 'cred-key', label: 'Key' }]);
		Object.assign(keys, {
			on: true,
			setUp: true,
			list: {
				...NO_LIST,
				read: 'answered',
				passkeys: [{ id: mac.id, approves: true, supported: true, deleted: false }]
			}
		});
		target = document.createElement('div');
		document.body.append(target);
		mounted.push(mount(SettingsSheet, { target }));
		openSettings('account');
		flushSync();
		await vi.waitFor(() => expect(row()).not.toBeNull());
		await document.fonts.ready;
	}

	it('keeps "remove?" where "remove" was, so a second tap reaches it', async () => {
		await open(360);
		expect(lines()).toBe(1);
		press('remove');
		expect(row().textContent).toContain('remove?');
		expect(lines()).toBe(1);
	});

	it('keeps its buttons on one line while it waits for another passkey', async () => {
		setup.finishSetup.mockResolvedValue({ expires: NOW + 60_000, confirm: vi.fn() });
		await open(390);
		press('finish setup');
		await vi.waitFor(() => expect(row().textContent).toContain('confirm with another passkey'));
		expect(lines()).toBe(1);
	});
});
