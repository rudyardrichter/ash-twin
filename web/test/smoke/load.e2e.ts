// The journeys/desktop and desktop/nav flows.

import { describe, expect, it } from 'vitest';

import { api, eventually, keys, surface, useBrowser } from './app';

useBrowser();

const RAIL = ['all', 'search', 'new note', 'pin query', 'report a problem', 'help', 'settings'];

const labels = (page: import('playwright').Page) =>
	page.locator('#nav button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')));

describe('load', () => {
	it('opens one query pane on everything, newest first, with no errors', async () => {
		const { page, errors } = await surface('/');
		const rows = page.locator('.pane.query .row');
		await eventually(() => rows.count()).toBeGreaterThan(3);
		expect(await page.locator('.pane').count()).toBe(1);
		const when = new Map((await api.list()).map((n) => [n.title, n.updated_at]));
		// a draft's row shows its label, not its stored title
		const shown = (await rows.locator('.t').allTextContents()).flatMap((t) => when.get(t) ?? []);
		expect(shown.length).toBeGreaterThan(3);
		expect(shown).toEqual([...shown].sort().reverse());
		expect(errors).toEqual([]);
	});
});

describe('rail', () => {
	it('is a 56px column of the nav buttons, in order', async () => {
		const { page } = await surface('/');
		const nav = page.locator('#nav.rail');
		await nav.waitFor();
		expect((await nav.boundingBox())?.width).toBe(56);
		expect(await labels(page)).toEqual(RAIL);
	});

	it('lays the panes in the rest of the window, the last ending at its right edge', async () => {
		const { page } = await surface('/');
		await page.locator('.pane.query .row').first().waitFor();
		const pane = (await page.locator('.pane').last().boundingBox())!;
		expect(pane.x).toBeGreaterThanOrEqual(56);
		expect(Math.round(pane.x + pane.width)).toBe(1440);
	});

	it("shows a hovered button's label beside it", async () => {
		const { page } = await surface('/');
		await page.hover('#nav button[aria-label="search"]');
		await expect
			.poll(() => page.locator('#nav .tip').textContent())
			.toMatch(/^search · (⌘|Ctrl\+)K$/);
	});
});

describe('strip', () => {
	it('is a 40px bar across the top, with no left column', async () => {
		const { page } = await surface('/', { nav: 'strip' });
		const nav = page.locator('#nav.strip');
		await nav.waitFor();
		const box = (await nav.boundingBox())!;
		expect(box.height).toBe(40);
		expect(box.width).toBe(1440);
		await page.locator('.pane.query .row').first().waitFor();
		const pane = (await page.locator('.pane').first().boundingBox())!;
		expect(pane.x).toBe(0);
		expect(pane.y).toBeGreaterThanOrEqual(40);
	});

	it('survives a reload, and the rail comes back with the setting', async () => {
		const { page } = await surface('/', { nav: 'strip' });
		await page.locator('#nav.strip').waitFor();
		await page.reload();
		await page.locator('#nav.strip').waitFor();
		await page.evaluate(() => localStorage.setItem('ashtwin-nav', 'rail'));
		await page.reload();
		await page.locator('#nav.rail').waitFor();
	});
});

describe('clicks', () => {
	it('search opens the palette, and a click outside closes it', async () => {
		const { page } = await surface('/');
		await page.click('#nav button[aria-label="search"]');
		const field = page.locator('input[aria-label="search or create"]');
		await field.waitFor();
		await page.mouse.click(900, 600);
		await field.waitFor({ state: 'detached' });
	});

	it('pin is disabled on everything, and pins and unpins a focused tag query', async () => {
		const tag = (await api.list()).flatMap((n) => n.tags)[0];
		expect(tag).toBeDefined();
		const { page } = await surface('/');
		await page.locator('.pane.query .row').first().waitFor();
		const pin = page.locator('#nav button[aria-label="pin query"]');
		expect(await pin.isDisabled()).toBe(true);
		await page.click('.pane.query button[aria-label="edit query"]');
		await page.fill('.pane.query input[aria-label="query"]', `tag:${tag}`);
		await keys(page, 'Enter');
		await eventually(() => pin.isDisabled()).toBe(false);
		await pin.click();
		const pinned = page.locator(`#nav button[aria-label^="tag:${tag}, "]`);
		await eventually(() => pinned.count()).toBe(1);
		await page.click('#nav button[aria-label="unpin query"]');
		await eventually(() => pinned.count()).toBe(0);
	});

	it('help opens help, and its filter field takes the focus', async () => {
		const { page } = await surface('/');
		await page.click('#nav button[aria-label="help"]');
		await eventually(() =>
			page.evaluate(() => document.activeElement?.getAttribute('placeholder'))
		).toBe('what do you want to do?');
	});
});

describe('vim on the nav', () => {
	it('` selects all, j walks to settings and stops, Esc leaves', async () => {
		const { page } = await surface('/');
		await page.locator('.pane.query .row').first().waitFor();
		const selected = () => page.locator('#nav button.sel').getAttribute('aria-label');
		await keys(page, '`');
		await eventually(selected).toBe('all');
		for (let i = 0; i < RAIL.length + 2; i++) await keys(page, 'j');
		await eventually(selected).toBe('settings');
		await keys(page, 'Escape');
		await eventually(() => page.locator('#nav button.sel').count()).toBe(0);
	});
});
