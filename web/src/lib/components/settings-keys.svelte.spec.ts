import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleKeydown } from '$lib/app/keys';
import { app } from '$lib/app/state.svelte';
import { account, passkeys, removal, sessions } from '$lib/auth/account.svelte';
import { AuthError, type PasskeyInfo, type SessionInfo } from '$lib/auth/apert';
import { CREDENTIAL_KEY } from '$lib/auth/auth';
import KeyStrip from '$lib/keys/KeyStrip.svelte';
import { LINES } from '$lib/keys/lines';
import { keys, NO_LIST, type KeyList } from '$lib/keys/state.svelte';

import Settings from '$lib/components/Settings.svelte';
import '$lib/styles/tokens.css';
import '../../routes/layout.css';

const fake = vi.hoisted(() => ({
	me: vi.fn(),
	link: vi.fn(),
	passkeys: { list: vi.fn(), add: vi.fn(), rename: vi.fn(), remove: vi.fn() },
	sessions: { list: vi.fn(), revoke: vi.fn(), revokeOthers: vi.fn() }
}));
const setup = vi.hoisted(() => ({
	turnOn: vi.fn(),
	newRecoveryCode: vi.fn(),
	setUpWithPasskey: vi.fn(),
	setUpFromCode: vi.fn(),
	finishSetup: vi.fn(),
	removePasskey: vi.fn(),
	removeDevices: vi.fn(),
	lastWayIn: vi.fn(),
	signOutWord: vi.fn()
}));
const sync = vi.hoisted(() => ({ readKeys: vi.fn(), start: vi.fn() }));

vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));
vi.mock('$lib/auth/remembered', async (original) => ({
	...(await original<typeof import('$lib/auth/remembered')>()),
	remember: () => {},
	remembered: () => ({ id: 'u1', handle: 'dev' }),
	unsharedKey: () => Promise.resolve(false)
}));
vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('$lib/keys/setup', () => setup);
vi.mock('$lib/keys/sync', () => sync);

const NOW = Date.now();
const es256 = { publicKey: 'c3BraQ', alg: -7 };
const mac: PasskeyInfo = {
	...es256,
	id: 'cred-mac',
	label: 'MacBook',
	created_at: NOW,
	last_used_at: NOW
};
const spare: PasskeyInfo = {
	...es256,
	id: 'cred-key',
	label: 'Security key',
	created_at: NOW,
	last_used_at: null
};
const here: SessionInfo = {
	id: 's-here',
	label: 'Safari on macOS',
	created_at: NOW,
	last_seen_at: NOW,
	current: true
};
const android: SessionInfo = {
	id: 's-android',
	label: 'Chrome on Android',
	created_at: NOW,
	last_seen_at: NOW - 7_200_000,
	current: false
};
const firefox: SessionInfo = {
	id: 's-firefox',
	label: 'Firefox on Windows',
	created_at: NOW,
	last_seen_at: NOW,
	current: false
};

const LIST: KeyList = {
	read: 'answered',
	device: 'r-here',
	devices: [
		{
			recipient: 'r-here',
			label: 'Safari on macOS',
			seen: NOW / 1000,
			sessions: ['s-here'],
			unshared: false
		},
		{
			recipient: 'r-android',
			label: 'Chrome on Android',
			seen: null,
			sessions: ['s-android'],
			unshared: false
		}
	],
	passkeys: [{ id: mac.id, approves: true, supported: true, deleted: false }],
	codeMade: NOW / 1000
};

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

const text = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const part = (name: string) =>
	[...target!.querySelectorAll('.part')].find((p) => text(p.querySelector('h3')) === name);
const button = (within: Element | Document, label: string) =>
	[...within.querySelectorAll('button')].find((b) => text(b) === label);
const labels = (within: Element) => [...within.querySelectorAll('button')].map(text);
const row = (name: string, has: string) =>
	[...part(name)!.querySelectorAll('.row')].find((r) => text(r).includes(has))!;
const dialog = () => target!.querySelector('dialog');
const notes = () => part('Private notes')!;

function setUp(list: Partial<KeyList> = {}) {
	Object.assign(keys, { on: true, setUp: true, needsSetup: false, list: { ...LIST, ...list } });
}

function notSetUp() {
	Object.assign(keys, {
		on: true,
		setUp: false,
		needsSetup: true,
		list: { ...LIST, device: null, devices: [LIST.devices[1]!] }
	});
}

async function open() {
	app.openSettings('account');
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Settings, { target });
	await vi.waitFor(() => expect(part('Passkeys')?.querySelector('.row')).toBeTruthy());
	flushSync();
}

