import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { encode } from 'uqr';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { handleKeydown } from '$lib/app/keys';
import { color } from '$lib/app/color.svelte';
import { pageStops, settingsRows } from '$lib/app/settings';
import { app } from '$lib/app/state.svelte';
import { account, apps, deviceLink, passkeys, sessions, signOut } from '$lib/auth/account.svelte';
import { AuthError, type ConnectedApp, type PasskeyInfo, type SessionInfo } from '$lib/auth/apert';
import { CREDENTIAL_KEY } from '$lib/auth/auth';
import { ageSince } from '$lib/notes/age';
import { notes } from '$lib/notes/store.svelte';

import Settings from '$lib/components/Settings.svelte';
import '$lib/styles/tokens.css';
// Without this import, the `listStyleType` check always passes.
import '../../routes/layout.css';

const known = vi.hoisted(() => ({
	user: { id: 'u1', handle: 'dev' } as { id: string; handle: string } | null
}));
const fake = vi.hoisted(() => ({
	me: vi.fn(),
	link: vi.fn(),
	passkeys: { list: vi.fn(), add: vi.fn(), rename: vi.fn(), remove: vi.fn() },
	sessions: { list: vi.fn(), revoke: vi.fn(), revokeOthers: vi.fn() },
	apps: { list: vi.fn(), disconnect: vi.fn() }
}));
vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));
vi.mock('$lib/auth/account.svelte', async (original) => ({
	...(await original<typeof import('$lib/auth/account.svelte')>()),
	signOut: vi.fn(() => Promise.resolve())
}));
// Spec files running in parallel share localStorage, and the color row only
// shows for a remembered user.
vi.mock('$lib/auth/remembered', async (original) => ({
	...(await original<typeof import('$lib/auth/remembered')>()),
	remember: () => {},
	remembered: () => known.user
}));

const DAY = 86_400_000;
const NOW = Date.now();
const ago = ageSince(NOW);

const es256 = { publicKey: 'c3BraQ', alg: -7 };
const mac: PasskeyInfo = {
	...es256,
	id: 'cred-mac',
	label: 'MacBook',
	created_at: NOW - 40 * DAY,
	last_used_at: NOW
};
const phone: PasskeyInfo = {
	...es256,
	id: 'cred-phone',
	label: 'Phone',
	created_at: NOW - 3 * DAY,
	last_used_at: null
};
const here: SessionInfo = {
	id: 's-here',
	label: 'Mac · Chrome',
	created_at: NOW - 2 * DAY,
	last_seen_at: NOW,
	current: true
};
const key3: PasskeyInfo = {
	...es256,
	id: 'cred-key',
	label: 'Key',
	created_at: NOW,
	last_used_at: null
};
const android: SessionInfo = {
	id: 's-android',
	label: 'Android · Chrome',
	created_at: NOW - 9 * DAY,
	last_seen_at: NOW - DAY,
	current: false
};

const claude: ConnectedApp = {
	id: 'g-claude',
	client_id: 'https://claude.example/id',
	client_name: 'Claude',
	resource: '/mcp',
	created_at: NOW - 3 * DAY,
	expires_at: NOW + 300 * DAY,
	last_used_at: NOW - DAY,
	reuse_detected_at: null
};

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

const text = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const part = (name: string) =>
	[...target!.querySelectorAll<HTMLElement>('.part')].find(
		(p) => p.querySelector('h3')!.textContent === name
	)!;
const stopsOf = (name: string) => [...part(name).querySelectorAll<HTMLElement>('.row')];
const whats = (name: string) => [...part(name).querySelectorAll('.what')].map(text);
const row = (name: string, label: string) =>
	stopsOf(name).find((r) => r.querySelector('.what b, .what input') && text(r).includes(label))!;
const button = (within: Element, label: string) =>
	[...within.querySelectorAll('button')].find((b) => text(b) === label)!;
const labels = (within: Element) => [...within.querySelectorAll('button')].map(text);
const alertOf = (name: string) => text(part(name).querySelector('[role="alert"]'));
const cursor = () => text(target!.querySelector('.row.sel .what b, .row.sel .name, .row.sel .btn'));
const dialog = () => target!.querySelector('dialog');
const prefRows = () => app.settingsStops.from;
const stop = (i: number) => prefRows() + i;

function mountSettings() {
	app.openSettings('account');
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Settings, { target });
	flushSync();
}

async function open(n = 6) {
	mountSettings();
	await vi.waitFor(() => expect(app.settingsStops.count).toBe(n));
	flushSync();
}

function cursorTo(i: number) {
	app.settingsSel = i;
	flushSync();
}

