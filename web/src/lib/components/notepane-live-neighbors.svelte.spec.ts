import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebsocketProvider } from 'y-websocket';

import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { lineStart } from '$lib/notes/edit';

import {
	body,
	coalesce,
	host,
	key,
	open,
	pane,
	paragraphs,
	peer,
	settled,
	text,
	type,
	useDocHarness,
	view
} from './notepane-doc-harness';

const made = vi.hoisted(() => ({ providers: [] as WebsocketProvider[] }));

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	class Kept extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			super(...args);
			made.providers.push(this);
		}
	}
	return { ...m, WebsocketProvider: Kept };
});

useDocHarness(made);

beforeEach(() => prefs.set('vim', 'off'));
afterEach(() => prefs.set('justify', 'kp'));

const input = (inputType: string, data?: string) =>
	host
		.querySelector('.blk')!
		.dispatchEvent(
			new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true })
		);

type Editor = {
	name: string;
	justify: 'kp' | 'off';
	sel: string;
	put: (s: string) => void;
	shiftEnter: () => void;
};

/** The two editors that can open a paragraph. Any other block opens in the block editor. */
const both: Editor[] = [
	{
		name: 'paragraph editor',
		justify: 'kp',
		sel: '.blk.kp',
		put: (s) => input('insertText', s),
		shiftEnter: () => {
			key('Enter', { shift: true });
			input('insertLineBreak');
		}
	},
	{
		name: 'block editor',
		justify: 'off',
		sel: '.blk .cm-editor',
		put: type,
		shiftEnter: () => key('Enter', { shift: true })
	}
];
const blockEditor = both[1]!;

const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

const after = (s: string, word: string) => s.indexOf(word) + word.length;

async function editAt(c: Editor, line: number, caret: number): Promise<HTMLElement> {
	prefs.set('justify', c.justify);
	app.editBlock(pane(), line, caret);
	return mounted(c);
}

async function mounted(c: Editor): Promise<HTMLElement> {
	await settled();
	await vi.waitFor(() => expect(host.querySelector(c.sel)).toBeTruthy());
	return host.querySelector<HTMLElement>('.blk')!;
}

async function newBlockAt(at?: number): Promise<HTMLElement> {
	prefs.set('justify', 'off');
	app.appendBlock(pane(), at);
	return mounted(blockEditor);
}

function same(blk: HTMLElement) {
	expect(host.querySelector('.blk')).toBe(blk);
	expect(blk.contains(document.activeElement)).toBe(true);
}

const shown = () => host.querySelector('.body')!.textContent ?? '';

const others = () =>
	[...host.querySelectorAll<HTMLElement>('[data-stop], li')].filter(
		(el) => !el.querySelector('.blk')
	);

const drawing = (s: string) =>
	[...host.querySelectorAll<HTMLElement>('[data-stop]')].find((el) => el.textContent?.includes(s));

function drawnBody(): string {
	const s = app.insert!;
	if (s.on !== 'note' || !s.block) throw new Error('no block session');
	return s.block.picture.body;
}

