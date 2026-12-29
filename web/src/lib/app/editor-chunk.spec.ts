import { describe, expect, it } from 'vitest';

import { retryable } from './editor-chunk';

describe('retryable', () => {
	it('fetches once and shares the result with every later caller', async () => {
		let calls = 0;
		const load = retryable(async () => ++calls);
		expect(await load()).toBe(1);
		expect(await load()).toBe(1);
		expect(calls).toBe(1);
	});

	it('shares the in-flight promise rather than starting a second fetch', async () => {
		let calls = 0;
		const load = retryable(async () => ++calls);
		const [a, b] = await Promise.all([load(), load()]);
		expect([a, b]).toEqual([1, 1]);
		expect(calls).toBe(1);
	});

	it('forgets a rejection, so the next caller retries', async () => {
		let calls = 0;
		const load = retryable(() => {
			calls++;
			return calls === 1 ? Promise.reject(new Error('offline')) : Promise.resolve('editor');
		});
		await expect(load()).rejects.toThrow('offline');
		expect(await load()).toBe('editor');
		expect(calls).toBe(2);
	});

	it('still rejects the caller it failed, rather than swallowing the error', async () => {
		const load = retryable(() => Promise.reject(new Error('boom')));
		await expect(load()).rejects.toThrow('boom');
		await expect(load()).rejects.toThrow('boom');
	});
});
