import { EditorView } from '@codemirror/view';
import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { isMac } from '$lib/dom';

import {
	MOD,
	MOD_KEY,
	body,
	editorEl,
	host,
	open,
	pane,
	press,
	select,
	selected,
	settled,
	useSelectionHarness
} from './notepane-selection-harness';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		live: null,
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => false,
	docEmpty: () => true,
	typingHere: () => null,
	writeTyping: () => true,
	commitTitle: () => true,
	noteHistory: () => null,
	flushStore: () => {},
	spliceBody: () => false
}));

const TEXT = 'alpha beta gamma\n\nsecond line\n\nthird block';
const MID = TEXT.indexOf('second');

useSelectionHarness();

async function edit(line: number, at: number) {
	app.editBlock(pane(), line, at);
	await settled();
	expect(app.mode).toBe('insert');
}

function selectIn(anchor: number, head: number) {
	const cm = EditorView.findFromDOM(host);
	if (cm) {
		cm.dispatch({ selection: { anchor: MID + anchor, head: MID + head } });
		return;
	}
	const point = (p: number): [Node, number] => {
		const walk = document.createTreeWalker(editorEl()!, NodeFilter.SHOW_TEXT);
		let left = p;
		for (let n = walk.nextNode(); n; n = walk.nextNode()) {
			const t = n as Text;
			if (left <= t.length) return [t, left];
			left -= t.length;
		}
		throw new Error(`no offset ${p}`);
	};
	document.getSelection()!.setBaseAndExtent(...point(anchor), ...point(head));
}

function end(which: 'anchor' | 'focus'): [string, number] {
	const sel = document.getSelection()!;
	const node = which === 'anchor' ? sel.anchorNode! : sel.focusNode!;
	const off = which === 'anchor' ? sel.anchorOffset : sel.focusOffset;
	const stop = (node instanceof Element ? node : node.parentElement)!.closest('[data-stop]')!;
	const r = document.createRange();
	r.setStart(stop, 0);
	r.setEnd(node, off);
	return [stop.textContent.trim(), r.toString().length];
}

async function keys(text: string) {
	await userEvent.keyboard(text);
	await settled();
}

interface Spot {
	el: HTMLElement;
	clientX: number;
	clientY: number;
}

function spot(word: string, n: number, inBlock = false): Spot {
	const walk = document.createTreeWalker(host.querySelector('.body')!, NodeFilter.SHOW_TEXT);
	for (let t = walk.nextNode() as Text | null; t; t = walk.nextNode() as Text | null) {
		const i = t.data.indexOf(word);
		const el = t.parentElement!;
		if (i < 0 || el.closest('.kp-probe, .tagrow') || (el.closest('.blk') !== null) !== inBlock)
			continue;
		const r = document.createRange();
		r.setStart(t, i + n - 1);
		r.setEnd(t, i + n);
		const box = r.getBoundingClientRect();
		return { el, clientX: box.right - 1, clientY: box.top + box.height / 2 };
	}
	throw new Error(`no "${word}"`);
}

async function shiftPress(word: string, n: number) {
	const { el, ...init } = spot(word, n);
	const e = new MouseEvent('mousedown', {
		bubbles: true,
		cancelable: true,
		shiftKey: true,
		...init
	});
	el.dispatchEvent(e);
	await settled();
	return e;
}

async function drag(from: Spot, to: Spot) {
	const within = ({ el, clientX, clientY }: Spot) => {
		const r = el.getBoundingClientRect();
		return { x: clientX - r.left - el.clientLeft, y: clientY - r.top - el.clientTop };
	};
	await userEvent.dragAndDrop(from.el, to.el, {
		sourcePosition: within(from),
		targetPosition: within(to),
		steps: 8
	});
	await settled();
}

function pressIn(word: string, n: number) {
	const { el, ...init } = spot(word, n, true);
	el.dispatchEvent(
		new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', ...init })
	);
	return async ({ clientX, clientY }: Pick<Spot, 'clientX' | 'clientY'>, buttons = 1) => {
		window.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY, buttons }));
		await settled();
	};
}