describe.each(both)('with the $name', (c) => {
	it('1. shows a peer’s words in a block below', async () => {
		const start = 'First.\n\nSecond.\n\nThird.';
		await open(start);
		const blk = await editAt(c, 2, after(start, 'Sec'));
		await peer.type(after(start, 'Third'), ' words');
		expect(shown()).toContain('Third words.');
		same(blk);
	});

	it('2. keeps the editor still when a peer adds a paragraph above', async () => {
		const start = paragraphs(30);
		await open(start, [], { height: 300 });
		const blk = await editAt(c, 40, after(start, 'Para 20'));
		const scroller = host.querySelector<HTMLElement>('.body')!;
		// the editor scrolls its caret into view at a frame after it mounts
		await frames();
		scroller.scrollTop +=
			blk.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 150;
		await frames();
		expect(drawing('Para 19.')!.getBoundingClientRect().bottom).toBeGreaterThan(
			scroller.getBoundingClientRect().top
		);
		const top = blk.getBoundingClientRect().top;
		await peer.type(after(text(), 'Para 19.'), '\n\nNear.');
		await frames();
		expect(shown()).toContain('Near.');
		same(blk);
		expect(Math.abs(blk.getBoundingClientRect().top - top)).toBeLessThan(1);
		expect(drawing('Para 2.')!.getBoundingClientRect().bottom).toBeLessThan(
			scroller.getBoundingClientRect().top
		);
		await peer.type(after(text(), 'Para 2.'), '\n\nFar.');
		await frames();
		expect(shown()).toContain('Far.');
		same(blk);
		expect(Math.abs(blk.getBoundingClientRect().top - top)).toBeLessThan(1);
	});

	it('keeps the lists and blocks below when a peer adds a paragraph above', async () => {
		const start = 'Intro.\n\nOpen.\n\n- a\n- b\n\nP1.\n\nP2.';
		await open(start);
		const blk = await editAt(c, 2, after(start, 'Op'));
		const below = () => [...host.querySelectorAll('li'), drawing('P1.'), drawing('P2.')];
		const before = below();
		expect(before).toHaveLength(4);
		await peer.type(after(start, 'Intro.'), '\n\nNew.');
		expect(shown()).toContain('New.');
		expect(below()).toEqual(before);
		same(blk);
	});

	it('6. keeps the blocks around while a peer’s fence is open, and follows once it closes', async () => {
		const start = 'Intro.\n\nMid.\n\nOpen para.\n\nAfter.';
		await open(start);
		const blk = await editAt(c, 4, after(start, 'Open'));
		const mid = drawing('Mid.');
		const end = drawing('After.');
		await peer.type(after(start, 'Intro.'), '\n\n```');
		expect(drawing('Mid.')).toBe(mid);
		expect(drawing('After.')).toBe(end);
		expect(host.querySelector('pre')).toBeNull();
		same(blk);
		await peer.type(after(text(), 'Mid.'), '\n```');
		expect(host.querySelector('pre')?.textContent).toContain('Mid.');
		same(blk);
	});

	it.each([
		{
			what: 'an opening fence',
			keys: (e: Editor) => {
				e.shiftEnter();
				e.put('```');
			}
		},
		{ what: 'Shift+Enter', keys: (e: Editor) => e.shiftEnter() }
	])("7. doesn't draw any other block again for $what", async ({ keys }) => {
		const start = 'Intro.\n\nOpen para.\n\nAfter.\n\n- a\n- b';
		await open(start);
		const blk = await editAt(c, 2, after(start, 'Open para.'));
		const before = others();
		keys(c);
		await coalesce();
		flushSync();
		expect(body()).not.toBe(start);
		expect(others()).toEqual(before);
		same(blk);
	});

	it('12. puts `insertLinesAfter` lines after the block that the pane draws there', async () => {
		const start = 'Zero.\n\nOpen.\n\nBelow.\n\nEnd.';
		await open(start);
		await editAt(c, 2, after(start, 'Op'));
		await peer.type(after(start, 'Zero.'), '\n\nNew.');
		const line = drawnBody().split('\n').indexOf('Below.');
		app.insertLinesAfter(pane(), line, 'Ins.');
		await coalesce();
		const now = body();
		expect(now.indexOf('Ins.')).toBeGreaterThan(now.indexOf('Below.'));
		expect(now.indexOf('Ins.')).toBeLessThan(now.indexOf('End.'));
	});

	it("14. doesn't draw any other block again for 20 keys of the user’s own", async () => {
		const start = 'Intro.\n\nOpen para.\n\nAfter.\n\n- a\n- b';
		await open(start);
		const blk = await editAt(c, 2, after(start, 'Open'));
		const before = others();
		for (let i = 0; i < 20; i++) {
			c.put(i % 5 === 4 ? ' ' : 'x');
			if (i % 7 === 6) await coalesce();
		}
		await coalesce();
		flushSync();
		expect(body()).toContain('Openxxxx xxxx xxxx xxxx ');
		expect(others()).toEqual(before);
		same(blk);
	});

	it('15. leaves the cursor on the block that was open after a peer adds lines above', async () => {
		const start = 'Zero.\n\nOpen.\n\nB.';
		await open(start);
		await editAt(c, 2, after(start, 'Op'));
		await peer.type(after(start, 'Zero.'), '\n\nNew.');
		key('Escape');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(app.targetAt(pane())?.line).toBe(4);
	});

	it("17. doesn't draw any other block again when a paragraph opens", async () => {
		const start = 'Intro.\n\nOpen para.\n\nAfter.\n\n- a\n- b';
		await open(start);
		const before = others();
		await editAt(c, 2, after(start, 'Open'));
		expect(others()).toEqual(before.filter((el) => !el.textContent?.includes('Open para.')));
	});
});

