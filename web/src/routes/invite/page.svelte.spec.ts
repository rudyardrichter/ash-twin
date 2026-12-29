import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthError, type InvitePreview, type User } from '$lib/auth/apert';
import { keys } from '$lib/keys/state.svelte';
import '$lib/styles/tokens.css';

import Page from './+page.svelte';

const fake = vi.hoisted(() => ({
	supported: vi.fn(),
	inspectInvite: vi.fn(),
	me: vi.fn(),
	enroll: vi.fn(),
	login: vi.fn(),
	logout: vi.fn(),
	immediate: vi.fn()
}));
const device = vi.hoisted(() => ({
	owner: null as { id: string; handle: string } | null,
	unsent: false
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: false
}));
vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));
vi.mock('$lib/auth/apert', async (original) => ({
	...(await original<typeof import('$lib/auth/apert')>()),
	immediateSupported: fake.immediate
}));
// Spec files running in parallel share localStorage.
vi.mock('$lib/auth/remembered', async (original) => ({
	...(await original<typeof import('$lib/auth/remembered')>()),
	remember: () => {},
	remembered: () => device.owner,
	deviceUnsent: () => Promise.resolve(device.unsent)
}));

const KEY = 'ashtwin:invite';
const TOKEN = 'invite-token';

const dev: User = {
	id: 'u1',
	handle: 'dev',
	display_name: 'Dev Person',
	created_at: 0,
	disabled_at: null
};
const mira: User = { ...dev, id: 'u2', handle: 'mira', display_name: 'Mira' };

const invite = (purpose: string): InvitePreview => ({
	handle: dev.handle,
	display_name: dev.display_name,
	purpose,
	expires_at: Date.now() + 600_000
});
const closed = () =>
	new AuthError(0, 'cancelled', 'The operation is not allowed.', 'NotAllowedError');

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;
let went: string[] = [];

function hold(e: NavigateEvent) {
	if (e.destination.sameDocument) return;
	e.preventDefault();
	went.push(new URL(e.destination.url).pathname);
}

const text = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const lines = () => [...target!.querySelectorAll('.card > :not(.mark)')].map(text);
const buttons = () => [...target!.querySelectorAll('button')];
const labels = () => buttons().map(text);
const button = (label: string) => buttons().find((b) => text(b) === label)!;
const alerts = () => [...target!.querySelectorAll('[role="alert"]')].map(text);
const errors = () => [...target!.querySelectorAll('.error')].map(text);

async function open(purpose = 'link') {
	if (fake.inspectInvite.getMockImplementation() === undefined)
		fake.inspectInvite.mockResolvedValue(invite(purpose));
	location.hash = `#${TOKEN}`;
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Page, { target });
	await vi.waitFor(() => expect(lines()).not.toEqual([]));
	flushSync();
}

async function press(label: string) {
	button(label).click();
	flushSync();
	await vi.waitFor(() => expect(target!.querySelector('button:disabled')).toBeNull());
	flushSync();
}

beforeEach(() => {
	went = [];
	navigation.addEventListener('navigate', hold);
	fake.supported.mockReturnValue(true);
	fake.me.mockResolvedValue(null);
	fake.immediate.mockResolvedValue(false);
	fake.logout.mockResolvedValue(undefined);
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	navigation.removeEventListener('navigate', hold);
	sessionStorage.removeItem(KEY);
	device.owner = null;
	device.unsent = false;
	Object.assign(keys, { on: false, needsSetup: false });
	vi.resetAllMocks();
});

