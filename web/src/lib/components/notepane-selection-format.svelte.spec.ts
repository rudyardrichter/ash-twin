import { flushSync, tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import { chordLabel } from '$lib/app/format';
import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { notes } from '$lib/notes/store.svelte';

import {
	MOD,
	body,
	host,
	NOTE,
	open,
	pane,
	pointOf,
	press,
	select,
	selected,
	useSelectionHarness
} from './notepane-selection-harness';

const chunk = vi.hoisted(() => {
	const c = {
		held: null as null | Promise<void>,
		land: () => {},
		hold() {
			c.held = new Promise<void>((resolve) => {
				c.land = () => {
					c.held = null;
					resolve();
				};
			});
		}
	};
	return c;
});

vi.mock('$lib/app/editor-chunk', async (importOriginal) => {
	const real = await importOriginal<typeof import('$lib/app/editor-chunk')>();
	return {
		...real,
		loadBlockEditor: () =>
			chunk.held ? chunk.held.then(() => real.loadBlockEditor()) : real.loadBlockEditor(),
		loadParaEditor: () =>
			chunk.held ? chunk.held.then(() => real.loadParaEditor()) : real.loadParaEditor()
	};
});

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		live: null,
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => false
}));

let was = app.viewport;
const bar = () => host.querySelector<HTMLElement>('.format-bar');
const button = (label: string) =>
	bar()!.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// before the harness's hooks, so it runs after the harness unmounts the stack
afterEach(() => app.setViewport(was.w, was.h));
useSelectionHarness();

interface Point {
	x: number;
	y: number;
}

const center = (el: Element): Point => {
	const r = el.getBoundingClientRect();
	return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
};

/** Where the mouse button came up at the end of the last drag. */
let up: Point = { x: 0, y: 0 };

/** The bar keeps the selection by preventing the mousedown. */
function tap(el: HTMLElement, at = center(el)) {
	const init = {
		bubbles: true,
		cancelable: true,
		pointerType: 'mouse',
		clientX: at.x,
		clientY: at.y
	};
	el.dispatchEvent(new PointerEvent('pointerdown', init));
	expect(el.dispatchEvent(new MouseEvent('mousedown', init))).toBe(false);
	el.dispatchEvent(new PointerEvent('pointerup', init));
	el.dispatchEvent(new MouseEvent('mouseup', init));
	el.click();
}

/** After the editor mounts and its title list opens. */
async function opened() {
	flushSync();
	await vi.waitUntil(() => host.querySelector('.blk .cm-content, .blk.kp'));
	await wait(150);
	flushSync();
}

const firstTitle = () =>
	document.querySelector(
		'.cm-tooltip-autocomplete li .cm-completionLabel, .link-complete [role="option"] .label'
	)?.textContent ?? null;

const bold = () => press('b', MOD);

async function drag(a: string, b = a) {
	const at = pointOf(a, false)[0].parentElement!;
	up = center(at);
	const init = { bubbles: true, pointerType: 'mouse', clientX: up.x, clientY: up.y };
	at.dispatchEvent(new PointerEvent('pointerdown', init));
	select(a, b);
	await frames();
	flushSync();
	expect(bar()).toBeNull();
	at.dispatchEvent(new PointerEvent('pointerup', init));
	await frames();
	flushSync();
	for (const an of document.getAnimations()) an.finish();
}

beforeEach(() => {
	was = app.viewport;
	app.setViewport(1440, 900);
	prefs.set('formatBar', 'on');
	host.style.cssText = 'position:fixed;inset:0;display:flex;width:700px';
});