async function settled(call: Mock) {
	await vi.waitFor(() => expect(call).toHaveBeenCalled());
	await Promise.allSettled(call.mock.results.map((r) => r.value as Promise<unknown>));
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

const key = async (keys: string) => {
	await userEvent.keyboard(keys);
	flushSync();
};

beforeEach(() => {
	fake.me.mockResolvedValue({
		user: { id: 'u1', handle: 'dev', display_name: 'Dev Person', created_at: 0, disabled_at: null }
	});
	fake.passkeys.list.mockResolvedValue([mac, phone]);
	fake.sessions.list.mockResolvedValue([here, android]);
	fake.apps.list.mockResolvedValue([]);
	fake.apps.disconnect.mockResolvedValue(undefined);
	fake.passkeys.add.mockResolvedValue(key3);
	fake.passkeys.rename.mockResolvedValue(undefined);
	fake.passkeys.remove.mockResolvedValue(undefined);
	fake.sessions.revoke.mockResolvedValue(undefined);
	fake.sessions.revokeOthers.mockResolvedValue(undefined);
	localStorage.setItem(CREDENTIAL_KEY, mac.id);
	addEventListener('keydown', handleKeydown);
});

afterEach(() => {
	removeEventListener('keydown', handleKeydown);
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	app.overlay = null;
	app.settingsPage = null;
	app.settingsSel = 0;
	passkeys.rows = sessions.rows = apps.rows = null;
	passkeys.failed = sessions.failed = apps.failed = null;
	localStorage.removeItem(CREDENTIAL_KEY);
	known.user = { id: 'u1', handle: 'dev' };
	color.hue = null;
	vi.useRealTimers();
	vi.resetAllMocks();
});

describe('the passkey and session lists', () => {
	it('render what the server lists, and mark this device in both lists', async () => {
		await open();
		expect(whats('Passkeys')).toEqual([
			`MacBook this device · made ${ago(mac.created_at)} · used ${ago(NOW)}`,
			`Phone made ${ago(phone.created_at)}`
		]);
		expect(whats('Devices')).toEqual([
			`Mac · Chrome this device · seen ${ago(here.last_seen_at)}`,
			`Android · Chrome seen ${ago(android.last_seen_at)}`
		]);
		expect(labels(part('Passkeys'))).toEqual([
			'rename',
			'remove',
			'rename',
			'remove',
			'Add another device',
			'Add a passkey'
		]);
		expect(labels(part('Devices'))).toEqual(['remove', 'Sign out everywhere else']);
	});

	it('mark no passkey when this device signed in with none of them', async () => {
		localStorage.setItem(CREDENTIAL_KEY, 'cred-gone');
		await open();
		expect(text(part('Passkeys'))).not.toContain('this device');
	});

	it('don\'t show a "remove" for the only passkey, or a way to sign out the only session', async () => {
		fake.passkeys.list.mockResolvedValue([mac]);
		fake.sessions.list.mockResolvedValue([here]);
		await open(3);
		expect(labels(part('Passkeys'))).toEqual(['rename', 'Add another device', 'Add a passkey']);
		expect(labels(part('Devices'))).toEqual([]);
	});

	it('show a list that cannot load as its alert line, and the other list as usual', async () => {
		fake.passkeys.list.mockRejectedValue(new AuthError(0, 'network', 'Failed to fetch'));
		await open(3);
		expect(stopsOf('Passkeys')).toHaveLength(0);
		expect(labels(part('Passkeys'))).toEqual([]);
		expect(alertOf('Passkeys')).toBe(
			"Couldn't reach the server. Check your connection and try again."
		);
		expect(stopsOf('Devices')).toHaveLength(3);
		cursorTo(prefRows() - 1);
		await key('j');
		expect(cursor()).toBe('Mac · Chrome');
	});
});

describe('the account block', () => {
	// `account` calls `auth.me()` once per page.
	it('asks for neither list while nobody is signed in', async () => {
		await open();
		void unmount(mounted!);
		const user = account.user;
		account.user = null;
		vi.clearAllMocks();
		try {
			mountSettings();
			await new Promise((r) => setTimeout(r, 50));
			flushSync();
			expect(target!.querySelector('.account')).toBeNull();
			expect(fake.passkeys.list).not.toHaveBeenCalled();
			expect(fake.sessions.list).not.toHaveBeenCalled();
		} finally {
			account.user = user;
		}
	});

	it('keeps its stops where the sheet drew them when a later settingsRows() has a row more', async () => {
		known.user = null;
		await open();
		known.user = { id: 'u1', handle: 'dev' };
		expect(pageStops(settingsRows(), 'account')).toHaveLength(prefRows() + 1);
		cursorTo(stop(0));
		await key('l');
		expect(color.hue).toBeNull();
		await key('{Enter}');
		expect(document.activeElement).toBe(part('Passkeys').querySelector('input'));
		expect(app.overlay).toBe('settings');
		cursorTo(stop(5));
		await key('j');
		expect(app.settingsSel).toBe(stop(5));
	});
});

describe('the connected apps', () => {
	it('say how to connect one when there are none', async () => {
		const metadata = { resource: 'https://notes.example/mcp' };
		const get = vi.spyOn(window, 'fetch').mockResolvedValue(Response.json(metadata));
		await open();
		expect(stopsOf('Connected apps')).toHaveLength(0);
		await vi.waitFor(() =>
			expect(text(part('Connected apps').querySelector('code'))).toBe(metadata.resource)
		);
		get.mockRestore();
	});

	it('disconnect on the second press, and are the last stops of the cursor', async () => {
		fake.apps.list.mockResolvedValue([claude]);
		await open(7);
		expect(whats('Connected apps')).toEqual([
			`Claude connected ${ago(claude.created_at)} · used ${ago(claude.last_used_at!)}`
		]);
		cursorTo(stop(6));
		expect(cursor()).toBe('Claude');
		button(part('Connected apps'), 'disconnect').click();
		flushSync();
		expect(fake.apps.disconnect).not.toHaveBeenCalled();
		button(part('Connected apps'), 'disconnect?').click();
		await settled(fake.apps.disconnect);
		expect(fake.apps.disconnect).toHaveBeenCalledExactlyOnceWith(claude.id);
		expect(stopsOf('Connected apps')).toHaveLength(0);
	});

	it('warn about one whose access was copied, with no button', async () => {
		fake.apps.list.mockResolvedValue([{ ...claude, reuse_detected_at: NOW - DAY }]);
		await open(7);
		expect(whats('Connected apps')).toEqual([`Claude disconnected ${ago(NOW - DAY)}`]);
		expect(text(part('Connected apps'))).toContain("Someone may have copied this app's access");
		expect(labels(part('Connected apps'))).toEqual([]);
	});
});

describe('a passkey row', () => {
	it('renames on Enter', async () => {
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		const field = part('Passkeys').querySelector('input')!;
		expect(document.activeElement).toBe(field);
		expect(field.value).toBe('Phone');
		await key('  Pixel {Enter}');
		expect(fake.passkeys.rename).toHaveBeenCalledExactlyOnceWith(phone.id, 'Pixel');
		await vi.waitFor(() => expect(part('Passkeys').querySelector('input')).toBeNull());
		const renamed = row('Passkeys', 'Pixel');
		expect(text(renamed.querySelector('b'))).toBe('Pixel');
		expect(document.activeElement).toBe(button(renamed, 'rename'));
		expect(app.overlay).toBe('settings');
	});

	it('closes the field on Esc and leaves the name and settings as they were', async () => {
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		await key('Pixel{Escape}');
		expect(fake.passkeys.rename).not.toHaveBeenCalled();
		expect(part('Passkeys').querySelector('input')).toBeNull();
		expect(text(row('Passkeys', 'Phone').querySelector('b'))).toBe('Phone');
		expect(app.overlay).toBe('settings');
	});

	it('saves when the focus leaves the field, as a phone\'s "Done" makes it', async () => {
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		await key('Pixel');
		button(part('Passkeys'), 'Add a passkey').focus();
		expect(fake.passkeys.rename).toHaveBeenCalledExactlyOnceWith(phone.id, 'Pixel');
		await vi.waitFor(() => expect(text(row('Passkeys', 'Pixel').querySelector('b'))).toBe('Pixel'));
	});

	it('shows the new name at once, and the old one again when the save fails', async () => {
		let fail!: (err: unknown) => void;
		fake.passkeys.rename.mockReturnValue(new Promise((_, reject) => (fail = reject)));
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		await key('Pixel{Enter}');
		expect(text(row('Passkeys', 'Pixel').querySelector('b'))).toBe('Pixel');
		fail(new AuthError(429, 'rate_limited', 'slow down'));
		await vi.waitFor(() => expect(text(row('Passkeys', 'Phone').querySelector('b'))).toBe('Phone'));
		expect(alertOf('Passkeys')).toBe('Too many attempts. Wait a minute, then try again.');
	});

	it('keeps the field open when the window loses the focus', async () => {
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		await key('Pixel');
		vi.spyOn(document, 'hasFocus').mockReturnValue(false);
		part('Passkeys').querySelector('input')!.dispatchEvent(new FocusEvent('blur'));
		flushSync();
		expect(part('Passkeys').querySelector('input')!.value).toBe('Pixel');
		expect(fake.passkeys.rename).not.toHaveBeenCalled();
	});

	it('leaves an Enter and an Esc to the input method that is composing', async () => {
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		const field = part('Passkeys').querySelector('input')!;
		for (const k of ['Enter', 'Escape'])
			field.dispatchEvent(
				new KeyboardEvent('keydown', { key: k, isComposing: true, bubbles: true, cancelable: true })
			);
		flushSync();
		expect(part('Passkeys').querySelector('input')).toBe(field);
		expect(fake.passkeys.rename).not.toHaveBeenCalled();
		expect(app.overlay).toBe('settings');
	});

	it('changes nothing for an empty field', async () => {
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		part('Passkeys').querySelector('input')!.value = '   ';
		await key('{Enter}');
		expect(fake.passkeys.rename).not.toHaveBeenCalled();
		expect(text(row('Passkeys', 'Phone').querySelector('b'))).toBe('Phone');
	});

	it('removes on the second press, and not on the first', async () => {
		await open();
		const remove = () => row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		remove().click();
		flushSync();
		expect(text(remove())).toBe('remove?');
		expect(part('Passkeys').textContent).toContain(
			'This also signs out devices and disconnects apps that used this passkey.'
		);
		expect(fake.passkeys.remove).not.toHaveBeenCalled();
		fake.sessions.list.mockResolvedValue([here]);
		remove().click();
		expect(fake.passkeys.remove).toHaveBeenCalledExactlyOnceWith(phone.id);
		await vi.waitFor(() => expect(stopsOf('Passkeys')).toHaveLength(2));
		await vi.waitFor(() => expect(whats('Devices')).toHaveLength(1));
		expect(labels(part('Passkeys'))).toEqual(['rename', 'Add another device', 'Add a passkey']);
	});

	// Safari and Firefox on a Mac don't focus a clicked button, so the press
	// moves the focus to the sheet.
	it('removes on two clicks that leave the focus on the sheet', async () => {
		await open();
		const sheet = target!.querySelector<HTMLElement>('#settings')!;
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		sheet.focus();
		remove.click();
		flushSync();
		expect(text(remove)).toBe('remove?');
		sheet.focus();
		remove.click();
		expect(fake.passkeys.remove).toHaveBeenCalledExactlyOnceWith(phone.id);
	});

	it('keeps the devices on screen when a removal fails', async () => {
		fake.passkeys.remove.mockRejectedValue(new AuthError(0, 'network', 'offline'));
		fake.sessions.list.mockRejectedValue(new AuthError(0, 'network', 'offline'));
		fake.sessions.list.mockResolvedValueOnce([here, android]);
		await open();
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		remove.click();
		remove.click();
		await settled(fake.passkeys.remove);
		expect(part('Passkeys').querySelector('[role="alert"]')).not.toBeNull();
		expect(whats('Devices')).toHaveLength(2);
	});

	it('shows nothing and keeps the row when the person closes the prompt', async () => {
		fake.passkeys.remove.mockRejectedValue(new AuthError(0, 'cancelled', 'closed'));
		await open();
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		remove.click();
		remove.click();
		await settled(fake.passkeys.remove);
		expect(part('Passkeys').querySelector('[role="alert"]')).toBeNull();
		expect(whats('Passkeys')).toHaveLength(2);
		expect(text(remove)).toBe('remove');
	});

	it('takes "remove?" back when a row is added or removed, which moves the stops', async () => {
		await open();
		const out = row('Devices', 'Android').querySelector('button')!;
		out.click();
		flushSync();
		expect(text(out)).toBe('remove?');
		button(part('Passkeys'), 'Add a passkey').click();
		await vi.waitFor(() => expect(stopsOf('Passkeys')).toHaveLength(4));
		flushSync();
		expect(text(out)).toBe('remove');
	});

	it('renames again while a save is on its way, from the name that is on its way', async () => {
		const answers: (() => void)[] = [];
		fake.passkeys.rename.mockImplementation(() => new Promise<void>((r) => answers.push(r)));
		await open();
		button(row('Passkeys', 'Phone'), 'rename').click();
		flushSync();
		await key('Pixel{Enter}');
		button(row('Passkeys', 'Pixel'), 'rename').click();
		flushSync();
		const field = part('Passkeys').querySelector('input')!;
		expect(field.value).toBe('Pixel');
		await key('Pixel 8');
		answers[0]!();
		await vi.waitFor(() => expect(passkeys.rows![1]!.label).toBe('Pixel'));
		flushSync();
		expect(field.value).toBe('Pixel 8');
		await key('{Enter}');
		expect(fake.passkeys.rename).toHaveBeenLastCalledWith(phone.id, 'Pixel 8');
		expect(text(row('Passkeys', 'Pixel 8').querySelector('b'))).toBe('Pixel 8');
		answers[1]!();
		await vi.waitFor(() => expect(passkeys.rows![1]!.label).toBe('Pixel 8'));
	});

	it('takes "remove?" back after 4 seconds', async () => {
		await open();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		remove.click();
		vi.advanceTimersByTime(3900);
		flushSync();
		expect(text(remove)).toBe('remove?');
		vi.advanceTimersByTime(100);
		flushSync();
		expect(text(remove)).toBe('remove');
		remove.click();
		expect(fake.passkeys.remove).not.toHaveBeenCalled();
	});

	it('takes "remove?" back when the cursor leaves its stop', async () => {
		await open();
		cursorTo(stop(1));
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		remove.click();
		flushSync();
		expect(text(remove)).toBe('remove?');
		await key('k');
		expect(text(remove)).toBe('remove');
	});

	it('takes "remove?" back when a pointer moves the cursor to another stop', async () => {
		await open();
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		await userEvent.click(remove);
		flushSync();
		expect(text(remove)).toBe('remove?');
		row('Passkeys', 'MacBook').dispatchEvent(
			new PointerEvent('pointermove', { bubbles: true, screenX: 97, screenY: 131 })
		);
		flushSync();
		expect(text(remove)).toBe('remove');
	});

	it('takes one press from a held Enter, on its button and on its stop', async () => {
		await open();
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		remove.focus();
		await key('{Enter>4/}');
		expect(text(remove)).toBe('remove?');
		expect(fake.passkeys.remove).not.toHaveBeenCalled();

		cursorTo(stop(4));
		target!.querySelector<HTMLElement>('#settings')!.focus();
		await key('{Enter>4/}');
		expect(labels(row('Devices', 'Android'))).toEqual(['remove?']);
		expect(fake.sessions.revoke).not.toHaveBeenCalled();
	});

	it('takes "remove?" back when focus leaves its row', async () => {
		await open();
		const [rename, remove] = row('Passkeys', 'Phone').querySelectorAll('button');
		remove!.focus();
		flushSync();
		remove!.click();
		rename!.focus();
		flushSync();
		expect(text(remove)).toBe('remove?');
		button(part('Passkeys'), 'Add a passkey').focus();
		flushSync();
		expect(text(remove)).toBe('remove');
	});
});

describe('"Add a passkey"', () => {
	it('adds one and shows it in the list', async () => {
		await open();
		button(part('Passkeys'), 'Add a passkey').click();
		expect(fake.passkeys.add).toHaveBeenCalledOnce();
		await vi.waitFor(() => expect(stopsOf('Passkeys')).toHaveLength(4));
		expect(text(row('Passkeys', 'Key').querySelector('.what'))).toBe(`Key made ${ago(NOW)}`);
		expect(app.settingsStops.count).toBe(7);
	});

	it('shows nothing when the person closes the prompt', async () => {
		fake.passkeys.add.mockRejectedValue(new AuthError(0, 'cancelled', 'closed'));
		await open();
		button(part('Passkeys'), 'Add a passkey').click();
		await settled(fake.passkeys.add);
		expect(part('Passkeys').querySelector('[role="alert"]')).toBeNull();
		expect(stopsOf('Passkeys')).toHaveLength(3);
	});

	it('shows a failure in the passkey part and keeps the rows', async () => {
		fake.passkeys.add.mockRejectedValue(new AuthError(0, 'credential_exists', 'exists'));
		await open();
		button(part('Passkeys'), 'Add a passkey').click();
		await vi.waitFor(() =>
			expect(alertOf('Passkeys')).toBe('This device already has a passkey for this account.')
		);
		expect(part('Devices').querySelector('[role="alert"]')).toBeNull();
		expect(stopsOf('Passkeys')).toHaveLength(3);
	});

	it("doesn't start a second prompt while one is open, for an add or for a remove", async () => {
		fake.passkeys.add.mockReturnValue(new Promise(() => {}));
		await open();
		const add = button(part('Passkeys'), 'Add a passkey');
		const remove = row('Passkeys', 'Phone').querySelectorAll('button')[1]!;
		add.click();
		remove.click();
		remove.click();
		add.click();
		button(part('Passkeys'), 'Add another device').click();
		flushSync();
		expect(fake.passkeys.add).toHaveBeenCalledOnce();
		expect(fake.passkeys.remove).not.toHaveBeenCalled();
		expect(fake.link).not.toHaveBeenCalled();
		expect(button(part('Passkeys'), 'Add another device').disabled).toBe(false);
	});
});

describe('"Add another device"', () => {
	const LINK = 'https://ashtwin.net/invite#9d2eXv3nQm8Kc0TzLr5WbY1uJp7Hs4GdEa6FoNi271c0';
	const opener = () => button(part('Passkeys'), 'Add another device');
	const frame = () => part('Add another device');
	const status = () => frame().querySelector('[role="status"]');

	async function add() {
		await open();
		opener().click();
		await vi.waitFor(() => expect(frame()).toBeDefined());
		flushSync();
	}

	beforeEach(() => {
		fake.link.mockResolvedValue({ url: LINK, expiresAt: NOW + 600_000 });
	});

	it('makes one link and shows its frame after the passkey part, with no stop of its own', async () => {
		await add();
		expect(fake.link).toHaveBeenCalledOnce();
		expect(part('Passkeys').nextElementSibling).toBe(frame());
		expect(frame().nextElementSibling).toBe(part('Devices'));
		expect(frame().querySelectorAll('.row')).toHaveLength(0);
		expect(app.settingsStops.count).toBe(6);

		const link = frame().querySelector('.url')!;
		expect(text(link)).toBe('ashtwin.net/invite#9d2e…71c0');
		expect(link.getAttribute('title')).toBe(LINK);
		expect([...frame().querySelectorAll('ol li')].map(text)).toEqual([
			'Scan this code or open the link on your other device.',
			'On the new device, create a passkey.'
		]);
		expect(getComputedStyle(frame().querySelector('ol')!).listStyleType).toBe('decimal');
		expect(labels(frame())).toEqual(['Copy link', 'Done']);
		expect(text(status())).toBe('');
		expect(status()!.nextElementSibling).toBe(button(frame(), 'Copy link').parentElement);
	});

	it('blocks "remove" while it shows a link, because a removal cancels the link', async () => {
		await add();
		const removes = () =>
			[...part('Passkeys').querySelectorAll('button')].filter((b) => text(b) === 'remove');
		expect(removes().length).toBeGreaterThan(0);
		expect(removes().every((b) => b.disabled)).toBe(true);
		const opacity = () => Number(getComputedStyle(removes()[0]!).opacity);
		expect(opacity()).toBeLessThan(1);
		button(frame(), 'Done').click();
		flushSync();
		expect(removes().some((b) => b.disabled)).toBe(false);
		expect(opacity()).toBe(1);
	});

	it('draws the dark modules that the encoder gives for the link, dark on white', async () => {
		await add();
		const qr = encode(LINK, { border: 4 });
		const dark = qr.data.flatMap((row, y) => row.flatMap((on, x) => (on ? [`${x},${y}`] : [])));
		const svg = frame().querySelector('svg')!;
		const drawn = [...svg.querySelectorAll('rect')].map(
			(r) => `${r.getAttribute('x')},${r.getAttribute('y')}`
		);
		expect(drawn).toEqual(dark);
		expect(svg.getAttribute('viewBox')).toBe(`0 0 ${qr.size} ${qr.size}`);
		expect(qr.data.slice(0, 4).flat()).not.toContain(true);
		expect(getComputedStyle(svg).backgroundColor).toBe('rgb(255, 255, 255)');
		expect(getComputedStyle(svg.querySelector('rect')!).fill).toBe('rgb(28, 27, 24)');
	});

	it('keeps its button disabled while the frame is open, so Enter on the stop does nothing', async () => {
		await add();
		expect(opener().disabled).toBe(true);
		cursorTo(stop(2));
		target!.querySelector<HTMLElement>('#settings')!.focus();
		await key('{Enter}');
		expect(fake.link).toHaveBeenCalledOnce();
		expect(fake.passkeys.add).not.toHaveBeenCalled();
		expect(app.overlay).toBe('settings');
	});

	it('closes from "Done", and loads both lists again', async () => {
		await add();
		fake.passkeys.list.mockResolvedValue([mac, phone, key3]);
		button(frame(), 'Done').click();
		flushSync();
		expect(frame()).toBeUndefined();
		expect(opener().disabled).toBe(false);
		expect(fake.passkeys.list).toHaveBeenCalledTimes(2);
		expect(fake.sessions.list).toHaveBeenCalledTimes(2);
		await vi.waitFor(() => expect(stopsOf('Passkeys')).toHaveLength(4));
	});

	it('closes when its link expires, as "Done" does', async () => {
		await open();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		fake.link.mockResolvedValue({ url: LINK, expiresAt: Date.now() + 600_000 });
		opener().click();
		await vi.waitFor(() => expect(frame()).toBeDefined());
		vi.advanceTimersByTime(540_000);
		flushSync();
		expect(frame()).toBeDefined();
		vi.advanceTimersByTime(60_000);
		flushSync();
		expect(frame()).toBeUndefined();
		expect(opener().disabled).toBe(false);
		expect(fake.passkeys.list).toHaveBeenCalledTimes(2);
	});

	it('stays open for a link that lives longer than a timer can wait', async () => {
		fake.link.mockResolvedValue({ url: LINK, expiresAt: Date.now() + 30 * DAY });
		await add();
		await new Promise((r) => setTimeout(r, 50));
		flushSync();
		expect(frame()).toBeDefined();
		expect(fake.passkeys.list).toHaveBeenCalledOnce();
	});

	it('stays open for a minute on a device whose clock is past the expiry', async () => {
		await open();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		fake.link.mockResolvedValue({ url: LINK, expiresAt: Date.now() - 3_600_000 });
		opener().click();
		await vi.waitFor(() => expect(frame()).toBeDefined());
		vi.advanceTimersByTime(50_000);
		flushSync();
		expect(frame()).toBeDefined();
		vi.advanceTimersByTime(10_000);
		flushSync();
		expect(frame()).toBeUndefined();
	});

	it('copies the whole link, and says so', async () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
		await add();
		button(frame(), 'Copy link').click();
		await vi.waitFor(() => expect(text(status())).toBe('Link copied.'));
		expect(write).toHaveBeenCalledExactlyOnceWith(LINK);
	});

	it('says when the browser refuses the clipboard', async () => {
		vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
			new DOMException('Write permission denied.', 'NotAllowedError')
		);
		await add();
		button(frame(), 'Copy link').click();
		await vi.waitFor(() => expect(text(status())).toBe("This page can't reach the clipboard."));
	});

	it('shows a link that failed in the passkey part, with no frame, and its button works again', async () => {
		fake.link.mockRejectedValueOnce(new AuthError(502, 'unknown', 'Bad Gateway'));
		await open();
		opener().click();
		await vi.waitFor(() =>
			expect(alertOf('Passkeys')).toBe(
				"Couldn't reach the server. Check your connection and try again."
			)
		);
		expect(frame()).toBeUndefined();
		expect(opener().disabled).toBe(false);

		opener().click();
		await vi.waitFor(() => expect(frame()).toBeDefined());
		expect(part('Passkeys').querySelector('[role="alert"]')).toBeNull();
	});

	it('shows nothing when the person closes the prompt, and its button works again', async () => {
		fake.link.mockRejectedValue(new AuthError(0, 'cancelled', 'closed'));
		await open();
		opener().click();
		flushSync();
		expect(opener().disabled).toBe(true);
		await settled(fake.link);
		expect(part('Passkeys').querySelector('[role="alert"]')).toBeNull();
		expect(frame()).toBeUndefined();
		expect(opener().disabled).toBe(false);
	});

	it("doesn't start a passkey prompt of another button while its own is open", async () => {
		fake.link.mockReturnValue(new Promise(() => {}));
		await open();
		opener().click();
		button(part('Passkeys'), 'Add a passkey').click();
		expect(fake.passkeys.add).not.toHaveBeenCalled();
	});

	it('leaves j, k and Esc to settings after a click that gave its button the focus', async () => {
		await open();
		await userEvent.click(opener());
		await vi.waitFor(() => expect(frame()).toBeDefined());
		flushSync();
		expect(app.settingsSel).toBe(stop(2));
		await key('j');
		expect(cursor()).toBe('Mac · Chrome');
		await key('k');
		expect(cursor()).toBe('Add another device');
		await key('{Escape}');
		expect(app.settingsPage).toBeNull();
		expect(app.overlay).toBe('settings');
	});

	it('leaves Enter and Space to a focused button of the frame, and keeps settings open', async () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
		await add();
		button(frame(), 'Copy link').focus();
		await key('{Enter}');
		await key(' ');
		expect(write).toHaveBeenCalledTimes(2);
		expect(app.overlay).toBe('settings');
		button(frame(), 'Done').focus();
		await key('{Enter}');
		expect(frame()).toBeUndefined();
		expect(app.overlay).toBe('settings');
	});
});

