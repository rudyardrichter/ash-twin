// The journeys/sync and sync/live flows.

import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';

import { api, eventually, keys, surface, unique, useBrowser } from './app';

useBrowser();

const word = () => `zq${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

async function query(page: Page, q: string) {
	await page.locator('.pane.query .row').first().waitFor();
	await page.click('.pane.query button[aria-label="edit query"]');
	await page.fill('.pane.query input[aria-label="query"]', q);
	await keys(page, 'Enter');
}

const titles = (page: Page) => page.locator('.pane.query .row .t').allTextContents();

/** The ⌘K rows for notes, without the create and search rows, which repeat the query. */
async function palette(page: Page, q: string) {
	const field = page.locator('input[aria-label="search or create"]');
	if (!(await field.isVisible())) await keys(page, 'Meta+k');
	await field.fill(q);
	const rows = await page.locator('.results button.pr:not(:has(.create, .find))').allTextContents();
	return rows.map((r) => r.trim());
}

describe('a REST write reaches an open app', () => {
	it('a created note shows in the open query pane and in ⌘K, and a delete takes it out', async () => {
		const { page } = await surface('/');
		const w = word();
		await query(page, w);
		await eventually(() => page.locator('.pane.query .empty').count()).toBe(1);
		const title = unique('sync');
		const note = await api.create(title, `a body with ${w}`);
		await eventually(() => titles(page), 1500).toEqual([title]);
		await eventually(() => palette(page, title)).toContain(title);
		const renamed = unique('renamed');
		await api.put(note.id, { title: renamed });
		await eventually(() => palette(page, renamed)).toContain(renamed);
		await api.del(note.id);
		await eventually(() => palette(page, renamed)).not.toContain(renamed);
		await keys(page, 'Escape');
		await eventually(() => titles(page), 1500).toEqual([]);
	});

	it('a REST body edit repaints an open note in place', async () => {
		const note = await api.create(unique('sync'), '- moss\n- fern');
		const { page, synced } = await surface(`/n/${note.id}`);
		await page.locator('[data-stop]').first().waitFor();
		// before this, the initial sync could deliver the edit instead of a live push
		await synced(note.id);
		await keys(page, 'j');
		await api.put(note.id, { body: '- moss\n- fern\n- lichen' });
		await eventually(() => page.locator('.pane:not(.query)').innerText()).toContain('lichen');
		expect(await page.locator('.blk-cur').innerText()).toContain('fern');
	});
});

describe('two windows on one note', () => {
	it('an edit session in one shows in the other, both ways', async () => {
		const note = await api.create(unique('sync'), '- moss\n- fern');
		const a = await surface(`/n/${note.id}`);
		const b = await surface(`/n/${note.id}`);
		for (const s of [a, b]) {
			await s.page.locator('[data-stop]').first().waitFor();
			await s.synced(note.id);
		}
		await keys(a.page, 'A');
		await a.page.locator('.cm-editor.cm-focused').waitFor();
		await a.page.keyboard.type(' from a');
		await eventually(() => b.page.locator('.pane:not(.query)').innerText()).toContain(
			'moss from a'
		);
		await keys(a.page, 'Escape', 'Escape');
		await keys(b.page, 'j', 'A');
		await b.page.locator('.cm-editor.cm-focused').waitFor();
		await b.page.keyboard.type(' from b');
		await eventually(() => a.page.locator('.pane:not(.query)').innerText()).toContain(
			'fern from b'
		);
		await keys(b.page, 'Escape', 'Escape');
		await eventually(() => api.get(note.id).then((n) => n.body)).toBe(
			'- moss from a\n- fern from b'
		);
	});

	it('edits to different blocks in quick succession merge', async () => {
		const note = await api.create(unique('sync'), '- one\n- two\n- three');
		const a = await surface(`/n/${note.id}`);
		const b = await surface(`/n/${note.id}`);
		for (const s of [a, b]) {
			await s.page.locator('[data-stop]').first().waitFor();
			await s.synced(note.id);
		}
		await keys(b.page, 'j', 'j');
		await keys(a.page, 'A');
		await a.page.locator('.cm-editor.cm-focused').waitFor();
		await keys(b.page, 'A');
		await b.page.locator('.cm-editor.cm-focused').waitFor();
		await a.page.keyboard.type('AAAA');
		await b.page.keyboard.type('BBBB');
		await keys(a.page, 'Escape', 'Escape');
		await keys(b.page, 'Escape', 'Escape');
		const want = '- oneAAAA\n- two\n- threeBBBB';
		await eventually(() => api.get(note.id).then((n) => n.body)).toBe(want);
		const shown = (s: typeof a) => s.page.locator('.pane:not(.query)').innerText();
		for (const s of [a, b]) {
			await eventually(() => shown(s)).toMatch(/oneAAAA[\s\S]*threeBBBB/);
			await s.page.reload();
			await eventually(() => shown(s)).toMatch(/oneAAAA[\s\S]*threeBBBB/);
		}
	});
});
