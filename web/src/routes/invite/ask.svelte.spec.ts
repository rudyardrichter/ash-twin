import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthError, type InvitePreview, type User } from '$lib/auth/apert';
import type { AskShown } from '$lib/keys/ask';
import { keys } from '$lib/keys/state.svelte';
import '$lib/styles/tokens.css';

import Page from './+page.svelte';

const MISMATCH = "That code doesn't match. Try again.";
const UNFINISHED = "Setup didn't finish. Try again.";
const LIMIT = 'Too many tries today. Use your passkey or your recovery code.';
const NO_KEY =
	"Couldn't set up this device. The other device couldn't share your key. Try another way.";

const fake = vi.hoisted(() => ({
	supported: vi.fn(),
	inspectInvite: vi.fn(),
	me: vi.fn(),
	enroll: vi.fn(),
	login: vi.fn(),
	logout: vi.fn(),
	immediate: vi.fn(),
	takeUse: vi.fn()
}));
const sync = vi.hoisted(() => ({ readKeys: vi.fn(), chain: vi.fn(), forgetOwner: vi.fn() }));
const setup = vi.hoisted(() => ({ setUpFromPasskey: vi.fn() }));
const stored = vi.hoisted(() => ({ owner: null as string | null }));

const ask = vi.hoisted(() => {
	type Watch = (shown: unknown) => void;
	const watching = new Set<Watch>();
	const state = { shown: { is: 'idle' } as unknown };
	return {
		show(shown: unknown) {
			state.shown = shown;
			for (const watch of [...watching]) watch(shown);
		},
		watchers: () => watching.size,
		module: {
			watchAsk(watch: Watch) {
				watching.add(watch);
				watch(state.shown);
				return () => watching.delete(watch);
			},
			startAsk: vi.fn(),
			resumeAsk: vi.fn(),
			readAsks: vi.fn()
		}
	};
});
const feed = vi.hoisted(() => ({ heard: [] as (() => void)[], closed: 0 }));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake,
	takeUse: fake.takeUse
}));
vi.mock('$lib/auth/apert', async (original) => ({
	...(await original<typeof import('$lib/auth/apert')>()),
	immediateSupported: fake.immediate
}));
// Spec files running in parallel share localStorage.
vi.mock('$lib/auth/remembered', async (original) => ({
	...(await original<typeof import('$lib/auth/remembered')>()),
	remember: () => {},
	remembered: () => null,
	deviceUnsent: () => Promise.resolve(false)
}));
vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('$lib/keys/sync', () => sync);
// Spec files running in parallel share IndexedDB.
vi.mock('$lib/keys/device', () => ({ keysOwner: () => Promise.resolve(stored.owner) }));
vi.mock('$lib/keys/setup', () => setup);
vi.mock('$lib/keys/ask', () => ask.module);
vi.mock('$lib/api/feed', async (original) => ({
	...(await original<typeof import('$lib/api/feed')>()),
	hearAsks: (asked: () => void) => {
		feed.heard.push(asked);
		return () => void feed.closed++;
	}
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

const invite = (purpose: string): InvitePreview => ({
	handle: dev.handle,
	display_name: dev.display_name,
	purpose,
	expires_at: Date.now() + 600_000
});
const closed = () =>
	new AuthError(0, 'cancelled', 'The operation is not allowed.', 'NotAllowedError');
const asking: AskShown = { is: 'asking', digits: '482913', line: null };
const STEP_2 = [
	'One more step Type this code on your other device',
	'482 913',
	'Waiting for your other device.'
];

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;
let went: string[] = [];
/** What a read of the keys finds, and the `ask` record of the device. */
const found = { needsSetup: false, record: null as unknown };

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
const errors = () => [...target!.querySelectorAll('.error')].map(text);

function show(shown: AskShown) {
	ask.show(shown);
	flushSync();
}

async function open(purpose = 'link', hash = `#${TOKEN}`) {
	if (fake.inspectInvite.getMockImplementation() === undefined)
		fake.inspectInvite.mockResolvedValue(invite(purpose));
	location.hash = hash;
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Page, { target });
	await vi.waitFor(() => expect(lines()).not.toEqual([]));
	flushSync();
}

function starts() {
	ask.module.startAsk.mockImplementation(() => {
		ask.show(asking);
		return Promise.resolve();
	});
}

async function signIn() {
	fake.immediate.mockResolvedValue(true);
	fake.login.mockResolvedValue(dev);
	await open();
	button('Continue').click();
}

beforeEach(() => {
	went = [];
	found.needsSetup = false;
	found.record = null;
	navigation.addEventListener('navigate', hold);
	fake.supported.mockReturnValue(true);
	fake.me.mockResolvedValue(null);
	fake.immediate.mockResolvedValue(false);
	fake.logout.mockResolvedValue(undefined);
	fake.takeUse.mockReturnValue(null);
	sync.readKeys.mockImplementation(() => {
		keys.needsSetup = found.needsSetup;
		if (found.needsSetup) keys.on = true;
		return Promise.resolve();
	});
	sync.chain.mockImplementation(() =>
		Promise.resolve({ db: { get: () => Promise.resolve(found.record) } })
	);
	sync.forgetOwner.mockResolvedValue(undefined);
	stored.owner = null;
	ask.module.resumeAsk.mockResolvedValue(false);
	ask.module.startAsk.mockResolvedValue(undefined);
	ask.module.readAsks.mockResolvedValue(undefined);
	feed.heard = [];
	feed.closed = 0;
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	navigation.removeEventListener('navigate', hold);
	sessionStorage.removeItem(KEY);
	location.hash = '';
	Object.assign(keys, { on: false, setUp: false, needsSetup: false });
	ask.show({ is: 'idle' });
	vi.resetAllMocks();
});

describe('the first step of the page for a link', () => {
	const head = () => [...target!.querySelectorAll('.stepno, h1')].map(text);

	it('has its heading, and no count, in each of its three forms', async () => {
		fake.enroll.mockRejectedValueOnce(closed());
		await open();
		expect(lines()).toEqual([
			'Add this device',
			"You're signing in as Dev Person (@dev).",
			'Continue'
		]);
		expect(head()).toEqual(['Add this device']);

		button('Continue').click();
		await vi.waitFor(() =>
			expect(labels()).toEqual(['Sign in with a passkey', 'Create a passkey on this device'])
		);
		expect(head()).toEqual(['Add this device']);

		fake.enroll.mockRejectedValueOnce(new AuthError(0, 'credential_exists', 'exists'));
		button('Create a passkey on this device').click();
		await vi.waitFor(() => expect(labels()).toEqual(['Sign in with a passkey']));
		expect(head()).toEqual(['Add this device']);
	});

	it("is not on the page of an admin's invite, which goes to the notes with no step 2", async () => {
		found.needsSetup = true;
		fake.enroll.mockResolvedValue(dev);
		await open('enroll');
		expect(lines()).toEqual([
			'You were invited as Dev Person (@dev).',
			'Create a passkey on this device'
		]);
		expect(target!.querySelector('.stepno')).toBeNull();
		button('Create a passkey on this device').click();
		await vi.waitFor(() => expect(went).toEqual(['/welcome']));
		expect(ask.module.startAsk).not.toHaveBeenCalled();
		expect(sync.chain).not.toHaveBeenCalled();
	});
});

describe('the second step', () => {
	it('shows after a sign-in on a device that needs setup: the heading, the digits and that it waits', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(text(target!.querySelector('.stepno'))).toBe('One more step');
		expect(text(target!.querySelector('h1'))).toBe('Type this code on your other device');
		expect(labels()).toEqual([]);
		expect(went).toEqual([]);
		expect(ask.module.startAsk).toHaveBeenCalledExactlyOnceWith(null);
		expect(sync.readKeys.mock.invocationCallOrder[0]).toBeLessThan(
			ask.module.startAsk.mock.invocationCallOrder[0]!
		);
		expect(sessionStorage.getItem(KEY)).toBeNull();
	});

	it('reads the asks at each frame of an ask, and lets its socket go with the page', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(feed.heard).toHaveLength(1);
		expect(ask.module.readAsks).not.toHaveBeenCalled();
		feed.heard[0]!();
		expect(ask.module.readAsks).toHaveBeenCalledOnce();
		expect(feed.closed).toBe(0);
		await unmount(mounted!);
		mounted = null;
		expect(feed.closed).toBe(1);
	});

	it('goes where the sign-in would have gone when the device is set up', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		show({ is: 'done' });
		expect(went).toEqual(['/']);
	});

	it('after an enroll, the ask has the new passkey, and the page then goes where the enroll would have gone', async () => {
		const output = new Uint8Array(32).fill(7).buffer;
		const made = { publicKey: 'c3BraQ', alg: -7 };
		found.needsSetup = true;
		starts();
		fake.takeUse.mockReturnValue({ kind: 'enroll', id: 'cred-new', prf: output, made });
		fake.enroll.mockResolvedValue(dev);
		await open();
		button('Continue').click();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(ask.module.startAsk).toHaveBeenCalledExactlyOnceWith({ id: 'cred-new', output, made });
		// No key list has the new passkey, so the page doesn't set up from it.
		expect(setup.setUpFromPasskey).not.toHaveBeenCalled();
		show({ is: 'done' });
		expect(went).toEqual(['/welcome']);
	});

	it('is not shown to a person with no key list, who goes to the notes', async () => {
		await signIn();
		await vi.waitFor(() => expect(went).toEqual(['/']));
		expect(sync.readKeys).toHaveBeenCalledOnce();
		expect(ask.module.startAsk).not.toHaveBeenCalled();
	});

	it('is not shown after a sign-in that set the device up from its passkey', async () => {
		const prf = new Uint8Array(32).buffer;
		fake.takeUse.mockReturnValue({ kind: 'login', id: 'cred', prf, userId: dev.id });
		keys.on = true;
		setup.setUpFromPasskey.mockImplementation(() => {
			keys.setUp = true;
			return Promise.resolve({ step: 'done' });
		});
		await signIn();
		await vi.waitFor(() => expect(went).toEqual(['/']));
		expect(setup.setUpFromPasskey).toHaveBeenCalledOnce();
		expect(ask.module.startAsk).not.toHaveBeenCalled();
	});

	it('goes to the notes when the ask does not start', async () => {
		found.needsSetup = true;
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		ask.module.startAsk.mockRejectedValue(new Error('no'));
		await signIn();
		await vi.waitFor(() => expect(went).toEqual(['/']));
		expect(logged).toHaveBeenCalledOnce();
	});

	it('shows the line of a wrong code under the digits, and the new digits after three wrong tries', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		show({ ...asking, line: MISMATCH });
		expect(lines()).toEqual([...STEP_2, MISMATCH]);
		expect(errors()).toEqual([MISMATCH]);
		show({ is: 'asking', digits: '007105', line: MISMATCH });
		expect(lines()[1]).toBe('007 105');
	});

	it('after "Setup didn\'t finish. Try again.", shows "Set up this device", which starts a new ask', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		show({ is: 'failed', why: 'ended', line: UNFINISHED });
		expect(lines()).toEqual(['One more step Set up this device', UNFINISHED, 'Set up this device']);
		expect(errors()).toEqual([UNFINISHED]);

		button('Set up this device').click();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(ask.module.startAsk).toHaveBeenCalledTimes(2);
		expect(ask.module.startAsk).toHaveBeenLastCalledWith(null);
		expect(ask.watchers()).toBe(1);
		expect(feed.heard.length - feed.closed).toBe(1);
		show({ is: 'done' });
		expect(went).toEqual(['/']);
	});

	it.for([
		['the other device could not share the key', 'noKey', NO_KEY],
		['the device made too many asks in a day', 'limit', LIMIT]
	] as const)('when %s, shows the line and "Open your notes"', async ([, why, line]) => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		show({ is: 'failed', why, line });
		expect(lines()).toEqual(['One more step Set up this device', line, 'Open your notes']);
		expect(labels()).toEqual([]);
		const notes = target!.querySelector('a')!;
		expect(notes.getAttribute('href')).toBe('/');
		expect(notes.hasAttribute('data-sveltekit-reload')).toBe(true);
	});

	it('goes to the notes when the device has no session and no ask left', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		show({ is: 'idle' });
		expect(went).toEqual(['/']);
	});

	it('stops watching the ask when the page goes', async () => {
		found.needsSetup = true;
		starts();
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(ask.watchers()).toBe(1);
		void unmount(mounted!);
		mounted = null;
		expect(ask.watchers()).toBe(0);
	});
});