describe('a session row', () => {
	it('signs the session out on the second press, and not on the first', async () => {
		await open();
		const out = () => button(row('Devices', 'Android'), 'remove');
		out().click();
		flushSync();
		expect(labels(row('Devices', 'Android'))).toEqual(['remove?']);
		expect(fake.sessions.revoke).not.toHaveBeenCalled();
		row('Devices', 'Android').querySelector('button')!.click();
		expect(fake.sessions.revoke).toHaveBeenCalledExactlyOnceWith(android.id);
		await vi.waitFor(() => expect(stopsOf('Devices')).toHaveLength(1));
		expect(labels(part('Devices'))).toEqual([]);
	});

	it('shows a failure in the session part and keeps the rows', async () => {
		fake.sessions.revoke.mockRejectedValue(new AuthError(429, 'rate_limited', 'slow down'));
		await open();
		const out = row('Devices', 'Android').querySelector('button')!;
		out.click();
		out.click();
		await vi.waitFor(() =>
			expect(alertOf('Devices')).toBe('Too many attempts. Wait a minute, then try again.')
		);
		expect(part('Passkeys').querySelector('[role="alert"]')).toBeNull();
		expect(stopsOf('Devices')).toHaveLength(3);
	});

	it('loads the list again when the server no longer has the session', async () => {
		fake.sessions.revoke.mockRejectedValue(new AuthError(404, 'not_found', 'not found'));
		await open();
		fake.sessions.list.mockResolvedValue([here]);
		const out = row('Devices', 'Android').querySelector('button')!;
		out.click();
		out.click();
		await vi.waitFor(() => expect(stopsOf('Devices')).toHaveLength(1));
		expect(part('Devices').querySelector('[role="alert"]')).toBeNull();
	});
});

