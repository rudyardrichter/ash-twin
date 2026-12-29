import { flushSync, mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it } from 'vitest';

import { color } from '$lib/app/color.svelte';
import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { USER_KEY } from '$lib/auth/remembered';
import { notes } from '$lib/notes/store.svelte';

import Help from '$lib/components/Help.svelte';
import '$lib/styles/fonts.css';
import '../../routes/layout.css';

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

/** 1280 by 800 less the browser's chrome, signed in so Replay tour counts. */
async function open(vim: 'on' | 'off', pane?: 'note' | 'query', before?: () => void) {
	await page.viewport(1280, 700);
	localStorage.setItem(USER_KEY, JSON.stringify({ id: 'u1', handle: 'ada' }));
	color.hue = 170;
	prefs.set('vim', vim);
	app.panes =
		pane === 'note'
			? [{ type: 'note', id: 'n1', cur: 0, closed: [] }]
			: pane === 'query'
				? [{ type: 'query', q: 'tag:work', cur: 0 }]
				: [];
	app.focus = 0;
	before?.();
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Help, { target });
	app.overlay = 'help';
	flushSync();
	return target.querySelector<HTMLElement>('.card')!;
}

/** The faces that the card uses. The system's font is wider on Linux. */
const FACES = ['400', '600'].flatMap((w) => [
	`${w} 13px "IBM Plex Sans"`,
	`${w} 13px "IBM Plex Mono"`
]);
const tabs = (card: HTMLElement) => [...card.querySelectorAll<HTMLButtonElement>('.topics button')];
const pressed = (card: HTMLElement) =>
	tabs(card)
		.filter((b) => b.getAttribute('aria-pressed') === 'true')
		.map((b) => b.textContent);
const press = () => new MouseEvent('mousedown', { bubbles: true, cancelable: true });
const keys = (card: HTMLElement) =>
	[...card.querySelectorAll('.row b')].map((b) => b.textContent!.trim());

afterEach(() => {
	window.removeEventListener('keydown', handleKeydown);
	if (app.mode !== 'reader') app.exitEditor(null);
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	app.overlay = null;
	app.panes = [];
	prefs.set('vim', 'off');
	color.hue = null;
	localStorage.removeItem(USER_KEY);
});