async function click(el: Element | undefined) {
	expect(el).toBeDefined();
	await userEvent.click(el!);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

beforeEach(() => {
	fake.me.mockResolvedValue({
		user: { id: 'u1', handle: 'dev', display_name: 'Hal Quill', created_at: 0, disabled_at: null }
	});
	fake.passkeys.list.mockResolvedValue([mac]);
	fake.sessions.list.mockResolvedValue([here, android, firefox]);
	fake.sessions.revoke.mockResolvedValue(undefined);
	fake.sessions.revokeOthers.mockResolvedValue(undefined);
	sync.readKeys.mockResolvedValue(undefined);
	setup.removeDevices.mockResolvedValue({ step: 'done' });
	setup.lastWayIn.mockResolvedValue(false);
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
	passkeys.rows = sessions.rows = null;
	passkeys.failed = sessions.failed = null;
	account.leaving = 'idle';
	removal.done = false;
	Object.assign(keys, {
		offered: true,
		on: false,
		setUp: false,
		needsSetup: false,
		problem: null,
		have: 0,
		showPart: null,
		list: NO_LIST,
		answering: null
	});
	localStorage.removeItem(CREDENTIAL_KEY);
	vi.resetAllMocks();
});

describe('the private notes part', () => {
	it('shows its heading alone until the keys have answered', async () => {
		await open();
		expect(text(notes())).toBe('Private notes');
		await vi.waitFor(() => expect(sync.readKeys).toHaveBeenCalled());
	});

	it('shows one line and "How this works" when the read failed', async () => {
		keys.list = { ...NO_LIST, read: 'failed' };
		await open();
		expect(text(notes().querySelector('[role="alert"]'))).toBe(LINES.reach);
		expect(labels(notes())).toEqual(['How this works']);
	});

	it('is not there when the server offers no encryption', async () => {
		keys.offered = false;
		await open();
		expect(part('Private notes')).toBeUndefined();
	});

	it('before encryption is on: the line, "Turn on encryption" and the small text', async () => {
		keys.list = { ...NO_LIST, read: 'answered' };
		await open();
		expect(text(notes())).toContain('Encryption is off. The server can read your private notes.');
		expect(labels(notes())).toEqual(['Turn on encryption', 'How this works']);
		expect(text(notes())).toContain(
			"Your devices will encrypt each new private note, and only your devices will be able to read it. Your private notes from before won't be encrypted."
		);
	});

	it('"Turn on encryption" shows the code, and sends nothing before "I saved it"', async () => {
		keys.list = { ...NO_LIST, read: 'answered' };
		const save = vi.fn(() => {
			setUp();
			return Promise.resolve({ step: 'done' });
		});
		setup.turnOn.mockResolvedValue({ code: '7K3M-QX2P-9F4D-HT6W-B8NZ-C5RA', save });
		await open();
		await click(button(notes(), 'Turn on encryption'));
		await vi.waitFor(() => expect(part('Your recovery code')).toBeDefined());
		const frame = part('Your recovery code')!;
		expect(text(frame.querySelector('.code'))).toBe('7K3M-QX2P-9F4DHT6W-B8NZ-C5RA');
		expect(text(frame)).toContain('This is only shown once!');
		expect(labels(frame)).toEqual(['Copy', 'I saved it']);
		expect(save).not.toHaveBeenCalled();
		await click(button(frame, 'I saved it'));
		expect(save).toHaveBeenCalledOnce();
		expect(text(notes())).toContain('Encryption is on.');
	});

	it('a closed prompt leaves the frame of the code, and a failure shows its line there', async () => {
		keys.list = { ...NO_LIST, read: 'answered' };
		const save = vi.fn().mockResolvedValueOnce({ step: 'cancelled' });
		setup.turnOn.mockResolvedValue({ code: '7K3M-QX2P-9F4D-HT6W-B8NZ-C5RA', save });
		await open();
		await click(button(notes(), 'Turn on encryption'));
		await vi.waitFor(() => expect(part('Your recovery code')).toBeDefined());
		await click(button(part('Your recovery code')!, 'I saved it'));
		expect(part('Your recovery code')!.querySelector('[role="alert"]')).toBeNull();
		save.mockResolvedValueOnce({ step: 'failed', line: LINES.alreadyOn });
		await click(button(part('Your recovery code')!, 'I saved it'));
		const line = part('Your recovery code')!.querySelector('[role="alert"]')!;
		expect(text(line)).toBe(LINES.alreadyOn);
		expect(text(line.querySelector('b'))).toBe(
			'Encryption was already turned on from another device.'
		);
	});

	it('on a device that is set up: the line, the recovery code row and the small text', async () => {
		setUp();
		await open();
		expect(text(notes())).toContain('Encryption is on.');
		expect(text(row('Private notes', 'Recovery code'))).toMatch(/^Recovery code made /);
		expect(labels(notes())).toEqual(['New recovery code', 'How this works']);
		expect(text(notes())).toContain(
			'If you lose every device, your recovery code will open your notes.'
		);
		expect(text(notes())).toContain(
			"New private notes are encrypted. Your other private notes aren't, and an encrypted note can't be shared yet."
		);
	});

	it('a new recovery code says which code works after "I saved it"', async () => {
		setUp();
		const save = vi.fn().mockResolvedValueOnce({ step: 'failed', line: LINES.notSaved });
		setup.newRecoveryCode.mockResolvedValue({ code: 'W4TN-6HJ8-RD2Y-P9CE-5MKA-3XQ7', save });
		await open();
		await click(button(notes(), 'New recovery code'));
		await vi.waitFor(() => expect(part('Your recovery code')).toBeDefined());
		const frame = () => part('Your recovery code')!;
		expect(text(frame())).toContain('Your old code will stop working when you press "I saved it".');
		await click(button(frame(), 'I saved it'));
		expect(text(frame().querySelector('[role="alert"]'))).toBe(LINES.notSaved);
		save.mockResolvedValueOnce({ step: 'done' });
		await click(button(frame(), 'I saved it'));
		expect(text(frame())).toContain('Your new code works. Your old code no longer does.');
		expect(labels(frame())).toEqual(['Done']);
		await click(button(frame(), 'Done'));
		expect(part('Your recovery code')).toBeUndefined();
	});

	it('on a device that is not set up: the line and the ways', async () => {
		notSetUp();
		await open();
		expect(text(notes())).toContain("Encryption is on, but this device isn't set up yet.");
		expect(text(notes())).toContain('Set up with');
		expect(labels(notes())).toEqual([
			'Your passkey',
			'Another device',
			'Your recovery code',
			'How this works'
		]);
		expect(button(notes(), 'Your passkey')!.classList.contains('go')).toBe(true);
	});

	it('"Your passkey" only shows while the person has a supported passkey', async () => {
		notSetUp();
		keys.list = {
			...keys.list,
			passkeys: [{ id: mac.id, approves: true, supported: false, deleted: false }]
		};
		await open();
		expect(labels(notes())).toEqual(['Another device', 'Your recovery code', 'How this works']);
		expect(button(notes(), 'Your recovery code')!.classList.contains('go')).toBe(true);
	});

	it('after a passkey that failed, the line is in the error color and "Another device" has the dark border', async () => {
		notSetUp();
		setup.setUpWithPasskey.mockResolvedValue({ step: 'failed', line: LINES.passkey });
		await open();
		await click(button(notes(), 'Your passkey'));
		expect(setup.setUpWithPasskey).toHaveBeenCalledWith([mac.id]);
		const line = notes().querySelector('.err')!;
		expect(text(line)).toBe(LINES.passkey);
		const bad = getComputedStyle(document.documentElement).getPropertyValue('--bad');
		expect(bad).not.toBe('');
		const probe = document.createElement('i');
		probe.style.color = 'var(--bad)';
		target!.append(probe);
		expect(getComputedStyle(line).color).toBe(getComputedStyle(probe).color);
		expect([...notes().querySelectorAll('.btn.go')].map(text)).toEqual(['Another device']);
	});

	it('after the line of a passkey or code that it cannot check, "Another device" has the dark border', async () => {
		notSetUp();
		setup.setUpWithPasskey.mockResolvedValue({ step: 'failed', line: LINES.neither });
		await open();
		await click(button(notes(), 'Your passkey'));
		expect(text(notes().querySelector('.err'))).toBe(LINES.neither);
		expect([...notes().querySelectorAll('.btn.go')].map(text)).toEqual(['Another device']);
	});

	it('the field of the recovery code: a wrong code has its line and a border in the error color', async () => {
		notSetUp();
		setup.setUpFromCode.mockResolvedValue({ step: 'failed', line: LINES.codeWrong });
		await open();
		await click(button(notes(), 'Your recovery code'));
		const frame = () => part('Recovery code')!;
		const field = frame().querySelector('input')!;
		expect(field.name).toBe('recovery-code');
		expect(field.autocomplete).toBe('off');
		expect(document.activeElement).toBe(field);
		await userEvent.fill(field, '7K3M-QX2P-9F4D-HT6W-B8NZ-C5RB');
		await click(button(frame(), 'Set up this device'));
		expect(setup.setUpFromCode).toHaveBeenCalledWith('7K3M-QX2P-9F4D-HT6W-B8NZ-C5RB');
		expect(text(frame().querySelector('[role="alert"]'))).toBe(LINES.codeWrong);
		expect(frame().querySelector('input')!.classList.contains('bad')).toBe(true);
	});

	it('Esc in the field goes back to the state line, and settings stays open', async () => {
		notSetUp();
		await open();
		await click(button(notes(), 'Your recovery code'));
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(part('Recovery code')).toBeUndefined();
		expect(text(notes())).toContain("Encryption is on, but this device isn't set up yet.");
		expect(app.overlay).toBe('settings');
	});

	it('the box of a device that waits has the other label, two steps and two buttons', async () => {
		setUp({
			devices: [LIST.devices[0]!, { ...LIST.devices[1]!, unshared: true }]
		});
		keys.problem = { kind: 'waits', device: 'r-android', label: 'Chrome on Android' };
		await open();
		const box = notes().querySelector('.trouble')!;
		expect(text(box)).toContain("Private notes aren't syncing on this device.");
		expect(text(box)).toContain(
			'This device and Chrome on Android have conflicting encryption keys. Your writing is still saved locally until you resolve this.'
		);
		expect([...box.querySelectorAll('li')].map(text)).toEqual([
			'Reload the app on both devices.',
			"If that doesn't help, remove Chrome on Android and set it up again."
		]);
		expect(labels(box)).toEqual(['Reload', 'Remove Chrome on Android']);
		expect(text(notes())).not.toContain('Encryption is on.');
		await click(button(box, 'Remove Chrome on Android'));
		expect(dialog()!.getAttribute('aria-label')).toBe('Remove Chrome on Android?');
		expect(labels(dialog()!)).toEqual(['Cancel', 'Remove']);
		expect(button(dialog()!, 'Remove')!.classList.contains('danger')).toBe(true);
		await click(button(dialog()!, 'Remove'));
		expect(setup.removeDevices).toHaveBeenCalledWith(['r-android']);
	});

	it('while the server shows less, the box is alone and the device signs nothing', async () => {
		setUp();
		keys.problem = { kind: 'less' };
		await open();
		const box = notes().querySelector('.trouble')!;
		expect(text(box)).toContain(
			"The server has lost part of your key list. You can't fix this yourself; ask the admin to restore it. Your writing is still saved locally until then."
		);
		expect(labels(box)).toEqual([]);
		expect(notes().querySelectorAll('.trouble')).toHaveLength(1);
		expect(button(notes(), 'New recovery code')!.disabled).toBe(true);
	});

	it('a server that offers no encryption, on a device that has a list: the box, and plain rows', async () => {
		setUp();
		Object.assign(keys, { problem: { kind: 'less' }, list: { ...NO_LIST, read: 'none' } });
		keys.showPart = 'private';
		await open();
		expect(text(notes().querySelector('.trouble'))).toContain(
			'The server has lost part of your key list.'
		);
		expect(text(part('Devices')!)).not.toContain('not set up');
		expect(part('Passkeys')!.querySelector('.row.off')).toBeNull();
		expect(button(part('Passkeys')!, 'finish setup')).toBeUndefined();
		await vi.waitFor(() => expect(keys.showPart).toBeNull());
	});

	it('the box of a code with no anchor has "New recovery code"', async () => {
		setUp();
		keys.problem = { kind: 'code' };
		await open();
		const box = notes().querySelector('.trouble')!;
		expect(text(box)).toContain('Your recovery code has stopped working.');
		expect(text(box)).toContain(
			'Make a new one so you can still open your notes if you lose your devices.'
		);
		expect(labels(box)).toEqual(['New recovery code']);
	});

	it('"How this works" opens the explainer with one button', async () => {
		setUp();
		await open();
		await click(button(notes(), 'How this works'));
		expect(dialog()!.getAttribute('aria-label')).toBe('How private notes are encrypted');
		expect(text(dialog())).toContain('Removing a device rotates the keys on your other devices.');
		expect(text(dialog())).toContain(
			'With encryption on, each new private note is encrypted on your device, and only your devices can read it.'
		);
		expect(text(dialog())).toContain(
			"A note that was private before you turned encryption on, or that you make private later, isn't encrypted."
		);
		expect(text(dialog())).toContain("An encrypted note can't be shared yet.");
		expect(text(dialog())).not.toContain('backups');
		expect(labels(dialog()!)).toEqual(['Close']);
	});

	it('opens in view when the strip asked for it', async () => {
		setUp();
		keys.showPart = 'private';
		await open();
		await vi.waitFor(() => expect(keys.showPart).toBeNull());
		const at = notes().querySelector('h3')!.getBoundingClientRect();
		expect(at.top).toBeGreaterThanOrEqual(0);
		expect(at.bottom).toBeLessThanOrEqual(innerHeight);
	});
});

describe('the devices part', () => {
	it('joins the sessions with the devices of the list', async () => {
		setUp({
			devices: [
				...LIST.devices,
				{ recipient: 'r-old', label: 'Old laptop', seen: null, sessions: [], unshared: false }
			]
		});
		await open();
		const rows = [...part('Devices')!.querySelectorAll('.row .what')].map(text);
		expect(rows[0]).toMatch(/^Safari on macOS this device · seen /);
		expect(rows[1]).toMatch(/^Chrome on Android seen /);
		expect(rows[2]).toMatch(/^Firefox on Windows not set up · seen /);
		expect(rows[3]).toBe('Old laptop');
		expect(labels(row('Devices', 'Safari'))).toEqual([]);
		expect(labels(row('Devices', 'Android'))).toEqual(['remove']);
		expect(labels(row('Devices', 'Firefox'))).toEqual(['set up', 'remove']);
		expect(row('Devices', 'Firefox').classList.contains('off')).toBe(true);
		expect(row('Devices', 'Firefox').classList.contains('two')).toBe(true);
		expect(row('Devices', 'Android').classList.contains('two')).toBe(false);
		expect(labels(row('Devices', 'Old laptop'))).toEqual(['remove']);
		// Four rows and "Sign out everywhere else", after the two stops of the passkeys.
		expect(app.settingsStops.count).toBe(2 + 5);
	});

	it('"set up" sets the session whose ask to answer', async () => {
		setUp();
		await open();
		await click(button(row('Devices', 'Firefox'), 'set up'));
		expect(keys.answering).toBe('s-firefox');
	});

	it('on a device that is not set up, no row has "set up", and "remove" ends the session', async () => {
		notSetUp();
		await open();
		expect(labels(row('Devices', 'Firefox'))).toEqual(['remove']);
		expect(button(row('Devices', 'Android'), 'remove')!.classList.contains('go')).toBe(false);
		await click(button(row('Devices', 'Android'), 'remove'));
		expect(button(row('Devices', 'Android'), 'remove?')!.classList.contains('go')).toBe(true);
		await click(button(row('Devices', 'Android'), 'remove?'));
		expect(fake.sessions.revoke).toHaveBeenCalledWith('s-android');
		expect(setup.removeDevices).not.toHaveBeenCalled();
	});

	it('"remove" on a device of the list signs its removal, with no popup', async () => {
		setUp();
		await open();
		await click(button(row('Devices', 'Android'), 'remove'));
		expect(setup.removeDevices).not.toHaveBeenCalled();
		await click(button(row('Devices', 'Android'), 'remove?'));
		expect(dialog()).toBeNull();
		expect(setup.removeDevices).toHaveBeenCalledWith(['r-android']);
		expect(fake.sessions.revoke).not.toHaveBeenCalled();
	});

	it('says after a removal that worked what a removal does not do, with "New recovery code"', async () => {
		setUp();
		const save = vi.fn().mockResolvedValue({ step: 'done' });
		setup.newRecoveryCode.mockResolvedValue({ code: '7K3M-QX2P-9F4D-HT6W-B8NZ-C5RA', save });
		await open();
		const removed = () => part('Devices')!.querySelector('.removed');
		expect(removed()).toBeNull();
		await click(button(row('Devices', 'Android'), 'remove'));
		await click(button(row('Devices', 'Android'), 'remove?'));
		await vi.waitFor(() => expect(removed()).not.toBeNull());
		expect(text(removed())).toBe(
			'If the person who has a removed device could know your recovery code, make a new one. ' +
				'Remove its passkey under Passkeys too, if it has one. ' +
				'Removing a device protects your notes if it was lost or sold, but not if the person who has it also controls the server. ' +
				'New recovery code'
		);

		await click(button(removed()!, 'New recovery code'));
		await vi.waitFor(() => expect(part('Your recovery code')).toBeDefined());
		expect(setup.newRecoveryCode).toHaveBeenCalledOnce();
		await click(button(part('Your recovery code')!, 'I saved it'));
		expect(save).toHaveBeenCalledOnce();
		expect(removed()).toBeNull();
	});

	it('says nothing more after a removal that failed', async () => {
		setUp();
		setup.removeDevices.mockResolvedValue({ step: 'failed', line: LINES.reach });
		await open();
		await click(button(row('Devices', 'Android'), 'remove'));
		await click(button(row('Devices', 'Android'), 'remove?'));
		await vi.waitFor(() =>
			expect(text(part('Devices')!.querySelector('[role="alert"]'))).toBe(LINES.reach)
		);
		expect(part('Devices')!.querySelector('.removed')).toBeNull();
	});

	it('"remove" on a device of the list ends its session when the version is not taken', async () => {
		setUp();
		setup.removeDevices.mockResolvedValue({ step: 'failed', line: LINES.reach });
		await open();
		await click(button(row('Devices', 'Android'), 'remove'));
		await click(button(row('Devices', 'Android'), 'remove?'));
		await vi.waitFor(() => expect(fake.sessions.revoke).toHaveBeenCalledWith('s-android'));
		await vi.waitFor(() =>
			expect(text(part('Devices')!.querySelector('[role="alert"]'))).toBe(LINES.reach)
		);
		expect(sessions.rows!.map((s) => s.id)).toEqual(['s-here', 's-firefox']);
		expect(labels(row('Devices', 'Android'))).toEqual(['remove']);
	});

	it('the line of a removal that failed stays when the server no longer has the session', async () => {
		setUp();
		setup.removeDevices.mockResolvedValue({ step: 'failed', line: LINES.reach });
		fake.sessions.revoke.mockRejectedValue(new AuthError(404, 'not_found', 'not found'));
		await open();
		await click(button(row('Devices', 'Android'), 'remove'));
		await click(button(row('Devices', 'Android'), 'remove?'));
		await vi.waitFor(() =>
			expect(text(part('Devices')!.querySelector('[role="alert"]'))).toBe(LINES.reach)
		);
	});

	it('this device is one row, with no "remove", while the server has bound no session to it', async () => {
		setUp({ devices: [{ ...LIST.devices[0]!, sessions: [] }, LIST.devices[1]!] });
		await open();
		const mine = [...part('Devices')!.querySelectorAll('.row')].filter((r) =>
			text(r).includes('Safari')
		);
		expect(mine).toHaveLength(1);
		expect(text(mine[0])).toContain('this device');
		expect(text(mine[0])).not.toContain('not set up');
		expect(labels(mine[0]!)).toEqual([]);
	});

	it('"remove" on a browser that is not set up ends its session', async () => {
		setUp();
		await open();
		await click(button(row('Devices', 'Firefox'), 'remove'));
		await click(button(row('Devices', 'Firefox'), 'remove?'));
		expect(fake.sessions.revoke).toHaveBeenCalledWith('s-firefox');
		expect(setup.removeDevices).not.toHaveBeenCalled();
	});

	it('"Remove <label>?" asks first when that device made a key that this one does not have', async () => {
		setUp({ devices: [LIST.devices[0]!, { ...LIST.devices[1]!, unshared: true }] });
		await open();
		await click(button(row('Devices', 'Android'), 'remove'));
		await click(button(row('Devices', 'Android'), 'remove?'));
		expect(dialog()!.getAttribute('aria-label')).toBe('Remove Chrome on Android?');
		expect(text(dialog())).toContain(
			"Chrome on Android has private notes that your other devices can't read yet. Open the app there first so it can share them. If you remove it now and can't use it again, those notes will be lost."
		);
		expect(setup.removeDevices).not.toHaveBeenCalled();
		await click(button(dialog()!, 'Cancel'));
		expect(setup.removeDevices).not.toHaveBeenCalled();
	});

	it('"Sign out everywhere else" removes every other device and ends every other session', async () => {
		setUp();
		await open();
		await click(button(part('Devices')!, 'Sign out everywhere else'));
		expect(text(dialog())).toContain("You'll be signed out on all other devices.");
		expect(labels(dialog()!)).toEqual(['Cancel', 'Sign out']);
		expect(document.activeElement).toBe(button(dialog()!, 'Cancel'));
		await click(button(dialog()!, 'Sign out'));
		await vi.waitFor(() => expect(fake.sessions.revokeOthers).toHaveBeenCalled());
		expect(setup.removeDevices).toHaveBeenCalledWith(['r-android']);
	});

	it('"Sign out everywhere else" asks about a device whose notes this one cannot read yet', async () => {
		setUp({ devices: [LIST.devices[0]!, { ...LIST.devices[1]!, unshared: true }] });
		await open();
		await click(button(part('Devices')!, 'Sign out everywhere else'));
		await click(button(dialog()!, 'Sign out'));
		expect(dialog()!.getAttribute('aria-label')).toBe('Remove Chrome on Android?');
		expect(setup.removeDevices).not.toHaveBeenCalled();
		expect(fake.sessions.revokeOthers).not.toHaveBeenCalled();
		await click(button(dialog()!, 'Remove'));
		await vi.waitFor(() => expect(fake.sessions.revokeOthers).toHaveBeenCalled());
		expect(setup.removeDevices).toHaveBeenCalledWith(['r-android']);
	});

	it('"Sign out everywhere else" ends the other sessions also when the version is not taken', async () => {
		setUp();
		setup.removeDevices.mockResolvedValue({ step: 'failed', line: LINES.reach });
		await open();
		await click(button(part('Devices')!, 'Sign out everywhere else'));
		await click(button(dialog()!, 'Sign out'));
		await vi.waitFor(() => expect(fake.sessions.revokeOthers).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(text(part('Devices')!.querySelector('[role="alert"]'))).toBe(LINES.reach)
		);
		expect(sessions.rows!.map((s) => s.id)).toEqual(['s-here']);
	});

	it('when the other sessions do not end either, the line says that, and the rows stay', async () => {
		setUp();
		setup.removeDevices.mockResolvedValue({ step: 'failed', line: LINES.failed });
		fake.sessions.revokeOthers.mockRejectedValue(new AuthError(429, 'rate_limited', 'slow down'));
		await open();
		await click(button(part('Devices')!, 'Sign out everywhere else'));
		await click(button(dialog()!, 'Sign out'));
		await vi.waitFor(() =>
			expect(text(part('Devices')!.querySelector('[role="alert"]'))).toBe(
				'Too many attempts. Wait a minute, then try again.'
			)
		);
		expect(sessions.rows!.map((s) => s.id)).toEqual(['s-here', 's-android', 's-firefox']);
	});

	it('on a device that is not set up, "Sign out everywhere else" signs nothing', async () => {
		notSetUp();
		await open();
		await click(button(part('Devices')!, 'Sign out everywhere else'));
		await click(button(dialog()!, 'Sign out'));
		await vi.waitFor(() => expect(fake.sessions.revokeOthers).toHaveBeenCalled());
		expect(setup.removeDevices).not.toHaveBeenCalled();
	});

	it('j and k pass over the private notes part, and Enter presses a row once', async () => {
		setUp();
		await open();
		const from = app.settingsStops.from;
		app.settingsSel = from + app.settingsStops.count - 1;
		flushSync();
		await userEvent.keyboard('j');
		flushSync();
		expect(app.settingsSel).toBe(from + app.settingsStops.count - 1);
		app.settingsSel = from + 3;
		flushSync();
		await userEvent.keyboard('{Enter}');
		flushSync();
		expect(labels(row('Devices', 'Android'))).toEqual(['remove?']);
		expect(setup.removeDevices).not.toHaveBeenCalled();
		expect(app.overlay).toBe('settings');
	});

	it('when the read of the keys failed, the rows are the sessions and j reaches them', async () => {
		Object.assign(keys, { on: true, setUp: true, list: { ...NO_LIST, read: 'failed' } });
		await open();
		await vi.waitFor(() => expect(app.settingsStops.count).toBe(2 + 4));
		expect(text(row('Devices', 'Firefox'))).not.toContain('not set up');
	});
});

describe('the passkeys part', () => {
	it('a passkey that approves and has no recipient is dimmed, with no "finish setup"', async () => {
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		setUp({
			passkeys: [
				{ id: mac.id, approves: true, supported: true, deleted: false },
				{ id: spare.id, approves: true, supported: false, deleted: false }
			]
		});
		await open();
		expect(row('Passkeys', 'MacBook').classList.contains('off')).toBe(false);
		expect(row('Passkeys', 'Security key').classList.contains('off')).toBe(true);
		expect(labels(row('Passkeys', 'Security key'))).toEqual(['rename', 'remove']);
	});

	it('"finish setup" asks that passkey, and then reads "confirm with another passkey"', async () => {
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		setUp({
			passkeys: [
				{ id: mac.id, approves: true, supported: true, deleted: false },
				{ id: spare.id, approves: false, supported: false, deleted: false }
			]
		});
		const confirm = vi.fn().mockResolvedValue({ step: 'done' });
		setup.finishSetup.mockResolvedValue({ expires: Date.now() + 60_000, confirm });
		await open();
		expect(labels(row('Passkeys', 'Security key'))).toEqual(['finish setup', 'rename', 'remove']);
		expect(button(row('Passkeys', 'Security key'), 'finish setup')!.classList.contains('go')).toBe(
			true
		);
		await click(button(row('Passkeys', 'Security key'), 'finish setup'));
		expect(setup.finishSetup).toHaveBeenCalledWith(spare.id);
		expect(labels(row('Passkeys', 'Security key'))).toEqual([
			'confirm with another passkey',
			'remove'
		]);
		expect(button(part('Passkeys')!, 'Use your recovery code instead')).toBeDefined();
		await click(button(row('Passkeys', 'Security key'), 'confirm with another passkey'));
		expect(confirm).toHaveBeenCalledWith({ kind: 'passkey' });
	});

	it('"Use your recovery code instead" approves with the code', async () => {
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		setUp({ passkeys: [{ id: mac.id, approves: true, supported: true, deleted: false }] });
		const confirm = vi.fn().mockResolvedValue({ step: 'failed', line: LINES.codeWrong });
		setup.finishSetup.mockResolvedValue({ expires: Date.now() + 60_000, confirm });
		await open();
		await click(button(row('Passkeys', 'Security key'), 'finish setup'));
		await click(button(part('Passkeys')!, 'Use your recovery code instead'));
		const field = part('Passkeys')!.querySelector<HTMLInputElement>('input[name="recovery-code"]')!;
		await userEvent.fill(field, 'ABCD');
		await userEvent.keyboard('{Enter}');
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith({ kind: 'code', typed: 'ABCD' }));
		await vi.waitFor(() =>
			expect(text(part('Passkeys')!.querySelector('[role="alert"]'))).toBe(LINES.codeWrong)
		);
		expect(field.classList.contains('bad')).toBe(true);
		// The keys were read, so the line only shows in the passkey part.
		expect(text(notes())).toContain('Encryption is on.');
		expect(notes().querySelector('[role="alert"]')).toBeNull();
		await userEvent.fill(field, 'ABCDE');
		expect(field.classList.contains('bad')).toBe(false);
	});

	it('when the passkeys did not load, the private notes part says that the server was not reached', async () => {
		fake.passkeys.list.mockRejectedValue(new Error('offline'));
		setUp();
		// `open` waits for a passkey row, and here none arrives.
		app.openSettings('account');
		target = document.createElement('div');
		document.body.append(target);
		mounted = mount(Settings, { target });
		await vi.waitFor(() =>
			expect(text(part('Private notes')?.querySelector('[role="alert"]'))).toBe(LINES.reach)
		);
	});

	it('after the nonce of the version is no longer good, the row starts from the first press', async () => {
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		setUp({ passkeys: [{ id: mac.id, approves: true, supported: true, deleted: false }] });
		const confirm = vi.fn();
		setup.finishSetup.mockResolvedValue({ expires: Date.now() - 1, confirm });
		await open();
		await click(button(row('Passkeys', 'Security key'), 'finish setup'));
		await click(button(row('Passkeys', 'Security key'), 'confirm with another passkey'));
		expect(confirm).not.toHaveBeenCalled();
		expect(setup.finishSetup).toHaveBeenCalledTimes(2);
	});

	it('"remove" on a passkey of the list goes by a version, and doesn\'t call a route of apert', async () => {
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		setUp({
			passkeys: [
				{ id: mac.id, approves: true, supported: true, deleted: false },
				{ id: spare.id, approves: true, supported: true, deleted: false }
			]
		});
		setup.removePasskey.mockResolvedValue({ step: 'done' });
		await open();
		await click(button(row('Passkeys', 'Security key'), 'remove'));
		await click(button(row('Passkeys', 'Security key'), 'remove?'));
		await vi.waitFor(() => expect(setup.removePasskey).toHaveBeenCalledWith(spare.id));
		expect(fake.passkeys.remove).not.toHaveBeenCalled();
	});

	it('the only passkey of the list has no "remove"', async () => {
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		setUp({ passkeys: [{ id: mac.id, approves: true, supported: true, deleted: false }] });
		await open();
		expect(labels(row('Passkeys', 'MacBook'))).toEqual(['rename']);
	});

	it('a passkey of the list that the account no longer has gets a row with "remove" alone', async () => {
		setUp({
			passkeys: [
				{ id: mac.id, approves: true, supported: true, deleted: false },
				{ id: 'cred-gone', approves: true, supported: false, deleted: true }
			]
		});
		await open();
		const gone = row('Passkeys', 'Deleted passkey');
		expect(gone.classList.contains('off')).toBe(true);
		expect(labels(gone)).toEqual(['remove']);
		// The account's one passkey stays, because the deleted one can't sign in.
		expect(labels(row('Passkeys', 'MacBook'))).toEqual(['rename']);
		// Two rows and the row of the two buttons.
		expect(app.settingsStops.count).toBe(3 + 4);
	});

	const listedToo = { id: spare.id, approves: true, supported: true, deleted: false };

	it('a passkey that a new version adds is no deleted one: the rows and the keys are read again', async () => {
		setUp();
		await open();
		await vi.waitFor(() => expect(sync.readKeys).toHaveBeenCalled());
		const reads = fake.passkeys.list.mock.calls.length;
		const keyReads = sync.readKeys.mock.calls.length;
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		keys.list = { ...keys.list, passkeys: [...LIST.passkeys, listedToo] };
		flushSync();
		expect(text(part('Passkeys'))).not.toContain('Deleted passkey');
		await vi.waitFor(() => expect(row('Passkeys', 'Security key')).toBeDefined());
		expect(text(part('Passkeys'))).not.toContain('Deleted passkey');
		expect(fake.passkeys.list).toHaveBeenCalledTimes(reads + 1);
		await vi.waitFor(() => expect(sync.readKeys).toHaveBeenCalledTimes(keyReads + 1));
	});

	it('the last passkey that approves has no "remove" while the rows lack another one of the list', async () => {
		// The account deleted the other passkey after the read that gave the list.
		fake.passkeys.list.mockResolvedValue([mac, spare]);
		const stale = { id: 'cred-gone', approves: true, supported: true, deleted: false };
		setUp({ passkeys: [...LIST.passkeys, stale] });
		await open();
		expect(labels(row('Passkeys', 'MacBook'))).toEqual(['rename']);
		expect(labels(row('Passkeys', 'Security key'))).toContain('remove');
		expect(text(part('Passkeys'))).not.toContain('Deleted passkey');
	});

	it('reads the rows once more, and no more, for a passkey that they never have', async () => {
		setUp({ passkeys: [...LIST.passkeys, listedToo] });
		await open();
		await vi.waitFor(() => expect(fake.passkeys.list).toHaveBeenCalledTimes(2));
		await new Promise((r) => setTimeout(r, 50));
		flushSync();
		expect(fake.passkeys.list).toHaveBeenCalledTimes(2);
		expect(text(part('Passkeys'))).not.toContain('Deleted passkey');
	});

	it('reads the rows again for a passkey that they have and the list calls deleted', async () => {
		fake.passkeys.list.mockResolvedValueOnce([mac, spare]).mockResolvedValue([mac]);
		setUp({ passkeys: [...LIST.passkeys, { ...listedToo, supported: false, deleted: true }] });
		await open();
		await vi.waitFor(() => expect(row('Passkeys', 'Deleted passkey')).toBeDefined());
		expect(text(part('Passkeys'))).not.toContain('Security key');
		expect(fake.passkeys.list).toHaveBeenCalledTimes(2);
	});
});

