import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '$lib/keys/state.svelte';

import { account, signOut, signOutAnyway } from './account.svelte';
import { AuthError } from './apert';

const fake = vi.hoisted(() => ({
	log: [] as string[],
	logout: vi.fn(),
	wipe: vi.fn(),
	word: vi.fn(),
	lastWayIn: vi.fn(),
	unshared: vi.fn(),
	undelivered: vi.fn()
}));

vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('$lib/keys/setup', () => ({ signOutWord: fake.word, lastWayIn: fake.lastWayIn }));
vi.mock('./auth', async (original) => ({
	...(await original<typeof import('./auth')>()),
	auth: { logout: fake.logout }
}));
vi.mock('./wipe', () => ({ wipeDevice: fake.wipe }));
vi.mock('./remembered', async (original) => ({
	...(await original<typeof import('./remembered')>()),
	unsharedKey: fake.unshared
}));
vi.mock('./session.svelte', async (original) => ({
	...(await original<typeof import('./session.svelte')>()),
	// The real one waits five seconds for writing that never arrives.
	flush: async (owed: () => Promise<boolean>) => !(await owed()),
	undelivered: fake.undelivered
}));

/** The wipe never ends, so the page doesn't go to /login. */
const never = new Promise<void>(() => {});

beforeEach(() => {
	fake.log = [];
	fake.word.mockImplementation(() => {
		fake.log.push('word');
		return Promise.resolve();
	});
	fake.logout.mockImplementation(() => {
		fake.log.push('logout');
		return Promise.resolve();
	});
	fake.wipe.mockImplementation(() => {
		fake.log.push('wipe');
		return never;
	});
	fake.lastWayIn.mockResolvedValue(false);
	fake.unshared.mockResolvedValue(false);
	fake.undelivered.mockResolvedValue(false);
	Object.assign(keys, { on: true, setUp: true });
	account.leaving = 'idle';
});

afterEach(() => {
	vi.resetAllMocks();
	Object.assign(keys, { on: false, setUp: false });
	account.leaving = 'idle';
	account.failed = null;
});

describe('"Sign out" on a device that is set up', () => {
	it("sends the device's signed word, then ends the session, then wipes", async () => {
		void signOutAnyway();
		await vi.waitFor(() => expect(fake.log).toEqual(['word', 'logout', 'wipe']));
	});

	it('with no network it does not sign out, and wipes nothing', async () => {
		fake.logout.mockRejectedValue(new AuthError(0, 'network', 'no network'));
		await expect(signOutAnyway()).rejects.toThrow();
		expect(fake.wipe).not.toHaveBeenCalled();
		expect(account.leaving).toBe('idle');
	});

	it('wipes when the signed word is not delivered and the logout is', async () => {
		fake.word.mockRejectedValue(new Error('no answer'));
		void signOutAnyway();
		await vi.waitFor(() => expect(fake.log).toEqual(['logout', 'wipe']));
	});

	it("doesn't send a word from a device that is not set up", async () => {
		keys.setUp = false;
		void signOutAnyway();
		await vi.waitFor(() => expect(fake.log).toEqual(['logout', 'wipe']));
	});

	it('asks first when only the recovery code is left, and goes on after the answer', async () => {
		fake.lastWayIn.mockResolvedValue(true);
		await signOut();
		expect(account.leaving).toBe('ask');
		expect(fake.log).toEqual([]);
		void signOut(true);
		await vi.waitFor(() => expect(fake.log).toEqual(['word', 'logout', 'wipe']));
	});

	it('does not ask a person with no key list', async () => {
		Object.assign(keys, { on: false, setUp: false });
		fake.lastWayIn.mockResolvedValue(true);
		void signOut();
		await vi.waitFor(() => expect(fake.log).toEqual(['logout', 'wipe']));
		expect(fake.lastWayIn).not.toHaveBeenCalled();
	});

	it('does not ask a person who has another way in', async () => {
		void signOut();
		await vi.waitFor(() => expect(fake.log).toEqual(['word', 'logout', 'wipe']));
	});

	it('warns when a key is one that no other recipient can open', async () => {
		fake.unshared.mockResolvedValue(true);
		await signOut();
		expect(account.leaving).toBe('warn');
		expect(fake.log).toEqual([]);
	});
});