describe("the page for an admin's invite", () => {
	it('says who was invited, and has one button, which enrolls', async () => {
		fake.enroll.mockResolvedValue(dev);
		await open('enroll');
		expect(lines()).toEqual([
			'You were invited as Dev Person (@dev).',
			'Create a passkey on this device'
		]);
		expect(target!.querySelector('h1')).toBeNull();
		expect(location.hash).toBe('');
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);

		button('Create a passkey on this device').click();
		await vi.waitFor(() => expect(went).toEqual(['/welcome']));
		expect(fake.enroll).toHaveBeenCalledExactlyOnceWith(TOKEN);
		expect(fake.login).not.toHaveBeenCalled();
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it('is the same page for an invite that "reinvite" printed', async () => {
		await open('recover');
		expect(lines()).toEqual([
			'You were invited as Dev Person (@dev).',
			'Create a passkey on this device'
		]);
	});

	it("doesn't show a line for a prompt that the person closed, and its button works again", async () => {
		fake.enroll.mockRejectedValue(closed());
		await open('enroll');
		await press('Create a passkey on this device');
		expect(alerts()).toEqual([]);
		expect(labels()).toEqual(['Create a passkey on this device']);
		expect(button('Create a passkey on this device').disabled).toBe(false);
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);
	});

	it('says in the sign-in words that the device has a passkey of the account', async () => {
		fake.enroll.mockRejectedValue(new AuthError(0, 'credential_exists', 'exists', 'InvalidState'));
		await open('enroll');
		await press('Create a passkey on this device');
		expect(errors()).toEqual([
			'This device already has a passkey for this account. Sign in instead.InvalidState'
		]);
		expect(labels()).toEqual(['Create a passkey on this device']);
	});

	it('ends on a used invite, with a way to sign in', async () => {
		fake.inspectInvite.mockRejectedValue(new AuthError(409, 'invite_used', 'used'));
		await open();
		expect(lines()).toEqual([
			'This invite was already used. If you already used it, sign in instead.'
		]);
		expect(target!.querySelector('a')!.getAttribute('href')).toBe('/login');
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it('says the server is out of reach when a proxy answers for it', async () => {
		fake.inspectInvite.mockRejectedValue(new AuthError(502, 'unknown', 'Bad Gateway'));
		await open();
		expect(errors()).toEqual(["Couldn't reach the server. Check your connection and try again."]);
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);
	});

	it("keeps another user's unsent writing from the person who enrolls", async () => {
		device.owner = { id: mira.id, handle: mira.handle };
		device.unsent = true;
		fake.enroll.mockResolvedValue(dev);
		await open('enroll');
		button('Create a passkey on this device').click();
		await vi.waitFor(() =>
			expect(alerts()).toEqual(['This session has unsaved work from @mira; log in to continue.'])
		);
		expect(fake.logout).toHaveBeenCalledOnce();
		expect(went).toEqual([]);
	});
});

describe('the page for a link, on a device with no session', () => {
	it('says whose device this becomes, and has "Continue"', async () => {
		await open();
		expect(text(target!.querySelector('h1'))).toBe('Add this device');
		expect(lines()).toEqual([
			'Add this device',
			"You're signing in as Dev Person (@dev).",
			'Continue'
		]);
		expect(fake.me).toHaveBeenCalledOnce();
	});

	it('asks for the session beside the invite, and not after it', async () => {
		let answer!: (preview: InvitePreview) => void;
		fake.inspectInvite.mockReturnValue(new Promise<InvitePreview>((r) => (answer = r)));
		location.hash = `#${TOKEN}`;
		target = document.createElement('div');
		document.body.append(target);
		mounted = mount(Page, { target });
		flushSync();
		expect(fake.me).toHaveBeenCalledOnce();
		answer(invite('link'));
		await vi.waitFor(() => expect(labels()).toEqual(['Continue']));
	});

	it('checks for a browser with no passkeys first', async () => {
		fake.supported.mockReturnValue(false);
		await open();
		expect(errors()).toEqual(['This browser cannot create passkeys.']);
		expect(fake.inspectInvite).not.toHaveBeenCalled();
	});

	it('signs in at once with a passkey the device has, and forgets the invite', async () => {
		fake.immediate.mockResolvedValue(true);
		fake.login.mockResolvedValue(dev);
		await open();
		button('Continue').click();
		await vi.waitFor(() => expect(went).toEqual(['/']));
		expect(fake.login).toHaveBeenCalledExactlyOnceWith({ immediate: true });
		expect(fake.enroll).not.toHaveBeenCalled();
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it('enrolls in the same press when the device has no passkey to sign in with', async () => {
		fake.immediate.mockResolvedValue(true);
		fake.login.mockRejectedValue(closed());
		fake.enroll.mockResolvedValue(dev);
		await open();
		button('Continue').click();
		await vi.waitFor(() => expect(went).toEqual(['/welcome']));
		expect(fake.login).toHaveBeenCalledExactlyOnceWith({ immediate: true });
		expect(fake.enroll).toHaveBeenCalledExactlyOnceWith(TOKEN);
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it("shows both ways in after a sign-in as another person, and leaves that person's session", async () => {
		fake.immediate.mockResolvedValue(true);
		fake.login.mockResolvedValue(mira);
		await open();
		await press('Continue');
		expect(labels()).toEqual(['Sign in with a passkey', 'Create a passkey on this device']);
		expect(alerts()).toEqual(['That passkey is for @mira. Use one for @dev.']);
		expect(fake.enroll).not.toHaveBeenCalled();
		expect(fake.logout).not.toHaveBeenCalled();
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);
		expect(went).toEqual([]);

		await press('Sign in with a passkey');
		expect(fake.login).toHaveBeenCalledTimes(2);
		expect(alerts()).toEqual(['That passkey is for @mira. Use one for @dev.']);
		expect(went).toEqual([]);
	});

	it("ends another person's new session on a device with unsent writing that is not theirs", async () => {
		device.owner = { id: dev.id, handle: dev.handle };
		device.unsent = true;
		fake.immediate.mockResolvedValue(true);
		fake.login.mockResolvedValue(mira);
		await open();
		button('Continue').click();
		await vi.waitFor(() =>
			expect(alerts()).toEqual(['This session has unsaved work from @dev; log in to continue.'])
		);
		expect(fake.logout).toHaveBeenCalledOnce();
		expect(fake.enroll).not.toHaveBeenCalled();
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);
		expect(went).toEqual([]);
	});

	it('shows a sign-in that failed another way, and does not enroll', async () => {
		fake.immediate.mockResolvedValue(true);
		fake.login.mockRejectedValue(new AuthError(0, 'network', 'Failed to fetch'));
		await open();
		await press('Continue');
		expect(fake.enroll).not.toHaveBeenCalled();
		expect(labels()).toEqual(['Sign in with a passkey', 'Create a passkey on this device']);
		expect(errors()).toEqual(["Couldn't reach the server. Check your connection and try again."]);
	});

	it('enrolls from "Continue" in a browser that cannot ask at once', async () => {
		fake.enroll.mockResolvedValue(dev);
		await open();
		button('Continue').click();
		await vi.waitFor(() => expect(went).toEqual(['/welcome']));
		expect(fake.login).not.toHaveBeenCalled();
		expect(fake.enroll).toHaveBeenCalledExactlyOnceWith(TOKEN);
	});

	it('offers the sign-in alone when the device refused a second passkey', async () => {
		fake.enroll.mockRejectedValue(new AuthError(0, 'credential_exists', 'exists'));
		fake.login.mockResolvedValue(dev);
		await open();
		await press('Continue');
		expect(lines()).toEqual([
			'Add this device',
			"You're signing in as Dev Person (@dev).",
			'Your passkey is already on this device.',
			'Sign in with a passkey'
		]);
		expect(alerts()).toEqual(['Your passkey is already on this device.']);
		expect(errors()).toEqual([]);

		button('Sign in with a passkey').click();
		await vi.waitFor(() => expect(went).toEqual(['/']));
		expect(fake.login).toHaveBeenCalledExactlyOnceWith();
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it('shows both ways in, and no line, after an enroll prompt that the person closed', async () => {
		fake.enroll.mockRejectedValue(closed());
		await open();
		await press('Continue');
		expect(labels()).toEqual(['Sign in with a passkey', 'Create a passkey on this device']);
		expect(alerts()).toEqual([]);
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);

		fake.enroll.mockResolvedValue(dev);
		button('Create a passkey on this device').click();
		await vi.waitFor(() => expect(went).toEqual(['/welcome']));
		expect(fake.enroll).toHaveBeenCalledTimes(2);
	});

	it('gives the two buttons one attempt and one error line', async () => {
		fake.enroll.mockRejectedValue(closed());
		await open();
		await press('Continue');
		let fail!: (err: unknown) => void;
		fake.login.mockReturnValue(new Promise((_, reject) => (fail = reject)));
		button('Sign in with a passkey').click();
		flushSync();
		expect(buttons().map((b) => b.disabled)).toEqual([true, true]);
		expect(fake.login).toHaveBeenCalledExactlyOnceWith();

		fail(new AuthError(400, 'credential_rejected', 'rejected'));
		await vi.waitFor(() => expect(errors()).toEqual(['That passkey was not accepted.']));
		expect(buttons().map((b) => b.disabled)).toEqual([false, false]);
		const last = target!.querySelector('.card')!.lastElementChild!;
		expect(last.matches('.error')).toBe(true);
	});

	it("draws the second way in with the size of the frame's button, and a border for its fill", async () => {
		fake.enroll.mockRejectedValue(closed());
		await open();
		await press('Continue');
		const [first, second] = buttons().map((b) => getComputedStyle(b));
		expect(second!.minHeight).toBe(first!.minHeight);
		expect(second!.backgroundColor).not.toBe(first!.backgroundColor);
		expect(second!.borderTopWidth).toBe('1px');
	});

	it('goes from both ways in to the sign-in alone when the device refuses a second passkey', async () => {
		fake.enroll.mockRejectedValueOnce(closed());
		await open();
		await press('Continue');
		fake.enroll.mockRejectedValueOnce(new AuthError(0, 'credential_exists', 'exists'));
		await press('Create a passkey on this device');
		expect(alerts()).toEqual(['Your passkey is already on this device.']);
		expect(labels()).toEqual(['Sign in with a passkey']);
	});

	it('ends on an invite that was used while the page was open', async () => {
		fake.enroll.mockRejectedValue(new AuthError(409, 'invite_used', 'used'));
		await open();
		button('Continue').click();
		await vi.waitFor(() =>
			expect(lines()).toEqual([
				'This invite was already used. If you already used it, sign in instead.'
			])
		);
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it("keeps another user's unsent writing from the person who signs in", async () => {
		device.owner = { id: mira.id, handle: mira.handle };
		device.unsent = true;
		fake.immediate.mockResolvedValue(true);
		fake.login.mockResolvedValue(dev);
		await open();
		button('Continue').click();
		await vi.waitFor(() =>
			expect(alerts()).toEqual(['This session has unsaved work from @mira; log in to continue.'])
		);
		expect(went).toEqual([]);
	});

	it('has no step number and no second step while encryption is not turned on in the build', async () => {
		Object.assign(keys, { on: true, needsSetup: true });
		fake.immediate.mockResolvedValue(true);
		fake.login.mockResolvedValue(dev);
		await open();
		expect(target!.querySelector('.stepno')).toBeNull();
		expect(target!.querySelector('hgroup')).toBeNull();
		button('Continue').click();
		await vi.waitFor(() => expect(went).toEqual(['/']));
	});
});

describe('the page for a link, on a device that has a session', () => {
	it("says so for the invite's person, enrolls nothing, and forgets the invite", async () => {
		fake.me.mockResolvedValue({ user: dev });
		await open();
		expect(lines()).toEqual([
			'Add this device',
			'This device is already signed in.',
			'Open your notes'
		]);
		expect(labels()).toEqual([]);
		const notes = target!.querySelector('a')!;
		expect(notes.matches('.primary')).toBe(true);
		expect(notes.getAttribute('href')).toBe('/');
		expect(notes.hasAttribute('data-sveltekit-reload')).toBe(true);
		expect(sessionStorage.getItem(KEY)).toBeNull();
		expect(fake.enroll).not.toHaveBeenCalled();
	});

	it('counts a session of another person as none', async () => {
		fake.me.mockResolvedValue({ user: mira });
		await open();
		expect(lines()).toEqual([
			'Add this device',
			"You're signing in as Dev Person (@dev).",
			'Continue'
		]);
		expect(fake.logout).not.toHaveBeenCalled();
		expect(sessionStorage.getItem(KEY)).toBe(TOKEN);
	});

	it('offers no setup while encryption is not turned on in the build', async () => {
		Object.assign(keys, { on: true, needsSetup: true });
		fake.me.mockResolvedValue({ user: dev });
		await open();
		expect(lines()).toEqual([
			'Add this device',
			'This device is already signed in.',
			'Open your notes'
		]);
	});

	it('counts a session it cannot ask about as none', async () => {
		fake.me.mockRejectedValue(new AuthError(0, 'network', 'Failed to fetch'));
		await open();
		expect(labels()).toEqual(['Continue']);
		expect(alerts()).toEqual([]);
	});
});