describe('"Sign out"', () => {
	it('asks first on the last device of a person with no supported passkey', async () => {
		setUp();
		setup.lastWayIn.mockResolvedValue(true);
		await open();
		const who = target!.querySelector('.who')!;
		await click(button(who, 'Sign out'));
		await vi.waitFor(() => expect(dialog()).not.toBeNull());
		expect(dialog()!.getAttribute('aria-label')).toBe('Sign out?');
		expect(text(dialog())).toContain(
			"After you sign out, you'll need your recovery code to open your private notes."
		);
		expect(labels(dialog()!)).toEqual(['Cancel', 'Sign out']);
		await click(button(dialog()!, 'Cancel'));
		expect(account.leaving).toBe('idle');
		expect(setup.signOutWord).not.toHaveBeenCalled();
	});
});

describe('the strip', () => {
	let strip: Record<string, unknown> | null = null;
	const openSettings = vi.fn();
	const bar = () => document.querySelector('.strip');

	function show() {
		target = document.createElement('div');
		document.body.append(target);
		strip = mount(KeyStrip, { target, props: { open: openSettings } });
		flushSync();
	}

	afterEach(() => {
		if (strip) void unmount(strip);
		strip = null;
	});

	it('starts the reads, and shows nothing for a person with no key list', () => {
		show();
		expect(bar()).toBeNull();
		return vi.waitFor(() => expect(sync.start).toHaveBeenCalled());
	});

	it('shows a device that is not set up, with no glyph, and opens settings at the part', async () => {
		notSetUp();
		show();
		expect(text(bar())).toContain("Encryption is on, but this device isn't set up yet.");
		expect(bar()!.querySelector('svg')).toBeNull();
		await click(button(bar()!, 'Set it up'));
		expect(openSettings).toHaveBeenCalled();
		expect(keys.showPart).toBe('private');
	});

	it('shows one strip at a time, in order', () => {
		notSetUp();
		keys.problem = { kind: 'less' };
		show();
		expect(labels(bar()!)).toContain('Set it up');
		setUp();
		flushSync();
		expect(text(bar())).toContain("Private notes aren't syncing on this device.");
		expect(labels(bar()!)).toContain('Details');
		expect(bar()!.querySelector('svg')).not.toBeNull();
		keys.problem = { kind: 'waits', device: 'r-android', label: 'Chrome on Android' };
		flushSync();
		expect(labels(bar()!)).toContain('Fix it');
		keys.problem = { kind: 'code' };
		flushSync();
		expect(text(bar())).toContain('Your recovery code has stopped working.');
		expect(labels(bar()!)).toContain('Make a new one');
		keys.problem = null;
		flushSync();
		expect(bar()).toBeNull();
	});

	it('its close button hides it, and it goes away when the device is set up', async () => {
		notSetUp();
		show();
		await click(bar()!.querySelector<HTMLElement>('.hide')!);
		expect(bar()).toBeNull();
	});
});
