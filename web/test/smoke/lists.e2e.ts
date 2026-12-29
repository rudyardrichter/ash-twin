// These tests use the app's defaults, Vim keys off and justified paragraphs.

import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';

import { api, eventually, keys, surface, unique, useBrowser } from './app';

useBrowser();

const note = (page: Page) => page.locator('.pane:not(.query)');
const items = (page: Page) => note(page).locator('.body li');

async function opened(body: string) {
	const made = await api.create(unique('lists'), body);
	const s = await surface(`/n/${made.id}`, { vim: false, justify: true });
	await note(s.page).locator('[data-stop]').first().waitFor();
	await s.synced(made.id);
	return { ...s, body: () => api.get(made.id).then((n) => n.body) };
}

async function clickEnd(page: Page, line: number) {
	const box = await note(page).locator(`.lt[data-line="${line}"] .ltx`).boundingBox();
	if (!box) throw new Error(`no item at line ${line}`);
	await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
}

async function clickBelow(page: Page) {
	const body = await note(page).locator('.body').boundingBox();
	const last = await items(page).last().boundingBox();
	if (!body || !last) throw new Error('no list to click below');
	await page.mouse.click(body.x + 20, last.y + last.height + 60);
}

const LIST = '- moss\n- fern';

describe('Enter at the end of the last item', () => {
	it('opens an empty item when the item ends in italics, and Backspace takes it back', async () => {
		const start = '- Tom Stoppard, *Arcadia*\n- George Saunders, *A Swim in a Pond in the Rain*';
		const { page, body } = await opened(start);
		await clickEnd(page, 1);
		await keys(page, 'Enter');
		await eventually(body).toBe(`${start}\n- `);
		await eventually(() =>
			note(page)
				.locator('.lt[data-line="1"] em')
				.textContent({ timeout: 200 })
				.catch(() => null)
		).toBe('A Swim in a Pond in the Rain');
		await keys(page, 'Backspace');
		await eventually(body).toBe(start);
	});

	it("then ⌘⇧8 or the bar's Bulleted list turns the empty item into a paragraph below the list, and back", async () => {
		const { page, body } = await opened(LIST);
		const bullets = page.getByRole('button', { name: 'Bulleted list' });
		await clickEnd(page, 1);
		await keys(page, 'Enter');
		await eventually(body).toBe(`${LIST}\n- `);
		await keys(page, 'Meta+Shift+Digit8');
		await eventually(body).toBe(LIST);
		await eventually(() => items(page).count()).toBe(2);
		await bullets.click();
		await eventually(body).toBe(`${LIST}\n\n- `);
		await bullets.click();
		await eventually(body).toBe(LIST);
		await page.keyboard.type('after');
		await keys(page, 'Escape');
		await eventually(body).toBe(`${LIST}\n\nafter`);
		expect(await items(page).count()).toBe(2);
	});
});

describe('a click below a list', () => {
	it('opens a block whose Backspace reaches an empty last item, and the next deletes it', async () => {
		const { page, body } = await opened(LIST);
		await clickEnd(page, 1);
		await keys(page, 'Enter');
		await eventually(body).toBe(`${LIST}\n- `);
		await clickBelow(page);
		await keys(page, 'Backspace');
		await items(page).last().locator('.blk .cm-editor.cm-focused').waitFor();
		await keys(page, 'Backspace');
		await eventually(body).toBe(LIST);
		expect(await items(page).count()).toBe(2);
	});

	it('opens a block that ⌘⇧8 makes a list item', async () => {
		const { page, body } = await opened(LIST);
		await clickBelow(page);
		await keys(page, 'Meta+Shift+Digit8');
		await page.keyboard.type('moss two');
		await keys(page, 'Escape');
		await eventually(body).toBe(`${LIST}\n\n- moss two`);
		await eventually(() => items(page).last().textContent()).toContain('moss two');
	});
});
