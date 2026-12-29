// Runs in the browser because it tests the browser's WebCrypto.

import { describe, expect, it } from 'vitest';

import { ANSWERS, selftest } from './selftest';

describe('the known-answer test of a device, in the browser', () => {
	it('answers true, and false when a known answer is changed', async () => {
		expect(await selftest()).toBe(true);
		expect(await selftest({ ...ANSWERS, keyId: '0000000000000000' })).toBe(false);
	});
});