describe("the page for a link, on a device that has another person's key records", () => {
	const KEPT =
		"This device has another account's encryption keys. Sign in to that account to keep them.";

	beforeEach(() => {
		stored.owner = 'u0';
		found.needsSetup = true;
	});

	it("keeps them after an enroll, ends the session, and doesn't start an ask", async () => {
		fake.takeUse.mockReturnValue({ kind: 'enroll', id: 'cred-new', prf: null, made: null });
		fake.enroll.mockResolvedValue(dev);
		await open();
		button('Continue').click();
		await vi.waitFor(() =>
			expect(lines()).toEqual([KEPT, 'Sign in with a passkey', 'Sign out anyway'])
		);
		expect(sync.forgetOwner).not.toHaveBeenCalled();
		expect(fake.logout).toHaveBeenCalledOnce();
		expect(ask.module.startAsk).not.toHaveBeenCalled();
		expect(went).toEqual([]);
	});

	it('keeps them after a sign-in whose passkey gave no user handle', async () => {
		fake.takeUse.mockReturnValue({ kind: 'login', id: 'cred', prf: null, userId: null });
		await signIn();
		await vi.waitFor(() => expect(lines()[0]).toBe(KEPT));
		expect(sync.forgetOwner).not.toHaveBeenCalled();
		expect(fake.logout).toHaveBeenCalledOnce();
		expect(went).toEqual([]);
	});

	it('deletes them after a sign-in whose passkey has the person that the server names as its user, and goes on to the ask', async () => {
		starts();
		fake.takeUse.mockReturnValue({ kind: 'login', id: 'cred', prf: null, userId: dev.id });
		await signIn();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(sync.forgetOwner).toHaveBeenCalledOnce();
		expect(fake.logout).not.toHaveBeenCalled();
	});
});

