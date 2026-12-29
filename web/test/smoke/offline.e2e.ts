// No flow can walk a load with no network, because the flows' driver blocks
// service workers, and without one such a load has no notes.

import { describe, expect, it } from 'vitest';

import { api, eventually, surface, unique, useBrowser } from './app';

useBrowser();

describe('offline', () => {
	it("the phone's search finds a body word after a reload with no network", async () => {
		const word = `ebb${Date.now()}`;
		const note = await api.create(unique('offline'), `the tide is at ${word} today`);
		const { page, ctx, errors } = await surface('/m/notes', { phone: true, worker: true });
		// The service worker only stores the corpus for a page that it controls.
		await expect
			.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)), {
				timeout: 15_000,
				message: 'no service worker: this check requires the built app on a secure origin'
			})
			.toBe(true);
		await page.reload();
		await eventually(() =>
			page.evaluate(async () => Boolean(await (await caches.open('corpus')).match('/api/notes')))
		).toBe(true);

		await ctx.setOffline(true);
		await page.reload();
		await page.locator('nav.rail [aria-label="search"]').tap();
		await page.keyboard.type(word);

		const rows = page.locator('.list li');
		await eventually(() => rows.locator('.t').allTextContents()).toEqual([note.title]);
		expect(await rows.locator('.l2').textContent()).toContain(word);
		// Without the worker's file in the cache, the index builds on the main
		// thread and still finds the note, so only this log shows the defect.
		expect(errors.filter((e) => e.includes('word index'))).toEqual([]);
	});
});
