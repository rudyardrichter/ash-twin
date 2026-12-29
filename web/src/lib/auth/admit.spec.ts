import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '$lib/keys/state.svelte';

import { admit } from './admit';

const fake = vi.hoisted(() => ({
	encryption: true,
	owner: null as { id: string; handle: string } | null,
	takeUse: vi.fn(),
	logout: vi.fn(),
	remember: vi.fn(),
	readKeys: vi.fn(),
	setUpFromPasskey: vi.fn(),
	keysOwner: vi.fn(),
	forgetOwner: vi.fn()
}));

vi.mock('$lib/keys/state.svelte', async (original) => {
	const real = await original<typeof import('$lib/keys/state.svelte')>();
	return {
		...real,
		get ENCRYPTION() {
			return fake.encryption;
		}
	};
});
vi.mock('./auth', () => ({
	CREDENTIAL_KEY: 'ashtwin:credential',
	auth: { logout: fake.logout },
	takeUse: fake.takeUse
}));
vi.mock('./account.svelte', () => ({ signOutFailed: () => {} }));
vi.mock('./remembered', () => ({
	remembered: () => fake.owner,
	remember: fake.remember,
	isStranger: (owner: { id: string } | null, user: { id: string }, unsent: boolean) =>
		unsent && owner !== null && owner.id !== user.id
}));
vi.mock('$lib/keys/sync', () => ({ readKeys: fake.readKeys, forgetOwner: fake.forgetOwner }));
vi.mock('$lib/keys/setup', () => ({ setUpFromPasskey: fake.setUpFromPasskey }));
vi.mock('$lib/keys/device', () => ({ keysOwner: fake.keysOwner }));

const user = { id: 'u1', handle: 'dev', display_name: 'Dev', created_at: 0, disabled_at: null };
const ada = { id: 'u0', handle: 'ada' };
const output = new Uint8Array(32).fill(9).buffer;
const signedIn = { kind: 'login', id: 'cred-1', prf: output, userId: user.id };
const made = { publicKey: 'c3BraQ', alg: -7 };

beforeEach(() => {
	fake.encryption = true;
	fake.owner = null;
	fake.takeUse.mockReturnValue(signedIn);
	fake.logout.mockResolvedValue(undefined);
	fake.readKeys.mockResolvedValue(undefined);
	fake.setUpFromPasskey.mockResolvedValue({ step: 'done' });
	fake.keysOwner.mockResolvedValue(null);
	fake.forgetOwner.mockResolvedValue(undefined);
	Object.assign(keys, { on: true, setUp: false });
});

afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
	vi.unstubAllGlobals();
	Object.assign(keys, { on: false, setUp: false });
});

