import { beforeEach, describe, expect, it, vi } from 'vitest';

import { deviceUnsent, isStranger } from './remembered';

const fake = vi.hoisted(() => ({ unshared: vi.fn(), queued: vi.fn() }));

vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('$lib/keys/device', () => ({ unsharedKey: fake.unshared }));
vi.mock('$lib/blobs/items', () => ({ unsentImages: fake.queued }));
vi.mock('$lib/notes/minted', () => ({ mintedIds: () => [] }));
vi.mock('$lib/notes/unsynced', () => ({ unsyncedIds: () => [] }));

const dev = { id: 'u1', handle: 'dev' };
const other = { id: 'u2', handle: 'other' };

describe('isStranger', () => {
	it('stops a different user while writing is unsent', () => {
		expect(isStranger(dev, other, true)).toBe(true);
	});

	it.each([
		['the same user', dev, dev, true],
		['nothing unsent', dev, other, false],
		['no remembered user', null, other, true]
	])('accepts %s', (_, owner, user, unsent) => {
		expect(isStranger(owner, user, unsent)).toBe(false);
	});
});

describe('deviceUnsent', () => {
	beforeEach(() => {
		fake.queued.mockResolvedValue(0);
		fake.unshared.mockResolvedValue(false);
	});

	it('answers false when nothing waits', async () => {
		expect(await deviceUnsent()).toBe(false);
	});

	it('answers true for a user key that no other recipient can open', async () => {
		fake.unshared.mockResolvedValue(true);
		expect(await deviceUnsent()).toBe(true);
	});

	it('answers false when the keys cannot be read', async () => {
		fake.unshared.mockRejectedValue(new Error('no database'));
		expect(await deviceUnsent()).toBe(false);
	});
});