describe('a mark chord', () => {
	it("marks the text of one block, keeps it selected, and doesn't open an editor", async () => {
		open('the north shelf at low tide');
		select('north');
		expect(bold().defaultPrevented).toBe(true);
		expect(body()).toBe('the **north** shelf at low tide');
		expect(app.mode).toBe('reader');
		await tick();
		expect(selected()).toBe('north');
	});

	it('marks all of the text across blocks when some of it is not bold', async () => {
		open('one two\n\nthree\n\nfour five');
		select('two', 'four');
		bold();
		expect(body()).toBe('one **two**\n\n**three**\n\n**four** five');
		await tick();
		expect(selected()).toMatch(/^two\s+three\s+four$/);
	});

	it('takes the mark off all of it when all of the text is bold', async () => {
		open('**one two**\n\n**three**\n\n**four** five');
		select('two', 'four');
		bold();
		expect(body()).toBe('**one** two\n\nthree\n\nfour five');
		await tick();
		expect(selected()).toMatch(/^two\s+three\s+four$/);
	});

	it('leaves a code block as it is', () => {
		const code = '```\ncode line\n```';
		open(`one two\n\n${code}\n\nthree`);
		select('two', 'three');
		bold();
		expect(body()).toBe(`one **two**\n\n${code}\n\n**three**`);
	});

	it('makes the whole link bold for a selection that ends inside it', () => {
		open('see [[Old pier]] now');
		select('see', 'Old');
		bold();
		expect(body()).toBe('**see [[Old pier]]** now');
	});

	it('makes the whole code span italic for a selection that ends inside it', () => {
		open('run `make all` now');
		select('run', 'make');
		press('i', MOD);
		expect(body()).toBe('_run `make all`_ now');
	});

	it('restores the text and the selection with one undo', async () => {
		open('one two\n\nthree');
		select('two', 'three');
		bold();
		expect(body()).toBe('one **two**\n\n**three**');
		press('z', MOD);
		expect(body()).toBe('one two\n\nthree');
		expect(app.mode).toBe('reader');
		await tick();
		expect(selected()).toMatch(/^two\s+three$/);
	});

	it('leaves Cmd+K to the palette', () => {
		open('one two');
		select('two');
		press('k', { metaKey: true });
		expect(app.overlay).toBe('palette');
		expect(body()).toBe('one two');
		app.overlay = null;
	});

	it('changes nothing with Vim keys on', () => {
		prefs.set('vim', 'on');
		open('one two');
		select('two');
		bold();
		expect(body()).toBe('one two');
	});
});

describe('a kind chord', () => {
	const list = () => press('8', { ...MOD, shiftKey: true, code: 'Digit8' });

	it('makes paragraphs one list, and the list paragraphs again', async () => {
		open('one\n\ntwo\n\nthree');
		select('one', 'three');
		list();
		expect(body()).toBe('- one\n- two\n- three');
		expect(app.mode).toBe('reader');
		await tick();
		expect(selected()).toMatch(/^one\s+two\s+three$/);
		list();
		expect(body()).toBe('one\n\ntwo\n\nthree');
	});

	it('gives every selected block the kind when some lack it', () => {
		open('# one\n\ntwo\n\n- three');
		select('one', 'three');
		press('2', { ...MOD, altKey: true, code: 'Digit2' });
		expect(body()).toBe('## one\n\n## two\n\n## three');
	});

	it('restores the kinds with one undo', async () => {
		open('one\n\ntwo');
		select('one', 'two');
		list();
		press('z', MOD);
		expect(body()).toBe('one\n\ntwo');
		await tick();
		expect(selected()).toMatch(/^one\s+two$/);
	});
});