describe('a reload of the second step', () => {
	it('has no invite, and shows the same digits from the record of the ask', async () => {
		found.record = { digits: '482913' };
		ask.module.resumeAsk.mockImplementation(() => {
			ask.show(asking);
			return Promise.resolve(true);
		});
		await open('link', '');
		expect(lines()).toEqual(STEP_2);
		expect(fake.inspectInvite).not.toHaveBeenCalled();
		expect(fake.me).not.toHaveBeenCalled();
		show({ is: 'done' });
		expect(went).toEqual(['/']);
	});

	it("with no record, says that the link is incomplete, and doesn't load an ask", async () => {
		await open('link', '');
		expect(errors()).toEqual(['This invite link is incomplete. Open the whole link.']);
		expect(sync.chain).toHaveBeenCalledOnce();
		expect(ask.module.resumeAsk).not.toHaveBeenCalled();
	});

	it('with a record that the device can do nothing with, says that the link is incomplete', async () => {
		found.record = { digits: '482913' };
		await open('link', '');
		expect(ask.module.resumeAsk).toHaveBeenCalledOnce();
		expect(errors()).toEqual(['This invite link is incomplete. Open the whole link.']);
	});

	it('looks for no record while the page has an invite', async () => {
		found.record = { digits: '482913' };
		await open();
		expect(lines()).toEqual([
			'Add this device',
			"You're signing in as Dev Person (@dev).",
			'Continue'
		]);
		expect(sync.chain).not.toHaveBeenCalled();
	});
});

