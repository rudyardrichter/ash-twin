// The vim/editing flow.

import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';

import { api, eventually, keys, surface, unique, useBrowser } from './app';

useBrowser();

const note = (page: Page) => page.locator('.pane:not(.query)');

async function opened(body: string, synced = true) {
	const made = await api.create(unique('editing'), body);
	const s = await surface(`/n/${made.id}`);
	await note(s.page).locator('[data-stop]').first().waitFor();
	await eventually(() => s.page.locator('.blk-cur').count()).toBeGreaterThan(0);
	if (synced) await s.synced(made.id);
	return { ...s, body: () => api.get(made.id).then((n) => n.body) };
}

const mode = (page: Page) =>
	page
		.locator('.mode')
		.textContent({ timeout: 200 })
		.catch(() => 'READER');

async function insert(page: Page, key: string, text: string) {
	await keys(page, key);
	await page.locator('.cm-editor.cm-focused').waitFor();
	await page.keyboard.type(text);
	await keys(page, 'Escape', 'Escape');
	await eventually(() => mode(page)).toBe('READER');
}

describe('insert', () => {
	it('i lands past a list marker; Esc twice leaves; the text survives a reload', async () => {
		const { page, body, errors } = await opened('- moss\n- fern');
		await keys(page, 'i');
		await eventually(() => mode(page)).toBe('INSERT');
		await page.locator('.cm-editor.cm-focused').waitFor();
		await page.keyboard.type('x');
		await keys(page, 'Escape');
		await eventually(() => mode(page)).toBe('NORMAL');
		await keys(page, 'Escape');
		await eventually(() => mode(page)).toBe('READER');
		await eventually(body).toBe('- xmoss\n- fern');
		await page.reload();
		await eventually(() => note(page).locator('[data-stop]').first().textContent()).toContain(
			'xmoss'
		);
		expect(errors).toEqual([]);
	});

	it('A appends at the end of the block', async () => {
		const { page, body } = await opened('- moss\n- fern');
		await insert(page, 'A', 'y');
		await eventually(body).toBe('- mossy\n- fern');
	});
});

describe('open a line', () => {
	it('o on an open parent opens a sibling below its whole subtree', async () => {
		const { page, body } = await opened('- a\n  - a1\n- b');
		await insert(page, 'o', 'new');
		await eventually(body).toBe('- a\n  - a1\n- new\n- b');
	});

	it('O opens one above', async () => {
		const { page, body } = await opened('- a\n- b');
		await keys(page, 'j');
		await insert(page, 'O', 'new');
		await eventually(body).toBe('- a\n- new\n- b');
	});

	it('o on an ordered item opens the next ordinal and renumbers the run', async () => {
		const { page, body } = await opened('1. one\n2. two');
		await insert(page, 'o', 'x');
		await eventually(body).toBe('1. one\n2. x\n3. two');
	});
});

describe('delete and put', () => {
	it('dd renumbers, and one u takes back the cut and its renumber', async () => {
		const start = '1. a\n2. b\n3. c';
		const { page, body } = await opened(start);
		await keys(page, 'j', 'd', 'd');
		await eventually(body).toBe('1. a\n2. c');
		await keys(page, 'u');
		await eventually(body).toBe(start);
	});

	it('dd then P restores the body exactly', async () => {
		const start = '- a\n- b\n- c';
		const { page, body } = await opened(start);
		await keys(page, 'j', 'd', 'd');
		await eventually(body).toBe('- a\n- c');
		await keys(page, 'P');
		await eventually(body).toBe(start);
	});

	it('dd then P before the doc syncs restores the body exactly', async () => {
		const start = '- a\n- b\n- c';
		const { page, body } = await opened(start, false);
		await keys(page, 'j', 'd', 'd');
		await eventually(body).toBe('- a\n- c');
		await keys(page, 'P');
		await eventually(body).toBe(start);
	});

	it('2dd deletes two blocks as one undo', async () => {
		const start = '- a\n- b\n- c';
		const { page, body } = await opened(start);
		await keys(page, '2', 'd', 'd');
		await eventually(body).toBe('- c');
		await keys(page, 'u');
		await eventually(body).toBe(start);
	});

	it('deleting a list from between two paragraphs leaves one blank line', async () => {
		const { page, body } = await opened('first\n\n- a\n\nlast');
		await keys(page, 'j', 'd', 'd');
		await eventually(body).toBe('first\n\nlast');
	});
});

describe('undo', () => {
	it('Ctrl-r after a branch redoes the newer edit', async () => {
		const { page, body } = await opened('- a\n- b');
		await insert(page, 'A', '1');
		await eventually(body).toBe('- a1\n- b');
		await keys(page, 'u');
		await eventually(body).toBe('- a\n- b');
		await insert(page, 'A', '2');
		await eventually(body).toBe('- a2\n- b');
		await keys(page, 'u');
		await eventually(body).toBe('- a\n- b');
		await keys(page, 'Control+r');
		await eventually(body).toBe('- a2\n- b');
	});
});