beforeEach(() => {
	host.className = 'pane focused';
	window.addEventListener('keydown', handleKeydown);
});

afterEach(() => window.removeEventListener('keydown', handleKeydown));

for (const justify of ['kp', 'off'] as const)
	describe(`leaving ${justify === 'kp' ? 'the paragraph editor' : 'the block editor'}`, () => {
		beforeEach(() => prefs.set('justify', justify));

		it('selects the block, then the whole note, for two Cmd+A', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			await keys(`{${MOD_KEY}>}a{/${MOD_KEY}}`);
			expect(app.mode).toBe('insert');
			expect(selected()).toBe('second line');
			await keys(`{${MOD_KEY}>}a{/${MOD_KEY}}`);
			expect(app.mode).toBe('reader');
			expect(editorEl()).toBeNull();
			expect(selected()).toContain('alpha');
			expect(selected()).toContain('third block');
			await keys('{Backspace}');
			expect(body()).toBe('');
			app.commitEditor();
			flushSync();
			press('z', MOD);
			expect(body()).toBe(TEXT);
		});

		it('selects the whole note for Cmd+A in an empty block, which goes', async () => {
			open('alpha\n\nbeta');
			app.appendBlock(pane());
			await settled();
			expect(app.mode).toBe('insert');
			await keys(`{${MOD_KEY}>}a{/${MOD_KEY}}`);
			expect(app.mode).toBe('reader');
			expect(body()).toBe('alpha\n\nbeta');
			expect(selected()).toContain('alpha');
			expect(selected()).toContain('beta');
		});

		it('goes on into the block below for Shift+Down on the last line, keeping the column', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			await keys('{Shift>}{ArrowDown}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 3]);
			const [stop, at] = end('focus');
			expect(stop).toBe('third block');
			expect(at).toBeGreaterThanOrEqual(2);
			expect(at).toBeLessThanOrEqual(4);
			press('x');
			expect(body()).toMatch(/^alpha beta gamma\n\nsecx\w* block$/);
		});

		it('goes on into the block above for Shift+Up on the first line', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			await keys('{Shift>}{ArrowUp}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 3]);
			expect(end('focus')[0]).toBe('alpha beta gamma');
		});

		it('goes on into the next block for Shift+Right at the end, from a caret', async () => {
			open(TEXT);
			await edit(2, MID + 'second line'.length);
			await keys('{Shift>}{ArrowRight}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 11]);
			expect(end('focus')).toEqual(['third block', 0]);
		});

		it('goes on into the block above for Shift+Left at the start, from a caret', async () => {
			open(TEXT);
			await edit(2, MID);
			await keys('{Shift>}{ArrowLeft}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 0]);
			expect(end('focus')).toEqual(['alpha beta gamma', 16]);
		});

		it('keeps the fixed end of a forward selection, and a typed character replaces it', async () => {
			open(TEXT);
			await edit(2, MID);
			selectIn(3, 'second line'.length);
			await keys('{Shift>}{ArrowRight}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 3]);
			expect(end('focus')).toEqual(['third block', 0]);
			press('x');
			expect(body()).toBe('alpha beta gamma\n\nsecx\n\nthird block');
		});

		it('keeps the fixed end of a backward selection', async () => {
			open(TEXT);
			await edit(2, MID);
			selectIn(6, 0);
			await keys('{Shift>}{ArrowLeft}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 6]);
			expect(end('focus')).toEqual(['alpha beta gamma', 16]);
			press('Backspace');
			expect(body()).toBe('alpha beta gamma\n\n line\n\nthird block');
		});

		it('keeps a backward selection that leaves upward', async () => {
			open(TEXT);
			await edit(2, MID);
			selectIn(6, 2);
			await keys('{Shift>}{ArrowUp}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 6]);
			expect(end('focus')[0]).toBe('alpha beta gamma');
		});

		it('commits the text typed before the leave', async () => {
			open(TEXT);
			await edit(2, MID + 'second line'.length);
			await keys('!!');
			await keys('{Shift>}{ArrowDown}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(body()).toBe('alpha beta gamma\n\nsecond line!!\n\nthird block');
			expect(end('anchor')).toEqual(['second line!!', 13]);
			expect(end('focus')[0]).toBe('third block');
		});

		it('closes an empty block for Shift+arrow and selects nothing', async () => {
			open('alpha\n\nbeta');
			app.appendBlock(pane());
			await settled();
			await keys('{Shift>}{ArrowUp}{/Shift}');
			expect(app.mode).toBe('reader');
			expect(body()).toBe('alpha\n\nbeta');
			expect(selected()).toBe('');
		});

		it('selects from the caret to a Shift press below', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			const e = await shiftPress('third', 3);
			expect(e.defaultPrevented).toBe(true);
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 3]);
			expect(end('focus')).toEqual(['third block', 3]);
			press('x');
			expect(body()).toBe('alpha beta gamma\n\nsecxrd block');
		});

		it('selects to a real click with Shift, which the browser does not extend', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			const p = [...host.querySelectorAll<HTMLElement>('[data-stop]')].find((el) =>
				el.textContent.includes('third')
			)!;
			await userEvent.click(p, { position: { x: 1, y: p.offsetHeight / 2 }, modifiers: ['Shift'] });
			await settled();
			expect(app.mode).toBe('reader');
			expect(end('anchor')).toEqual(['second line', 3]);
			expect(end('focus')).toEqual(['third block', 0]);
		});

		it('selects from the fixed end of a selection to a Shift press above', async () => {
			open(TEXT);
			await edit(2, MID);
			selectIn(2, 6);
			await keys('!');
			selectIn(5, 3);
			const e = await shiftPress('beta', 2);
			expect(e.defaultPrevented).toBe(true);
			expect(app.mode).toBe('reader');
			expect(body()).toBe('alpha beta gamma\n\nse! line\n\nthird block');
			expect(end('anchor')).toEqual(['se! line', 5]);
			expect(end('focus')).toEqual(['alpha beta gamma', 8]);
			press('Backspace');
			expect(body()).toBe('alpha beine\n\nthird block');
		});

		it('selects across blocks for a drag that starts outside the open block', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			await drag(spot('alpha', 1), spot('third', 2));
			expect(app.mode).toBe('reader');
			expect(editorEl()).toBeNull();
			expect(end('anchor')).toEqual(['alpha beta gamma', 1]);
			expect(end('focus')).toEqual(['third block', 2]);
		});

		it('leaves the block for a drag from it to the block below', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			await drag(spot('second', 2, true), spot('third', 2));
			expect(app.mode).toBe('reader');
			expect(editorEl()).toBeNull();
			expect(end('anchor')).toEqual(['second line', 2]);
			expect(end('focus')).toEqual(['third block', 2]);
		});

		it('leaves the block for a drag from it to the block above, with the typed text', async () => {
			open(TEXT);
			await edit(2, MID);
			await keys('!');
			await drag(spot('second', 4, true), spot('beta', 2));
			expect(app.mode).toBe('reader');
			expect(body()).toBe('alpha beta gamma\n\n!second line\n\nthird block');
			expect(end('anchor')).toEqual(['!second line', 5]);
			expect(end('focus')).toEqual(['alpha beta gamma', 8]);
		});

		it('keeps the block open for a drag inside it', async () => {
			open(TEXT);
			await edit(2, MID);
			await drag(spot('second', 1, true), spot('line', 3, true));
			expect(app.mode).toBe('insert');
			expect(selected()).toBe('econd lin');
		});

		it('moves the free end with the pointer after the drag leaves the block, until the release', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			const move = pressIn('second', 3);
			const dragStarts = () => {
				const e = new DragEvent('dragstart', { cancelable: true });
				window.dispatchEvent(e);
				return !e.defaultPrevented;
			};
			await move(spot('line', 2, true));
			expect(app.mode).toBe('insert');
			expect(dragStarts()).toBe(true);
			await move(spot('third', 3));
			expect(app.mode).toBe('reader');
			expect(end('focus')).toEqual(['third block', 3]);
			expect(dragStarts()).toBe(false);
			await move(spot('block', 2));
			expect(end('focus')).toEqual(['third block', 8]);
			await move(spot('beta', 2));
			expect(end('anchor')).toEqual(['second line', 3]);
			expect(end('focus')).toEqual(['alpha beta gamma', 8]);
			window.dispatchEvent(new PointerEvent('pointerup'));
			await move(spot('third', 3));
			expect(end('focus')).toEqual(['alpha beta gamma', 8]);
		});

		it('ends the drag at a move with no button, for a release that the window did not see', async () => {
			open(TEXT);
			await edit(2, MID + 3);
			const move = pressIn('second', 3);
			await move(spot('third', 3), 0);
			expect(app.mode).toBe('insert');
			await move(spot('third', 3));
			expect(app.mode).toBe('insert');
		});

		it('scrolls the body while the drag is at its bottom edge', async () => {
			host.style.cssText += 'display: flex; flex-direction: column; height: 400px;';
			open(Array.from({ length: 30 }, (_, i) => `paragraph ${i} here`).join('\n\n'));
			await edit(0, 3);
			const scroller = host.querySelector('.body')!;
			const box = scroller.getBoundingClientRect();
			const move = pressIn('paragraph 0', 3);
			await move(spot('paragraph 1', 3));
			await move({ clientX: box.left + 40, clientY: box.bottom - 2 });
			await vi.waitUntil(() => scroller.scrollTop > 100);
			expect(Number(end('focus')[0].split(' ')[1])).toBeGreaterThan(3);
			window.dispatchEvent(new PointerEvent('pointerup'));
			const top = scroller.scrollTop;
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			expect(scroller.scrollTop).toBe(top);
		});
	});