describe('"Sign out everywhere else"', () => {
	const opener = () => button(part('Devices'), 'Sign out everywhere else');

	it('is disabled while the link for another device shows, which it would cancel', async () => {
		await open();
		expect(opener().disabled).toBe(false);
		deviceLink.open = true;
		flushSync();
		expect(opener().disabled).toBe(true);
	});

	async function ask() {
		await open();
		opener().click();
		flushSync();
	}

	const shut = () => {
		flushSync();
		expect(dialog()).toBeNull();
		expect(fake.sessions.revokeOthers).not.toHaveBeenCalled();
		expect(app.overlay).toBe('settings');
		expect(document.activeElement).toBe(opener());
	};

	it('asks in a popup, with focus on "Cancel", and calls nothing', async () => {
		await ask();
		expect(dialog()!.matches(':modal')).toBe(true);
		expect(text(dialog()!.querySelector('h3'))).toBe('Sign out everywhere else?');
		expect(text(dialog()!.querySelector('.text'))).toBe(
			"You'll be signed out on all other devices."
		);
		expect(labels(dialog()!)).toEqual(['Cancel', 'Sign out']);
		expect(document.activeElement).toBe(button(dialog()!, 'Cancel'));
		expect(dialog()!.getBoundingClientRect().width).toBeLessThanOrEqual(340);
		expect(fake.sessions.revokeOthers).not.toHaveBeenCalled();
	});

	it('says that connected apps are disconnected, and shows them gone', async () => {
		fake.apps.list.mockResolvedValue([claude]);
		await open(7);
		opener().click();
		flushSync();
		expect(text(dialog()!.querySelector('.text'))).toContain(
			'your connected apps will be disconnected'
		);
		fake.sessions.revokeOthers.mockResolvedValue(undefined);
		fake.apps.list.mockResolvedValue([]);
		button(dialog()!, 'Sign out').click();
		await settled(fake.sessions.revokeOthers);
		await vi.waitFor(() => expect(stopsOf('Connected apps')).toHaveLength(0));
	});

	it("doesn't warn about an app that the server disconnected", async () => {
		fake.apps.list.mockResolvedValue([{ ...claude, reuse_detected_at: NOW - DAY }]);
		await open(7);
		opener().click();
		flushSync();
		expect(text(dialog()!.querySelector('.text'))).not.toContain('connected apps');
	});

	it('closes on Enter, which presses "Cancel"', async () => {
		await ask();
		await key('{Enter}');
		shut();
	});

	it('closes from "Cancel"', async () => {
		await ask();
		await userEvent.click(button(dialog()!, 'Cancel'));
		shut();
	});

	it('closes on Esc', async () => {
		await ask();
		await key('{Escape}');
		shut();
	});

	it('closes on a press outside it, and not on one inside it', async () => {
		await ask();
		await userEvent.click(dialog()!.querySelector('.text')!);
		expect(dialog()).not.toBeNull();
		await userEvent.click(dialog()!, { position: { x: 2, y: 2 } });
		expect(dialog()).not.toBeNull();
		// a click whose target is the dialog itself is a click on the backdrop
		dialog()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		shut();
	});

	it('signs the other sessions out from its second button', async () => {
		await ask();
		await userEvent.click(button(dialog()!, 'Sign out'));
		expect(fake.sessions.revokeOthers).toHaveBeenCalledOnce();
		expect(dialog()).toBeNull();
		expect(app.overlay).toBe('settings');
		await vi.waitFor(() => expect(stopsOf('Devices')).toHaveLength(1));
		expect(text(stopsOf('Devices')[0])).toContain('this device');
	});

	it('keeps its keys from the cursor and from settings', async () => {
		await ask();
		cursorTo(stop(3));
		await key('j');
		await key('k');
		await key(',');
		expect(app.settingsSel).toBe(stop(3));
		expect(app.overlay).toBe('settings');
		expect(dialog()).not.toBeNull();
	});

	it('keeps them after a click on its text, which takes the focus from its buttons', async () => {
		await ask();
		await userEvent.click(dialog()!.querySelector('.text')!);
		cursorTo(stop(3));
		await key('j');
		expect(app.settingsSel).toBe(stop(3));
		await key('{Escape}');
		shut();
	});

	it('opens on one Enter over its stop, from the page and from the sheet', async () => {
		await open();
		cursorTo(stop(5));
		await key('{Enter}');
		expect(dialog()).not.toBeNull();
		expect(document.activeElement).toBe(button(dialog()!, 'Cancel'));
		await key('{Escape}');
		expect(dialog()).toBeNull();

		cursorTo(stop(3));
		await key('jj');
		expect(app.settingsSel).toBe(stop(5));
		await key('{Enter}');
		expect(dialog()).not.toBeNull();
		expect(fake.sessions.revokeOthers).not.toHaveBeenCalled();
	});

	it('stays open under the held Enter that opened it', async () => {
		await open();
		cursorTo(stop(5));
		target!.querySelector<HTMLElement>('#settings')!.focus();
		await key('{Enter>4/}');
		expect(dialog()).not.toBeNull();
		expect(fake.sessions.revokeOthers).not.toHaveBeenCalled();
	});
});

