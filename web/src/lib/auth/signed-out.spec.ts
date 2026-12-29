import { describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => {
	const map = new Map([['ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' })]]);
	vi.stubGlobal('localStorage', { getItem: (key: string) => map.get(key) ?? null });
	return map;
});

import { signedOutElsewhere, USER_KEY, WIPE_PENDING } from './session.svelte';

describe('signedOutElsewhere', () => {
	it('is true while a wipe is pending, and once the owner that the page loaded with is gone', () => {
		expect(signedOutElsewhere()).toBe(false);
		stored.set(WIPE_PENDING, '1');
		expect(signedOutElsewhere()).toBe(true);
		stored.delete(WIPE_PENDING);
		stored.delete(USER_KEY);
		expect(signedOutElsewhere()).toBe(true);
		stored.set(USER_KEY, JSON.stringify({ id: 'u-bob', handle: 'bob' }));
		expect(signedOutElsewhere()).toBe(true);
		stored.set(USER_KEY, JSON.stringify({ id: 'u-ada', handle: 'ada', display_name: 'Ada' }));
		expect(signedOutElsewhere()).toBe(false);
	});
});
