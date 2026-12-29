// The journeys/mobile, mobile/capture and mobile/note flows.

import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';

import { api, eventually, surface, unique, url, useBrowser } from './app';

useBrowser();

const phone = (path: string) => surface(path, { phone: true });

const holding = async (text: string) => (await api.list()).filter((n) => n.body.includes(text));

async function capture(page: Page, text: string) {
	const body = page.locator('textarea, .body .cm-content').first();
	await body.click();
	await page.keyboard.type(text);
}

describe('capture', () => {
	it('typing alone creates one note, and more typing updates it', async () => {
		const { page, errors } = await phone('/m');
		const w = unique('capture');
		await capture(page, w);
		await eventually(() => holding(w).then((ns) => ns.length)).toBe(1);
		const [first] = await holding(w);
		await page.keyboard.type(' more');
		await eventually(() => holding(`${w} more`).then((ns) => ns.map((n) => n.id))).toEqual([
			first!.id
		]);
		expect(errors).toEqual([]);
	});

	it('a draft is listed under its whole first line', async () => {
		const { page } = await phone('/m');
		const w = unique('hello there');
		await capture(page, w);
		await eventually(() => holding(w).then((ns) => ns.length)).toBe(1);
		await page.goto(`${url()}/m/notes`);
		await eventually(() => page.locator('.draft-label').allTextContents()).toContain(w);
	});

	it('the title drops [, ] and |, and says so', async () => {
		const { page } = await phone('/m');
		const title = page.locator('input.title');
		await title.click();
		await page.keyboard.type('a[b|c]');
		expect(await title.inputValue()).toBe('abc');
		await eventually(() => page.locator('body').innerText()).toContain(
			'brackets [] and | are not allowed in titles'
		);
	});

	it('survives a reload of the capture screen as the same note', async () => {
		const { page } = await phone('/m');
		const w = unique('reload');
		await capture(page, w);
		await eventually(() => holding(w).then((ns) => ns.length)).toBe(1);
		await page.reload();
		await eventually(() =>
			page
				.locator('textarea, .body .cm-content')
				.first()
				.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : el.textContent))
		).toContain(w);
		expect((await holding(w)).length).toBe(1);
	});

	it('shows a draft that the server has after the device lost its copy', async () => {
		const { page } = await phone('/m');
		const w = unique('lost');
		await capture(page, w);
		await eventually(() => holding(w).then((ns) => ns.length)).toBe(1);
		// A page outside the app doesn't run a teardown, so the draft keeps its id.
		await page.goto(`${url()}/robots.txt`);
		await page.evaluate(async () => {
			for (const { name } of await indexedDB.databases())
				await new Promise((done) => {
					const gone = indexedDB.deleteDatabase(name!);
					gone.onsuccess = gone.onerror = done;
				});
		});
		// The page must open the draft from the empty IndexedDB before the server's state arrives.
		await page.routeWebSocket(/\/sync\//, (ws) => {
			ws.connectToServer().onMessage((frame) => setTimeout(() => ws.send(frame), 1000));
		});
		await page.goto(`${url()}/m`);
		await eventually(() => page.locator('textarea').inputValue()).toContain(w);
		expect((await holding(w)).length).toBe(1);
	});

	it('the title and the body textarea refuse iOS corrections, and only the body capitalizes', async () => {
		const { page } = await phone('/m');
		for (const [sel, caps] of [
			['input.title', 'off'],
			['textarea', 'sentences']
		] as const) {
			const el = page.locator(sel);
			for (const [attr, want] of [
				['autocorrect', 'off'],
				['autocapitalize', caps],
				['spellcheck', 'false']
			])
				expect(await el.getAttribute(attr!)).toBe(want);
		}
	});
});

describe('rail', () => {
	it('carries home, search, new note, pinned and preferences', async () => {
		const { page } = await phone('/m/notes');
		await page.locator('nav.rail [aria-label="preferences"]').waitFor();
		const labels = await page
			.locator('nav.rail [aria-label]')
			.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
		expect(labels).toEqual(['home', 'search', 'new note', 'pinned queries', 'preferences']);
	});
});

describe('read view', () => {
	it('a tap on a block opens the editor there, and typing reaches the note', async () => {
		const note = await api.create(unique('read'), 'moss on the stone');
		const { page } = await phone(`/m/n/${note.id}`);
		await page.getByText('moss on the stone').tap({ timeout: 5000 });
		const editor = page.locator('.cm-content');
		await editor.waitFor();
		await page.keyboard.press('End');
		await page.keyboard.type('!');
		await eventually(() => api.get(note.id).then((n) => n.body)).toBe('moss on the stone!');
	});

	it('a tap on a box toggles the item and persists', async () => {
		const note = await api.create(unique('todo'), '- [ ] a\n- [x] b');
		const { page } = await phone(`/m/n/${note.id}`);
		await page.locator('.cb').first().tap();
		await eventually(() => api.get(note.id).then((n) => n.body)).toBe('- [x] a\n- [x] b');
		expect(await page.locator('.cm-content').count()).toBe(0);
	});
});