describe('j and k in settings', () => {
	const STOPS = ['MacBook', 'Phone', 'Add another device', 'Mac · Chrome', 'Android · Chrome'];

	it('cross from the last preference row through every stop and back', async () => {
		await open();
		cursorTo(prefRows() - 1);
		const last = cursor();
		const down: string[] = [];
		for (let i = 0; i < 7; i++) {
			await key('j');
			down.push(cursor());
		}
		expect(down).toEqual([...STOPS, 'Sign out everywhere else', 'Sign out everywhere else']);
		const up: string[] = [];
		for (let i = 0; i < 6; i++) {
			await key('k');
			up.push(cursor());
		}
		expect(up).toEqual([...[...STOPS].reverse(), last]);
		expect(target!.querySelector('.who')!.matches('.sel, .row')).toBe(false);
	});

	it('press the first button of a stop on Enter, and leave settings open', async () => {
		fake.link.mockReturnValue(new Promise(() => {}));
		await open();
		cursorTo(stop(2));
		await key('{Enter}');
		expect(fake.link).toHaveBeenCalledOnce();
		expect(fake.passkeys.add).not.toHaveBeenCalled();
		await key('jj');
		await key('{Enter}');
		expect(labels(row('Devices', 'Android'))).toEqual(['remove?']);
		await key('kkkk');
		await key('{Enter}');
		expect(document.activeElement).toBe(part('Passkeys').querySelector('input'));
		expect(app.overlay).toBe('settings');
	});

	it('do nothing on Enter over this device, which has no button', async () => {
		await open();
		cursorTo(stop(3));
		await key('{Enter}');
		expect(app.overlay).toBe('settings');
		expect(fake.sessions.revoke).not.toHaveBeenCalled();
		expect(dialog()).toBeNull();
	});

	it('close settings on Enter over a preference row', async () => {
		await open();
		cursorTo(prefRows() - 1);
		await key('{Enter}');
		expect(app.overlay).toBeNull();
	});

	it('leave h and l with nothing to do on a stop', async () => {
		await open();
		cursorTo(stop(1));
		await key('h');
		await key('l');
		expect(app.settingsSel).toBe(stop(1));
		expect(app.overlay).toBe('settings');
	});

	it('leave Enter and Space to a focused button, which each press once', async () => {
		await open();
		button(part('Passkeys'), 'Add a passkey').focus();
		await key('{Enter}');
		expect(fake.passkeys.add).toHaveBeenCalledTimes(1);
		await settled(fake.passkeys.add);
		await key(' ');
		expect(fake.passkeys.add).toHaveBeenCalledTimes(2);

		button(target!.querySelector('.who')!, 'Sign out').focus();
		await key('{Enter}');
		expect(signOut).toHaveBeenCalledTimes(1);
		await key(' ');
		expect(signOut).toHaveBeenCalledTimes(2);
		expect(app.overlay).toBe('settings');
	});

	it('go back to the first page on Esc from a focused button, and close on the next', async () => {
		await open();
		button(part('Passkeys'), 'Add a passkey').focus();
		await key('{Escape}');
		expect(app.settingsPage).toBeNull();
		expect(app.overlay).toBe('settings');
		expect(cursor()).toBe('Account');
		await key('{Escape}');
		expect(app.overlay).toBeNull();
	});

	it('link to the account of a signed-in person whom the device does not remember', async () => {
		known.user = null;
		notes.self = 'u1';
		app.openSettings();
		target = document.createElement('div');
		document.body.append(target);
		mounted = mount(Settings, { target });
		flushSync();
		expect(target.querySelector('.account')).toBeNull();
		cursorTo(prefRows() - 1);
		expect(cursor()).toBe('Account');
		await key('{Enter}');
		await vi.waitFor(() => expect(app.settingsStops.count).toBe(6));
		flushSync();
		expect(prefRows()).toBe(0);
		expect(cursor()).toBe('MacBook');
		expect(button(target, 'Sign out')).toBeDefined();
	});

	it('keep the sheet open on Enter while the lists of a page with no row load', async () => {
		known.user = null;
		let answer!: (rows: PasskeyInfo[]) => void;
		fake.passkeys.list.mockReturnValue(new Promise((r) => (answer = r)));
		mountSettings();
		await vi.waitFor(() => expect(button(target!, 'Sign out')).toBeDefined());
		flushSync();
		await key('j');
		expect(app.settingsSel).toBe(0);
		await key('{Enter}');
		expect(app.overlay).toBe('settings');
		answer([mac, phone]);
		await vi.waitFor(() => expect(app.settingsStops.count).toBe(6));
		flushSync();
		expect(cursor()).toBe('MacBook');
	});

	it('follow focus into a stop, then take Enter from the button for the row they move to', async () => {
		fake.link.mockReturnValue(new Promise(() => {}));
		await open();
		button(row('Passkeys', 'Phone'), 'rename').focus();
		flushSync();
		expect(app.settingsSel).toBe(stop(1));
		await key('{Tab}');
		expect(document.activeElement).toBe(row('Passkeys', 'Phone').querySelectorAll('button')[1]);
		await key('j');
		expect(app.settingsSel).toBe(stop(2));
		expect(document.activeElement).toBe(target!.querySelector('#settings'));
		await key('{Enter}');
		expect(fake.link).toHaveBeenCalledOnce();
		expect(part('Passkeys').querySelector('input')).toBeNull();
	});

	it('follow a pointer that moves over a stop, and give Enter to that stop', async () => {
		fake.link.mockReturnValue(new Promise(() => {}));
		await open();
		cursorTo(stop(2));
		await key('{Enter}');
		row('Devices', 'Android').dispatchEvent(
			new PointerEvent('pointermove', { bubbles: true, screenX: 311, screenY: 207 })
		);
		flushSync();
		expect(app.settingsSel).toBe(stop(4));
		expect(cursor()).toBe('Android · Chrome');
		await key('{Enter}');
		expect(labels(row('Devices', 'Android'))).toEqual(['remove?']);
		expect(fake.link).toHaveBeenCalledOnce();
	});

	it('stay on the stop before, after the last stop is removed', async () => {
		await open();
		cursorTo(stop(4));
		await key('{Enter}');
		await key('{Enter}');
		expect(fake.sessions.revoke).toHaveBeenCalledExactlyOnceWith(android.id);
		await vi.waitFor(() => expect(app.settingsStops.count).toBe(4));
		flushSync();
		expect(app.settingsSel).toBe(stop(3));
		expect(cursor()).toBe('Mac · Chrome');
	});

	it('stop at the last preference row after a reopen, until the lists have loaded', async () => {
		await open();
		app.overlay = null;
		flushSync();
		expect(app.settingsStops.count).toBe(0);

		let answer!: (rows: PasskeyInfo[]) => void;
		fake.passkeys.list.mockReturnValue(new Promise<PasskeyInfo[]>((r) => (answer = r)));
		app.openSettings('account');
		flushSync();
		await vi.waitFor(() => expect(stopsOf('Passkeys')).toHaveLength(3));
		cursorTo(prefRows() - 1);
		await key('j');
		expect(app.settingsSel).toBe(prefRows() - 1);
		stopsOf('Passkeys')[0]!.dispatchEvent(
			new PointerEvent('pointermove', { bubbles: true, screenX: 41, screenY: 59 })
		);
		stopsOf('Passkeys')[0]!.querySelector('button')!.focus();
		flushSync();
		expect(app.settingsSel).toBe(prefRows() - 1);

		answer([mac, phone]);
		await vi.waitFor(() => expect(app.settingsStops.count).toBe(6));
		await key('j');
		expect(cursor()).toBe('MacBook');
	});
});
