import { type Component, flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/tokens.css';
// Without this import, the decimal check always passes.
import '../../routes/layout.css';

import Login from '../../routes/login/+page.svelte';
import { AuthError } from './apert';
import SignInOverlay from './SignInOverlay.svelte';
import Stranger from './Stranger.svelte';

const fake = vi.hoisted(() => ({ login: vi.fn(), logout: vi.fn() }));
vi.mock('./auth', async (original) => ({
	...(await original<typeof import('./auth')>()),
	auth: fake
}));

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

const text = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const signIn = () => target!.querySelector<HTMLButtonElement>('button.primary')!;
const errors = () => [...target!.querySelectorAll('.error')].map(text);
const steps = () => [...target!.querySelectorAll('ol li')].map(text);

function show<P extends Record<string, unknown>>(page: Component<P>, props: P) {
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(page, { target, props });
	flushSync();
}

async function press() {
	signIn().click();
	flushSync();
	await vi.waitFor(() => expect(signIn().disabled).toBe(false));
	flushSync();
}

const closed = () =>
	new AuthError(0, 'cancelled', 'The operation is not allowed.', 'NotAllowedError');
const offline = () => new AuthError(0, 'network', 'Failed to fetch');
const owner = { id: 'u1', handle: 'dev' };

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	vi.resetAllMocks();
});

describe('the sign-in page', () => {
	it('shows the button alone before any attempt', () => {
		show(Login, {});
		expect(text(signIn())).toBe('Sign in with a passkey');
		expect(target!.querySelector('h2')).toBeNull();
		expect(steps()).toEqual([]);
		expect(errors()).toEqual([]);
	});

	it('shows how to add a new device, and no line, after a prompt that the person closed', async () => {
		fake.login.mockRejectedValue(closed());
		show(Login, {});
		await press();
		expect(errors()).toEqual([]);
		expect(target!.querySelector('[role="alert"]')).toBeNull();
		expect(text(target!.querySelector('h2'))).toBe('New device');
		expect(steps()).toEqual([
			"On a device where you're signed in, open settings.",
			'Press "Add another device".',
			'Scan its code with this device.'
		]);
		expect(getComputedStyle(target!.querySelector('ol')!).listStyleType).toBe('decimal');
	});

	it('shows the line of a sign-in that failed another way, and then the steps', async () => {
		fake.login.mockRejectedValue(offline());
		show(Login, {});
		await press();
		expect(errors()).toEqual(["Couldn't reach the server. Check your connection and try again."]);
		const shown = [...target!.querySelectorAll('.card > *')].map((el) => el.tagName);
		expect(shown).toEqual(['P', 'BUTTON', 'P', 'SECTION']);
		expect(steps()).toHaveLength(3);
	});

	it('keeps the steps while a later attempt is open', async () => {
		fake.login.mockRejectedValueOnce(offline());
		show(Login, {});
		await press();
		fake.login.mockReturnValue(new Promise(() => {}));
		signIn().click();
		flushSync();
		expect(signIn().disabled).toBe(true);
		expect(errors()).toEqual([]);
		expect(steps()).toHaveLength(3);
	});
});

describe('a device that has signed in before', () => {
	it("doesn't get steps in the sign-in dialog", async () => {
		fake.login.mockRejectedValue(offline());
		show(SignInOverlay, {});
		await press();
		expect(errors()).toHaveLength(1);
		expect(steps()).toEqual([]);
		expect(target!.querySelector('h2')).toBeNull();
	});

	it("doesn't get steps under another person's unsent writing", async () => {
		fake.login.mockRejectedValue(closed());
		show(Stranger, { refused: { why: 'unsent', owner }, onsignedin: () => {} });
		await press();
		expect(fake.login).toHaveBeenCalledExactlyOnceWith();
		expect(errors()).toEqual([]);
		expect(steps()).toEqual([]);
		expect(target!.querySelector('h2')).toBeNull();
	});
});

describe('a sign-in that the device ended', () => {
	const said = () => [...target!.querySelectorAll('[role="alert"]')].map(text);
	const links = () => [...target!.querySelectorAll('button.link')].map(text);

	it('says whose unsent writing the device has', () => {
		show(Stranger, { refused: { why: 'unsent', owner }, onsignedin: () => {} });
		expect(said()).toEqual(['This session has unsaved work from @dev; log in to continue.']);
		expect(links()).toEqual(['Sign out anyway']);
	});

	it('says whose encryption keys the device has, and asks for a passkey', async () => {
		fake.login.mockRejectedValue(closed());
		show(Stranger, { refused: { why: 'keys', owner }, onsignedin: () => {} });
		expect(said()).toEqual([
			"This device has @dev's encryption keys. Sign in as @dev to keep them."
		]);
		expect(links()).toEqual(['Sign out anyway']);
		await press();
		expect(fake.login).toHaveBeenCalledExactlyOnceWith();
	});

	it('names no account when the device does not know whose keys it has', async () => {
		fake.login.mockRejectedValue(closed());
		show(Stranger, { refused: { why: 'keys', owner: null }, onsignedin: () => {} });
		expect(said()).toEqual([
			"This device has another account's encryption keys. Sign in to that account to keep them."
		]);
		await press();
		expect(fake.login).toHaveBeenCalledExactlyOnceWith();
	});
});