describe('the help card', () => {
	it('opens on the first topic with the search field focused', async () => {
		const card = await open('off', 'note');
		expect(tabs(card).map((b) => b.textContent)).toEqual([
			'start here',
			'writing',
			'links and tags',
			'finding notes',
			'sharing',
			'shortcuts'
		]);
		expect(pressed(card)).toEqual(['start here']);
		expect(keys(card)).toContain('Write a new note');
		expect(document.activeElement).toBe(card.querySelector('input'));
		expect(card.querySelector('.replay')!.textContent).toBe('Replay tour');
	});

	it('shows a picture of each button that it names', async () => {
		const card = await open('off', 'note');
		const row = [...card.querySelectorAll('.row')].find((r) =>
			r.textContent!.includes('Click the pencil')
		)!;
		const drawn = row.querySelector('.pic svg')!.getBoundingClientRect();
		expect(drawn.width).toBeGreaterThan(12);
		tabs(card)
			.find((b) => b.textContent === 'sharing')!
			.click();
		flushSync();
		expect(card.querySelectorAll('.pic svg.glyph')).toHaveLength(3);
	});

	it('opens on finding notes from a list, and on the first topic with no pane', async () => {
		let card = await open('off', 'query');
		expect(pressed(card)).toEqual(['finding notes']);
		expect(keys(card)).toContain('Find notes by tag');
		void unmount(mounted!);
		target!.remove();
		app.overlay = null;
		card = await open('off');
		expect(pressed(card)).toEqual(['start here']);
	});

	it('uses the vim topics with vim keys on', async () => {
		const card = await open('on', 'note');
		expect(tabs(card).map((b) => b.textContent)).toEqual([
			'start here',
			'moving around',
			'changing lines',
			'typing',
			'links and lists',
			'notes and tags',
			'searching',
			'sharing'
		]);
		expect(pressed(card)).toEqual(['moving around']);
		expect(keys(card)).toContain('gg / G / M');
	});

	it('changes topic on a tab click, and with ← → while the search is empty', async () => {
		const card = await open('off', 'note');
		tabs(card).at(-1)!.click();
		flushSync();
		expect(pressed(card)).toEqual(['shortcuts']);
		expect(document.activeElement).toBe(card.querySelector('input'));
		await userEvent.keyboard('{ArrowRight}');
		expect(pressed(card)).toEqual(['start here']);
		await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
		expect(pressed(card)).toEqual(['sharing']);
	});

	it('searches every topic as you type, and names the topic of each result', async () => {
		const card = await open('off', 'note');
		await userEvent.keyboard('tag');
		expect(pressed(card)).toEqual([]);
		const where = [...card.querySelectorAll('.where')].map((w) => w.textContent);
		expect(new Set(where)).toEqual(new Set(['links and tags', 'finding notes', 'sharing']));
		for (const m of card.querySelectorAll('mark')) expect(m.textContent!.toLowerCase()).toBe('tag');
		expect(card.querySelector('[role="status"]')!.textContent).toBe(`${where.length} results`);
		await userEvent.keyboard('{ArrowLeft}');
		expect(pressed(card)).toEqual([]);
	});

	it('says so when nothing matches', async () => {
		const card = await open('off');
		await userEvent.keyboard('teleport');
		expect(card.querySelector('.none')!.textContent).toContain('No help matches that.');
		expect(card.querySelectorAll('.row')).toHaveLength(0);
	});

	it('clears the search on the first Esc and closes on the second', async () => {
		const card = await open('off', 'note');
		await userEvent.keyboard('close');
		await userEvent.keyboard('{Escape}');
		expect(app.overlay).toBe('help');
		expect(card.querySelector('input')!.value).toBe('');
		expect(pressed(card)).toEqual(['start here']);
		await userEvent.keyboard('{Escape}');
		expect(app.overlay).toBeNull();
	});

	it('closes on ? in an empty search, and types it at the end of a question', async () => {
		const card = await open('off');
		await userEvent.keyboard('undo?');
		expect(app.overlay).toBe('help');
		expect(keys(card)).toContain('Undo a mistake');
		await userEvent.keyboard('{Escape}?');
		expect(app.overlay).toBeNull();
	});

	it('scrolls a long list with the keys, and starts each new list at its top', async () => {
		const card = await open('off');
		const top = () => card.querySelector('.rows')!.scrollTop;
		await page.viewport(1280, 400);
		await userEvent.keyboard('note{PageDown}');
		const paged = top();
		expect(paged).toBeGreaterThan(0);
		await userEvent.keyboard('{ArrowUp}');
		expect(top()).toBeLessThan(paged);
		await userEvent.keyboard('s');
		expect(top()).toBe(0);
	});

	it('stays open on a right press outside it', async () => {
		const card = await open('off');
		card.parentElement!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
		expect(app.overlay).toBe('help');
	});

	it('closes on its × and on a press outside it, not on a press inside', async () => {
		let card = await open('off');
		card.querySelector<HTMLElement>('.row')!.dispatchEvent(press());
		expect(app.overlay).toBe('help');
		card.parentElement!.dispatchEvent(press());
		expect(app.overlay).toBeNull();
		void unmount(mounted!);
		target!.remove();
		card = await open('off');
		card.querySelector<HTMLElement>('.close')!.click();
		expect(app.overlay).toBeNull();
	});

	it('keeps keys typed in the card from the app', async () => {
		window.addEventListener('keydown', handleKeydown);
		const card = await open('on', 'note');
		await userEvent.keyboard('x');
		tabs(card)[0]!.focus();
		await userEvent.keyboard('D');
		expect(app.panes).toHaveLength(1);
		// keys.ts closes the card on Esc; the card clears its filter first
		await userEvent.keyboard('{Escape}');
		expect(app.overlay).toBe('help');
		expect(card.querySelector('input')!.value).toBe('');
	});

	it.each([
		['off', '{Meta>}k{/Meta}'],
		['on', '{Meta>}k{/Meta}'],
		['on', '{Control>}f{/Control}']
	] as const)('hands over to the palette, vim %s, on %s', async (vim, chord) => {
		window.addEventListener('keydown', handleKeydown);
		await open(vim, 'note');
		await userEvent.keyboard(chord);
		expect(app.overlay).toBe('palette');
	});

	it('keeps Tab and ⇧Tab inside the card', async () => {
		const outside = document.createElement('button');
		document.body.append(outside);
		const card = await open('off', 'note');
		const input = card.querySelector('input')!;
		const stops = 2 + tabs(card).length + 1;
		for (let i = 0; i < stops; i++) {
			await userEvent.keyboard('{Tab}');
			expect(card.contains(document.activeElement)).toBe(true);
		}
		expect(document.activeElement).toBe(input);
		await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
		expect(document.activeElement).toBe(card.querySelector('.replay'));
		expect(card.getAttribute('aria-modal')).toBe('true');
		outside.remove();
	});

	it('keeps the search focused through a press on the text', async () => {
		const card = await open('off', 'note');
		const down = press();
		card.querySelector('.row')!.dispatchEvent(down);
		expect(down.defaultPrevented).toBe(true);
	});

	it('returns focus to the filter after ← → on a tab', async () => {
		const card = await open('off', 'note');
		tabs(card)[1]!.focus();
		await userEvent.keyboard('{ArrowRight}');
		expect(pressed(card)).toEqual(['writing']);
		expect(document.activeElement).toBe(card.querySelector('input'));
		await userEvent.keyboard('tag');
		expect(card.querySelector('input')!.value).toBe('tag');
	});

	it('opens on writing while a line is being edited', async () => {
		notes.all = [
			{
				id: 'n1',
				title: 'help fixture',
				body: 'one line',
				tags: [],
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z'
			}
		];
		const card = await open('off', 'note', () => {
			const p = app.panes[0];
			if (p?.type === 'note') app.editBlock(p, 0, 0);
			expect(app.mode).not.toBe('reader');
		});
		expect(pressed(card)).toEqual(['writing']);
	});

	it('fits a 1280 by 700 window in both keymaps, on every topic', async () => {
		for (const vim of ['off', 'on'] as const) {
			const card = await open(vim, 'note');
			await Promise.all(FACES.map((face) => document.fonts.load(face)));
			for (const face of FACES) expect(document.fonts.check(face), face).toBe(true);
			for (const b of tabs(card)) {
				b.click();
				flushSync();
				expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
				const rows = card.querySelector<HTMLElement>('.rows')!;
				expect(rows.scrollHeight, b.textContent!).toBeLessThanOrEqual(rows.clientHeight);
			}
			void unmount(mounted!);
			target!.remove();
			app.overlay = null;
		}
		mounted = null;
	});
});