describe('the format bar on a selection', () => {
	it('shows when the button comes up, not during the drag, and shows the marks and the kind', async () => {
		open('**north shelf** at\n\n**low** tide', { stack: true });
		await drag('north', 'shelf');
		expect(bar()).not.toBeNull();
		expect(bar()!.closest('.pane')).not.toBeNull();
		expect(button('Bold').getAttribute('aria-pressed')).toBe('true');
		expect(button('Italic').getAttribute('aria-pressed')).toBe('false');
		expect(button('Paragraph').getAttribute('aria-pressed')).toBe('true');
		select('shelf', 'tide');
		await frames();
		flushSync();
		expect(button('Bold').getAttribute('aria-pressed')).toBe('false');
	});

	it("doesn't show a kind pressed for blocks of two kinds", async () => {
		open('# head\n\nplain', { stack: true });
		await drag('head', 'plain');
		expect(button('Heading 1').getAttribute('aria-pressed')).toBe('false');
		expect(button('Paragraph').getAttribute('aria-pressed')).toBe('false');
		expect(button('Heading 1').disabled).toBe(false);
	});

	it('drops a press in its first 500 ms at the place where the button came up', async () => {
		open('one two\n\nthree', { stack: true });
		await drag('two', 'three');
		tap(button('Bold'), { x: up.x + 5, y: up.y - 5 });
		flushSync();
		expect(body()).toBe('one two\n\nthree');
		expect(selected()).toMatch(/^two\s+three$/);
		expect(bar()).not.toBeNull();
		await wait(500);
		tap(button('Bold'), up);
		flushSync();
		expect(body()).toBe('one **two**\n\n**three**');
	});

	it('takes a fast press after the pointer moved, and keeps the selection through it', async () => {
		open('one two\n\nthree', { stack: true });
		await drag('two', 'three');
		tap(button('Bold'));
		flushSync();
		expect(body()).toBe('one **two**\n\n**three**');
		expect(app.mode).toBe('reader');
		await frames();
		flushSync();
		expect(selected()).toMatch(/^two\s+three$/);
		expect(button('Bold').getAttribute('aria-pressed')).toBe('true');
	});

	it('names no keys in the Link tooltip, which the bar of an open block names', async () => {
		open('one two\n\nthree', { stack: true });
		await drag('two');
		const tip = () => button('Link to a note').dataset.tip ?? '';
		expect(tip()).toBe('Link to a note');
		app.editBlock(pane(), 0, 2);
		flushSync();
		expect(tip()).toContain(chordLabel({ key: 'k' }));
	});

	it('gives the selected blocks a kind from a kind button', async () => {
		open('one\n\ntwo', { stack: true });
		await drag('one', 'two');
		tap(button('To-do'));
		flushSync();
		expect(body()).toBe('- [ ] one\n- [ ] two');
	});

	for (const justify of ['off', 'kp'] as const) {
		it(`makes the link from the Link button, with justify ${justify}`, async () => {
			prefs.set('justify', justify);
			open('see the north pier', { stack: true });
			await drag('pier');
			tap(button('Link to a note'));
			await opened();
			expect(app.mode).toBe('insert');
			expect(app.insert?.buffer?.()).toBe('see the north [[|pier]]');
			expect(firstTitle()).not.toBeNull();
		});

		it(`puts keys typed while the editor loads in the title, with justify ${justify}`, async () => {
			prefs.set('justify', justify);
			open('see the north pier', { stack: true });
			const more = (id: string, title: string) => ({ ...NOTE, id, title, body: title });
			notes.all = [...notes.all, more('n2', 'Old pier'), more('n3', 'Bay')];
			flushSync();
			await drag('pier');
			chunk.hold();
			tap(button('Link to a note'));
			flushSync();
			await userEvent.keyboard('Old');
			chunk.land();
			await opened();
			expect(app.insert?.buffer?.()).toBe('see the north [[Old|pier]]');
			expect(firstTitle()).toBe('Old pier');
		});
	}

	for (const justify of ['off', 'kp'] as const) {
		it(`opens a web link from its button and its chord, with justify ${justify}`, async () => {
			prefs.set('justify', justify);
			for (const run of [
				() => tap(button('Link to a web page')),
				// a Mac reports a lowercase key while Cmd is down
				() => press('k', { ...MOD, shiftKey: true }),
				() => press('K', { ...MOD, shiftKey: true })
			]) {
				open('see the north pier', { stack: true });
				await drag('pier');
				run();
				await opened();
				expect(app.insert?.buffer?.()).toBe('see the north [pier](https://)');
				expect(firstTitle()).toBeNull();
				app.exitEditor(null);
				flushSync();
			}
		});
	}

	it('changes nothing from the Link button for a selection across blocks', async () => {
		open('one two\n\nthree', { stack: true });
		await drag('two', 'three');
		tap(button('Link to a note'));
		flushSync();
		expect(body()).toBe('one two\n\nthree');
		expect(app.mode).toBe('reader');
	});

	it('does not show with the format bar setting off, and the chords still work', async () => {
		prefs.set('formatBar', 'off');
		open('one two', { stack: true });
		await drag('two');
		expect(bar()).toBeNull();
		bold();
		expect(body()).toBe('one **two**');
	});

	it('does not show with Vim keys on', async () => {
		prefs.set('vim', 'on');
		open('one two', { stack: true });
		await drag('two');
		expect(bar()).toBeNull();
	});
});