describe('admit', () => {
	it('reads the keys, and then sets the device up from the output of the sign-in', async () => {
		expect(await admit(user, false)).toBeNull();
		expect(fake.readKeys).toHaveBeenCalledOnce();
		expect(fake.setUpFromPasskey).toHaveBeenCalledOnce();
		expect([...(fake.setUpFromPasskey.mock.calls[0]![0] as Uint8Array)]).toEqual(Array(32).fill(9));
		expect(fake.readKeys.mock.invocationCallOrder[0]).toBeLessThan(
			fake.setUpFromPasskey.mock.invocationCallOrder[0]!
		);
	});

	it('sets up nothing on a device that the read finds set up', async () => {
		fake.readKeys.mockImplementation(() => {
			keys.setUp = true;
			return Promise.resolve();
		});
		await admit(user, false);
		expect(fake.setUpFromPasskey).not.toHaveBeenCalled();
	});

	it('sets up nothing for a person with no key list', async () => {
		keys.on = false;
		await admit(user, false);
		expect(fake.setUpFromPasskey).not.toHaveBeenCalled();
	});

	it.each([
		['a passkey that gave no output', { ...signedIn, prf: null }],
		['no use of a passkey', null]
	])('does nothing with %s', async (_, use) => {
		fake.takeUse.mockReturnValue(use);
		await admit(user, false);
		expect(fake.readKeys).not.toHaveBeenCalled();
	});

	it('waits at most 3 seconds, and a setup that fails does not fail the sign-in', async () => {
		vi.useFakeTimers();
		fake.setUpFromPasskey.mockReturnValue(new Promise(() => {}));
		let done = false;
		const admitted = admit(user, false).then((owner) => {
			done = true;
			return owner;
		});
		await vi.advanceTimersByTimeAsync(2900);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(200);
		expect(await admitted).toBeNull();

		fake.setUpFromPasskey.mockRejectedValue(new Error('no'));
		const again = admit(user, false);
		await vi.advanceTimersByTimeAsync(0);
		expect(await again).toBeNull();
	});

	it('a sign-in that it refuses takes the output and stores nothing', async () => {
		fake.owner = { id: 'someone-else', handle: 'other' };
		expect(await admit(user, true)).toEqual({ why: 'unsent', owner: fake.owner });
		expect(fake.logout).toHaveBeenCalledOnce();
		expect(fake.takeUse).toHaveBeenCalledOnce();
		expect(fake.remember).not.toHaveBeenCalled();
		expect(fake.readKeys).not.toHaveBeenCalled();
		expect(fake.setUpFromPasskey).not.toHaveBeenCalled();
	});

	it('takes the output and drops it while encryption is not turned on in the build', async () => {
		fake.encryption = false;
		await admit(user, false);
		expect(fake.takeUse).toHaveBeenCalledOnce();
		expect(fake.readKeys).not.toHaveBeenCalled();
		expect(fake.setUpFromPasskey).not.toHaveBeenCalled();
	});

	it('after an enroll, gives the new passkey to the caller with the key that the browser read, and tries no setup from it', async () => {
		fake.takeUse.mockReturnValue({ kind: 'enroll', id: 'cred-2', prf: output, made });
		const enrolled = vi.fn();
		expect(await admit(user, false, enrolled)).toBeNull();
		expect(enrolled).toHaveBeenCalledExactlyOnceWith({ id: 'cred-2', output, made });
		expect(fake.remember).toHaveBeenCalledOnce();
		expect(fake.readKeys).not.toHaveBeenCalled();
		expect(fake.setUpFromPasskey).not.toHaveBeenCalled();
	});

	it.each([
		[
			'an enroll that has no output and no key',
			{ kind: 'enroll', id: 'cred-2', prf: null, made: null },
			{ id: 'cred-2', output: null, made: null }
		],
		['no use of a passkey', null, { id: null, output: null, made: null }]
	])('gives %s', async (_, use, given) => {
		fake.takeUse.mockReturnValue(use);
		const enrolled = vi.fn();
		await admit(user, false, enrolled);
		expect(enrolled).toHaveBeenCalledExactlyOnceWith(given);
	});

	it('gives the caller no passkey of an enroll that it refuses, and none while encryption is not turned on in the build', async () => {
		const enrolled = vi.fn();
		fake.owner = { id: 'someone-else', handle: 'other' };
		expect(await admit(user, true, enrolled)).toEqual({ why: 'unsent', owner: fake.owner });
		fake.owner = null;
		fake.encryption = false;
		expect(await admit(user, false, enrolled)).toBeNull();
		expect(enrolled).not.toHaveBeenCalled();
		expect(fake.takeUse).toHaveBeenCalledTimes(2);
	});
});

