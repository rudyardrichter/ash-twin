import { afterEach, expect, it, vi } from 'vitest';

import { keys } from '$lib/keys/state.svelte';

import { admit } from './admit';

vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('./auth', () => ({
	auth: {},
	takeUse: () => ({ kind: 'login', id: 'cred-1', prf: new ArrayBuffer(32), userId: 'u1' })
}));
vi.mock('./account.svelte', () => ({ signOutFailed: () => {} }));
vi.mock('./remembered', () => ({
	remembered: () => null,
	remember: () => {},
	isStranger: () => false
}));
vi.mock('$lib/keys/device', () => ({ keysOwner: () => Promise.resolve(null) }));
vi.mock('$lib/keys/sync', () => ({ readKeys: () => Promise.resolve() }));
vi.mock('$lib/keys/setup', () => new Promise<never>(() => {}));

const user = { id: 'u1', handle: 'dev', display_name: 'Dev', created_at: 0, disabled_at: null };

afterEach(() => {
	vi.useRealTimers();
	Object.assign(keys, { on: false, setUp: false });
});

// Keep both people in one test. While the setup mock is pending, vitest gives a later
// import the real module, so a second test passes even when admit imports the setup.
it("admits a person who doesn't need setup while the setup chunk does not load", async () => {
	vi.useFakeTimers();
	for (const read of [
		{ on: false, setUp: false },
		{ on: true, setUp: true }
	]) {
		Object.assign(keys, read);
		expect(await admit(user, false)).toBeNull();
	}
});