describe('the page for a link, on a device that has a session of the person', () => {
	beforeEach(() => fake.me.mockResolvedValue({ user: dev }));

	it('that needs setup: the heading, the text, and the button, which starts the ask', async () => {
		found.needsSetup = true;
		starts();
		await open();
		expect(lines()).toEqual([
			'Set up this device',
			'You are signed in as Dev Person (@dev). This sets up encryption on this device.',
			'Set up this device'
		]);
		expect(text(target!.querySelector('h1'))).toBe('Set up this device');
		expect(target!.querySelector('.stepno')).toBeNull();
		expect(sessionStorage.getItem(KEY)).toBeNull();
		expect(fake.enroll).not.toHaveBeenCalled();

		button('Set up this device').click();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
		expect(ask.module.startAsk).toHaveBeenCalledExactlyOnceWith(null);
		show({ is: 'done' });
		expect(went).toEqual(['/']);
	});

	it('says what went wrong when the ask does not start, and its button works again', async () => {
		found.needsSetup = true;
		vi.spyOn(console, 'error').mockImplementation(() => {});
		ask.module.startAsk.mockRejectedValueOnce(new Error('no'));
		await open();
		button('Set up this device').click();
		await vi.waitFor(() => expect(errors()).toEqual(['Something went wrong. Try again.']));
		expect(button('Set up this device').disabled).toBe(false);
		starts();
		button('Set up this device').click();
		await vi.waitFor(() => expect(lines()).toEqual(STEP_2));
	});

	it('that is set up stays as it was', async () => {
		await open();
		expect(lines()).toEqual([
			'Add this device',
			'This device is already signed in.',
			'Open your notes'
		]);
		expect(sync.readKeys).toHaveBeenCalledOnce();
		expect(target!.querySelector('.stepno')).toBeNull();
	});
});