describe('admit, on a device that has key records', () => {
	const kept = () => {
		expect(fake.forgetOwner).not.toHaveBeenCalled();
		expect(fake.remember).not.toHaveBeenCalled();
		expect(fake.logout).toHaveBeenCalledOnce();
		expect(fake.readKeys).not.toHaveBeenCalled();
	};

	it('admits their owner, and deletes nothing', async () => {
		fake.keysOwner.mockResolvedValue(user.id);
		expect(await admit(user, false)).toBeNull();
		expect(fake.forgetOwner).not.toHaveBeenCalled();
		expect(fake.remember).toHaveBeenCalledExactlyOnceWith(user);
		expect(fake.setUpFromPasskey).toHaveBeenCalledOnce();
	});

	it('deletes them for another person whose passkey has that person as its user, and then admits', async () => {
		fake.keysOwner.mockResolvedValue(ada.id);
		fake.owner = ada;
		expect(await admit(user, false)).toBeNull();
		expect(fake.forgetOwner).toHaveBeenCalledOnce();
		expect(fake.forgetOwner.mock.invocationCallOrder[0]).toBeLessThan(
			fake.remember.mock.invocationCallOrder[0]!
		);
		expect(fake.logout).not.toHaveBeenCalled();
	});

	it.each([
		['gave no user handle', { ...signedIn, userId: null }],
		['has the owner as its user', { ...signedIn, userId: ada.id }],
		['has a third person as its user', { ...signedIn, userId: 'u9' }],
		['was made by an enroll', { kind: 'enroll', id: 'cred-2', prf: output, made }]
	])(
		'keeps them, and ends the session, when the server names another user and the passkey %s',
		async (_, use) => {
			fake.keysOwner.mockResolvedValue(ada.id);
			fake.owner = ada;
			fake.takeUse.mockReturnValue(use);
			const enrolled = vi.fn();
			expect(await admit(user, false, enrolled)).toEqual({ why: 'keys', owner: ada });
			kept();
			expect(enrolled).not.toHaveBeenCalled();
		}
	);

	it('keeps them when no passkey was used', async () => {
		fake.keysOwner.mockResolvedValue(ada.id);
		fake.takeUse.mockReturnValue(null);
		expect(await admit(user, false)).toEqual({ why: 'keys', owner: null });
		kept();
	});

	it.each([
		['remembers nobody', null],
		['remembers a third person', { id: 'u9', handle: 'eve' }]
	])("doesn't give a handle of their owner when the device %s", async (_, owner) => {
		fake.keysOwner.mockResolvedValue(ada.id);
		fake.owner = owner;
		fake.takeUse.mockReturnValue({ ...signedIn, userId: null });
		expect(await admit(user, false)).toEqual({ why: 'keys', owner: null });
		kept();
	});

	it("says first that the device has another person's unsent writing", async () => {
		fake.keysOwner.mockResolvedValue(ada.id);
		fake.owner = ada;
		expect(await admit(user, true)).toEqual({ why: 'unsent', owner: ada });
		expect(fake.keysOwner).not.toHaveBeenCalled();
		kept();
	});

	// An unshared key counts as unsent, and the device can remember a person other than
	// the owner of its key records.
	it.each([
		['nobody', null],
		['the person who signs in', { id: user.id, handle: user.handle }]
	])(
		'keeps them while something is unsent, also for a passkey of the person that the server names, when the device remembers %s',
		async (_, owner) => {
			fake.keysOwner.mockResolvedValue(ada.id);
			fake.owner = owner;
			expect(await admit(user, true)).toEqual({ why: 'keys', owner: null });
			kept();
		}
	);

	it('ends the session when it cannot delete them', async () => {
		fake.keysOwner.mockResolvedValue(ada.id);
		fake.forgetOwner.mockRejectedValue(new Error('blocked'));
		expect(await admit(user, false)).toEqual({ why: 'keys', owner: null });
		expect(fake.remember).not.toHaveBeenCalled();
		expect(fake.logout).toHaveBeenCalledOnce();
	});

	it('admits, and deletes nothing, when it cannot read whose they are', async () => {
		fake.keysOwner.mockRejectedValue(new Error('blocked'));
		expect(await admit(user, false)).toBeNull();
		expect(fake.forgetOwner).not.toHaveBeenCalled();
		expect(fake.remember).toHaveBeenCalledOnce();
	});

	it('does not look for them while encryption is not turned on in the build', async () => {
		fake.encryption = false;
		fake.keysOwner.mockResolvedValue(ada.id);
		expect(await admit(user, false)).toBeNull();
		expect(fake.keysOwner).not.toHaveBeenCalled();
	});
});