describe('with the block editor', () => {
	it('3. shows two items that a peer adds above an open item', async () => {
		const start = 'Intro.\n\n- a\n- b\n- c';
		await open(start);
		const blk = await editAt(blockEditor, 3, after(start, '- b'));
		await peer.type(after(start, '- a'), '\n- p\n- q');
		expect(drawing('p')).toBeTruthy();
		expect(drawing('q')).toBeTruthy();
		same(blk);
	});

	it('4. shows an item that a peer adds at the top of a list whose nested item is open', async () => {
		const start = 'Intro.\n\n- a\n  - a1\n  - a2\n- b';
		await open(start);
		const blk = await editAt(blockEditor, 4, after(start, 'a2'));
		await peer.type(start.indexOf('- a'), '- z\n');
		expect(drawing('z')).toBeTruthy();
		same(blk);
	});

	it('5. shows a heading and a paragraph that a peer adds above an open heading', async () => {
		const start = 'Intro.\n\n# Head\n\nAfter.';
		await open(start);
		const blk = await editAt(blockEditor, 2, after(start, '# He'));
		await peer.type(after(start, 'Intro.'), '\n\n## Sub\n\nPara.');
		expect(host.querySelector('h2')?.textContent).toBe('Sub');
		expect(drawing('Para.')?.tagName).toBe('P');
		same(blk);
		await peer.type(after(text(), 'Para.') + 1, '\nLine.');
		expect(text()).toContain('Para.\n\nLine.\n# Head');
		expect(drawing('Line.')?.tagName).toBe('P');
		same(blk);
	});

	it('8. keeps the open task’s box when a peer adds an item above', async () => {
		const start = 'Intro.\n\n- [ ] a\n- [ ] b';
		await open(start);
		const blk = await editAt(blockEditor, 3, after(start, '- [ ] b'));
		await peer.type(after(start, '- [ ] a'), '\n- [ ] z');
		expect(drawing('z')).toBeTruthy();
		expect(blk.closest('li')?.classList.contains('todo')).toBe(true);
		same(blk);
	});

	it.each([
		{ typed: '', what: 'no text' },
		{ typed: 'xyz', what: 'three characters' }
	])(
		'9. keeps a new block with $what between its blocks when a peer adds a paragraph above',
		async ({ typed }) => {
			const start = 'Zero.\n\nA.\n\nB.';
			await open(start);
			const blk = await newBlockAt(after(start, 'A.'));
			if (typed) {
				type(typed);
				await coalesce();
				expect(text()).toBe(`Zero.\n\nA.\n\n${typed}\n\nB.`);
			}
			await peer.type(after(start, 'Zero.'), '\n\nNew.');
			expect(shown()).toContain('New.');
			same(blk);
			expect(blk.previousElementSibling?.textContent).toBe('A.');
			expect(blk.nextElementSibling?.textContent).toBe('B.');
		}
	);

	it('10. keeps the picture when a peer deletes the block below a new block', async () => {
		const start = 'Zero.\n\nA.\n\nB.';
		await open(start);
		const blk = await newBlockAt(after(start, 'A.'));
		type('x');
		await coalesce();
		const below = drawing('B.');
		await peer.cut(text().indexOf('B.'), 2);
		expect(text()).toBe('Zero.\n\nA.\n\nx\n\n');
		expect(drawing('B.')).toBe(below);
		same(blk);
	});

	it('11. keeps the picture when a peer raises the depth of the open item', async () => {
		const start = 'Intro.\n\n- a\n- b\n- c';
		await open(start);
		const blk = await editAt(blockEditor, 3, after(start, '- b'));
		const c = drawing('c');
		await peer.type(lineStart(start, 3), '  ');
		expect(text()).toBe('Intro.\n\n- a\n  - b\n- c');
		expect(drawing('c')).toBe(c);
		expect(host.querySelectorAll('ul ul')).toHaveLength(0);
		same(blk);
	});

	it('13. keeps a fold above shut when a peer adds lines above', async () => {
		const start = 'Intro.\n\n- f\n  - f1\n- p\n  - c';
		await open(start);
		pane().closed = [2];
		flushSync();
		const blk = await editAt(blockEditor, 5, after(start, '- c'));
		await peer.type(after(start, 'Intro.'), '\n\nNew.');
		expect(shown()).toContain('New.');
		expect(shown()).not.toContain('f1');
		expect(drawing('f')!.closest('li')!.classList.contains('closed')).toBe(true);
		same(blk);
	});

	it.each([
		{ host: 'a quote', open: '> quoted' },
		{ host: 'a table', open: '| a | b |\n| - | - |\n| 1 | 2 |' },
		{ host: 'a code block', open: '```\ncode\n```' },
		{ host: 'a footnote definition', open: '[^1]: note' }
	])('keeps the editor of $host when a peer adds a paragraph above', async ({ open: block }) => {
		const start = `Intro.\n\nMid.\n\n${block}\n\nEnd.`;
		await open(start);
		const blk = await editAt(blockEditor, 4, lineStart(start, 4) + 1);
		const end = drawing('End.');
		await peer.type(after(start, 'Intro.'), '\n\nNew.');
		expect(shown()).toContain('New.');
		expect(drawing('End.')).toBe(end);
		same(blk);
	});

	it('keeps a new block inside a list between its items when a peer adds a paragraph above', async () => {
		const start = 'Intro.\n\n- a\n- b\n\nEnd.';
		await open(start);
		const blk = await newBlockAt(after(start, '- a'));
		expect(blk.previousElementSibling?.textContent?.trim()).toBe('a');
		await peer.type(after(start, 'Intro.'), '\n\nNew.');
		expect(shown()).toContain('New.');
		same(blk);
		expect(blk.previousElementSibling?.textContent?.trim()).toBe('a');
		expect(blk.nextElementSibling?.textContent?.trim()).toBe('b');
	});

	it('keeps the open item folded after the user replaces its text and a peer adds a paragraph above', async () => {
		const start = 'Intro.\n\n- p\n  - c1\n  - c2\n- q';
		await open(start);
		pane().closed = [2];
		flushSync();
		const blk = await editAt(blockEditor, 2, after(start, '- p'));
		const from = lineStart(start, 2) + 2;
		view().dispatch({ selection: { anchor: from, head: from + 1 } });
		type('new');
		await peer.type(after(start, 'Intro.'), '\n\nNew.');
		expect(text()).toBe('Intro.\n\nNew.\n\n- new\n  - c1\n  - c2\n- q');
		expect(shown()).toContain('New.');
		expect(shown()).not.toContain('c1');
		same(blk);
	});

	it('16. shows a peer’s words in the last paragraph above a new block at the end', async () => {
		const start = 'First.\n\nLast.';
		await open(start);
		const blk = await newBlockAt();
		await peer.type(start.length, ' words');
		expect(shown()).toContain('Last. words');
		same(blk);
	});

	it("17. doesn't draw any other block or item again when an item opens", async () => {
		const start = 'Intro.\n\n- a\n- b\n- c\n\nEnd.';
		await open(start);
		const before = others();
		const li = drawing('b')!.closest('li');
		await editAt(blockEditor, 3, after(start, '- b'));
		expect(others()).toEqual(before.filter((el) => el !== li && !el.textContent?.includes('b')));
	});
});