describe('the keys of a selection in the reader', () => {
	// macOS keeps the selected text when a selection grows back to a boundary
	const toLineStart = isMac() ? 'alpha beta' : 'alpha ';
	const platform = (name: string) => vi.spyOn(navigator, 'platform', 'get').mockReturnValue(name);
	afterEach(() => vi.restoreAllMocks());

	it('extends to the line and the note boundary with Home and End off a Mac', () => {
		platform('Linux x86_64');
		open('alpha beta gamma\n\nlast one');
		select('beta');
		expect(press('End', { shiftKey: true }).defaultPrevented).toBe(true);
		expect(selected()).toBe('beta gamma');
		press('End', { shiftKey: true, ctrlKey: true });
		expect(selected()).toContain('last one');
		select('beta');
		press('Home', { shiftKey: true });
		expect(selected()).toBe(toLineStart);
		select('one');
		press('Home', { shiftKey: true, ctrlKey: true });
		expect(selected()).toContain('alpha beta gamma');
		expect(body()).toBe('alpha beta gamma\n\nlast one');
	});

	it('extends to the line and the note boundary with Cmd and an arrow on a Mac', () => {
		platform('MacIntel');
		open('alpha beta gamma\n\nlast one');
		select('beta');
		press('ArrowRight', { shiftKey: true, metaKey: true });
		expect(selected()).toBe('beta gamma');
		press('ArrowDown', { shiftKey: true, metaKey: true });
		expect(selected()).toContain('last one');
		select('beta');
		press('ArrowLeft', { shiftKey: true, metaKey: true });
		expect(selected()).toBe(toLineStart);
		select('one');
		press('ArrowUp', { shiftKey: true, metaKey: true });
		expect(selected()).toContain('alpha beta gamma');
		select('beta');
		expect(press('End', { shiftKey: true }).defaultPrevented).toBe(false);
		expect(selected()).toBe('beta');
	});
});

describe('Vim keys on', () => {
	it('changes nothing', async () => {
		prefs.set('vim', 'on');
		open(TEXT);
		select('beta');
		press('End', { shiftKey: true });
		expect(selected()).toBe('beta');
		press('a', MOD);
		expect(body()).toBe(TEXT);
		document.getSelection()!.removeAllRanges();
		await shiftPress('third', 3);
		expect(app.mode).toBe('reader');
		expect(selected()).toBe('');
		await edit(2, MID + 3);
		const move = pressIn('second', 3);
		await move(spot('third', 3));
		expect(app.mode).toBe('insert');
	});
});
