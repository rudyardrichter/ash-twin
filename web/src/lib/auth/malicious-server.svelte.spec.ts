import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { askedDb, KEYS_DB, keysOwner } from '$lib/keys/device';
import { turnOn } from '$lib/keys/setup';
import { chain } from '$lib/keys/sync';
import { FakePasskey, prompts } from '$lib/keys/testing/fake-passkey';
import { FakeServer } from '$lib/keys/testing/fake-server';

import { Account } from './account.svelte';
import { admit } from './admit';
import type { CredentialUse, User } from './apert';
import type { Known } from './remembered';

const me = vi.hoisted(() => vi.fn());
const used = vi.hoisted(() => ({ next: null as CredentialUse | null }));
const device = vi.hoisted(() => ({ remembers: null as Known | null }));
// Spec files running in parallel share localStorage, and a page load doesn't replace
// the user that another file left there.
vi.mock('./remembered', async (original) => ({
	...(await original<typeof import('./remembered')>()),
	remember: ({ id, handle, display_name }: Known) => {
		device.remembers = { id, handle, display_name };
	},
	remembered: () => device.remembers
}));
vi.mock('./auth', async (original) => ({
	...(await original<typeof import('./auth')>()),
	auth: {
		me,
		logout: () => Promise.resolve(),
		sessions: {
			list: () =>
				Promise.resolve([
					{ id: 'session-a', label: 'Chrome', current: true, created_at: 0, last_seen_at: 0 }
				])
		},
		passkeys: { list: () => Promise.resolve([]) }
	},
	takeUse: () => used.next
}));
vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true,
	KEYS_DB: 'ashtwin:keys:malicious-server'
}));

const ada: User = {
	id: 'user-1',
	handle: 'ada',
	display_name: 'Ada',
	created_at: 0,
	disabled_at: null
};

const settle = () => new Promise((r) => setTimeout(r, 0));

let server: FakeServer;
let uninstall: () => void;

async function pageLoadAs(user: User): Promise<void> {
	me.mockResolvedValueOnce({ user });
	new Account().load();
	await settle();
}

beforeEach(async () => {
	server = new FakeServer();
	uninstall = server.install();
	const passkey = await FakePasskey.make('passkey-1', true);
	server.passkeys = [passkey.entry];
	localStorage.setItem('ashtwin:credential', passkey.id);
	vi.spyOn(navigator.credentials, 'get').mockImplementation(prompts(passkey));
});

afterEach(async () => {
	(await chain())?.stop();
	uninstall();
	vi.restoreAllMocks();
	for (const name of [KEYS_DB, askedDb()]) indexedDB.deleteDatabase(name);
	localStorage.removeItem('ashtwin:credential');
	device.remembers = null;
	// With no user, `chain` drops the one that it had open.
	await chain();
});

describe('who the server says the session is', () => {
	test('a device keeps its keys, and that encryption is on, when the server names another user for its session', async () => {
		await pageLoadAs(ada);
		const c = await chain();
		const shown = await turnOn(Promise.resolve(c));
		expect(await shown!.save()).toEqual({ step: 'done' });
		expect(c!.on).toBe(true);
		expect(c!.device).not.toBeNull();

		await pageLoadAs({ ...ada, id: 'user-2' });
		await chain();
		await pageLoadAs(ada);
		const again = await chain();
		expect(again?.user).toBe(ada.id);
		expect(again?.on).toBe(true);
	});

	test('a device with nothing remembered keeps its keys when the server names another user', async () => {
		await pageLoadAs(ada);
		const c = await chain();
		const shown = await turnOn(Promise.resolve(c));
		expect(await shown!.save()).toEqual({ step: 'done' });
		const made = c!.device!.id;

		device.remembers = null;
		await pageLoadAs({ ...ada, id: 'user-2' });
		const again = await chain();
		expect(again?.user).toBe(ada.id);
		expect(again?.on).toBe(true);
		expect(again?.device?.id).toBe(made);
	});
});

describe('who the server says signed in', () => {
	const bob: User = { ...ada, id: 'user-2', handle: 'bob', display_name: 'Bob' };
	const owner = { id: ada.id, handle: ada.handle, display_name: ada.display_name };
	const login = (userId: string | null): CredentialUse => ({
		kind: 'login',
		id: 'cred',
		prf: null,
		userId
	});

	/** Ada's device, set up. Its session then ended with no sign-out. */
	async function adasDevice(): Promise<string> {
		await pageLoadAs(ada);
		const c = await chain();
		const shown = await turnOn(Promise.resolve(c));
		expect(await shown!.save()).toEqual({ step: 'done' });
		return c!.device!.id;
	}

	test.each<[string, CredentialUse | null]>([
		['gave no user handle', login(null)],
		['has ada as its user', login(ada.id)],
		['was made by an enroll', { kind: 'enroll', id: 'cred', prf: null, made: null }]
	])(
		'a device keeps its keys when the server names another user at a sign-in, and the passkey %s',
		async (_, gave) => {
			const made = await adasDevice();
			used.next = gave;
			expect(await admit(bob, false)).toEqual({ why: 'keys', owner });
			const c = await chain();
			expect(c?.user).toBe(ada.id);
			expect(c?.on).toBe(true);
			expect(c?.device?.id).toBe(made);
			expect(await c?.db.userKeys()).toHaveLength(1);

			used.next = login(ada.id);
			expect(await admit(ada, false)).toBeNull();
			expect((await chain())?.device?.id).toBe(made);
		}
	);

	test("a device deletes the owner's keys at a sign-in by another person, whose passkey has that person as its user", async () => {
		await adasDevice();
		used.next = login(bob.id);
		expect(await admit(bob, false)).toBeNull();
		expect(await keysOwner()).toBeNull();
		const c = await chain();
		expect(c?.user).toBe(bob.id);
		expect(c?.on).toBe(false);
		expect(c?.device).toBeNull();
		expect(await c?.db.userKeys()).toEqual([]);
	});
});
