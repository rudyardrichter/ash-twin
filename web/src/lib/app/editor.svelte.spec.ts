import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { getCM, Vim } from '@replit/codemirror-vim';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { age } from '$lib/notes/age';

import type { Note } from '$lib/notes/types';
import type { CollabTarget } from './editor-core';
import { mountEditor, type EditorHandle, type EditorMode } from './editor';
import { prefs } from './prefs.svelte';

// This editor only opens with Vim keys on, where Ctrl-C is an exit.
prefs.set('vim', 'on');

const DOC = 'intro para\n\n- a\n  - a1\n- b';

let host: HTMLElement | null = null;
let editor: EditorHandle | null = null;

interface Harness {
	modes: EditorMode[];
	exits: string[];
	esc(key?: 'Escape' | 'c'): void;
	tab(opts?: { shift?: boolean; ctrl?: boolean }): KeyboardEvent;
	vim(key: string): void;
	key(name: string, ctrl?: boolean): void;
	buffer(): string;
	caret(): number;
	popup(): HTMLElement | null;
	/** Every offered title, in the order the popup ranks them. */
	options(): string[];
	/** The title Enter or Tab would take. */
	selected(): string | undefined;
}

/** Empty unless a test sets it, so the popup never opens in the other tests. */
let titles: Note[] = [];

function mount(
	doc = DOC,
	caret = 0,
	seed?: { from: number; to: number; insert: string },
	collab?: CollabTarget
): Harness {
	host = document.createElement('div');
	document.body.append(host);
	const modes: EditorMode[] = [];
	const exits: string[] = [];
	editor = mountEditor(host, {
		doc,
		paste: { note: () => 'spec-note' },
		caret,
		seed,
		collab,
		completions: { notes: () => titles, self: '' },
		onMode: (m) => modes.push(m),
		onExit: (b) => exits.push(b)
	});
	const rows = () => [...host!.querySelectorAll<HTMLElement>('.cm-tooltip-autocomplete li')];
	const content = host.querySelector<HTMLElement>('.cm-content')!;
	return {
		modes,
		exits,
		esc: (key = 'Escape') =>
			content.dispatchEvent(
				new KeyboardEvent('keydown', {
					key: key === 'c' ? 'c' : 'Escape',
					ctrlKey: key === 'c',
					bubbles: true,
					cancelable: true
				})
			),
		tab: ({ shift = false, ctrl = false } = {}) => {
			const ev = new KeyboardEvent('keydown', {
				key: 'Tab',
				shiftKey: shift,
				ctrlKey: ctrl,
				bubbles: true,
				cancelable: true
			});
			content.dispatchEvent(ev);
			return ev;
		},
		vim: (key) => {
			const view = EditorView.findFromDOM(host!)!;
			Vim.handleKey(getCM(view)!, key, 'user');
		},
		key: (name, ctrl = false) =>
			content.dispatchEvent(
				new KeyboardEvent('keydown', { key: name, ctrlKey: ctrl, bubbles: true, cancelable: true })
			),
		buffer: () => editor!.buffer(),
		caret: () => EditorView.findFromDOM(host!)!.state.selection.main.head,
		popup: () => host!.querySelector<HTMLElement>('.cm-tooltip-autocomplete'),
		options: () => rows().map((li) => li.querySelector('.cm-completionLabel')!.textContent!),
		selected: () =>
			rows()
				.find((li) => li.hasAttribute('aria-selected'))
				?.querySelector('.cm-completionLabel')?.textContent ?? undefined
	};
}

let ydoc: Y.Doc | null = null;
let awareness: Awareness | null = null;

function mountCollab(doc = DOC, caret = 0): Harness {
	ydoc = new Y.Doc();
	awareness = new Awareness(ydoc);
	const text = ydoc.getText('content');
	text.insert(0, doc);
	return mount(doc, caret, undefined, { text, awareness });
}

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
	titles = [];
	awareness?.destroy();
	ydoc?.destroy();
	awareness = null;
	ydoc = null;
	for (const tok of TOKENS) document.documentElement.style.removeProperty(tok[0]);
});

const TOKENS = [
	['--electric', 'rgb(1, 2, 3)'],
	['--brass', 'rgb(4, 5, 6)'],
	['--surface', 'rgb(7, 8, 9)']
] as const;

function stubTokens() {
	for (const [tok, value] of TOKENS) document.documentElement.style.setProperty(tok, value);
}

describe('mountEditor', () => {
	it('opens in INSERT, at the caret the caller computed', () => {
		const h = mount(DOC, 12);
		expect(h.modes).toEqual(['insert']);
		expect(h.exits).toEqual([]);
	});

	it('reads back the live buffer', () => {
		mount();
		expect(editor!.buffer()).toBe(DOC);
	});

	it('spellchecks unless the option is false', () => {
		mount();
		const content = () => host!.querySelector('.cm-content')!.getAttribute('spellcheck');
		expect(content()).toBe('true');
		editor!.destroy();
		host!.replaceChildren();
		editor = mountEditor(host!, {
			doc: DOC,
			caret: 0,
			paste: { note: () => 'spec-note' },
			spellcheck: false,
			onMode: () => {},
			onExit: () => {}
		});
		expect(content()).toBe('false');
	});

	// A synthetic keydown skips the browser's Enter handling, so this fails
	// unless a command handles Enter.
	it('Enter opens a line in INSERT, however many blanks already end the body', () => {
		const h = mount('abc', 3);
		for (let i = 0; i < 3; i++) h.key('Enter');
		expect(h.buffer()).toBe('abc\n\n\n');
	});

	it('…and a list item still opens its sibling', () => {
		const h = mount('- a', 3);
		h.key('Enter');
		expect(h.buffer()).toBe('- a\n- ');
	});

	it('…and an empty second item loses its marker, with no blank line above it', () => {
		const h = mount('- a\n- ', 6);
		h.key('Enter');
		expect(h.buffer()).toBe('- a\n');
	});

	it('…and a half-typed link is not a block to open up', () => {
		const h = mount('see [] here', 5);
		h.key('Enter');
		expect(h.buffer()).toBe('see [\n] here');
	});

	it('…while an indented line keeps its indent', () => {
		const h = mount('```\n  code\n```', 10);
		h.key('Enter');
		expect(h.buffer()).toBe('```\n  code\n  \n```');
	});

	it('…and Enter in NORMAL is vim’s motion, inserting nothing', () => {
		const h = mount('abc\ndef', 0);
		h.esc();
		h.key('Enter');
		expect(h.buffer()).toBe('abc\ndef');
	});

	it('Esc unwinds INSERT → NORMAL, and does not hand the note back', () => {
		const h = mount();
		h.esc();
		expect(h.modes).toEqual(['insert', 'normal']);
		expect(h.exits).toEqual([]);
	});

	it('…and Esc from NORMAL hands it back — one layer at a time', () => {
		const h = mount();
		h.esc();
		h.esc();
		expect(h.exits).toEqual([DOC]);
	});

	it('Ctrl-C unwinds exactly as Esc does, the app-wide escape chord', () => {
		const h = mount();
		h.esc('c');
		expect(h.modes).toEqual(['insert', 'normal']);
		h.esc('c');
		expect(h.exits).toEqual([DOC]);
	});

	it('Tab in INSERT indents the whole line by two spaces, marker included', () => {
		const h = mount(DOC, 14);
		h.tab();
		expect(editor!.buffer()).toBe('intro para\n\n  - a\n  - a1\n- b');
	});

	it('Shift-Tab in INSERT dedents by the same unit', () => {
		const h = mount(DOC, 20);
		h.tab({ shift: true });
		expect(editor!.buffer()).toBe('intro para\n\n- a\n- a1\n- b');
	});

	// ORD line 1 is `2. x` (offset 7, its text at 10).
	const ORD = '1. one\n2. x\n3. two';

	it('Tab on an ordered item starts a sublist at 1 and closes the gap it left', () => {
		const h = mount(ORD, 10);
		h.tab();
		expect(h.buffer()).toBe('1. one\n  1. x\n2. two');
		expect(h.caret()).toBe(12);
	});

	it('Tab at the line start leaves the caret past the indent, as a bullet line does', () => {
		const h = mount(ORD, 7);
		h.tab();
		expect(h.buffer()).toBe('1. one\n  1. x\n2. two');
		expect(h.caret()).toBe(9);
	});

	it('Shift-Tab takes the next outer number and pushes the rest down', () => {
		const h = mount('1. a\n  1. x\n2. b', 10);
		h.tab({ shift: true });
		expect(h.buffer()).toBe('1. a\n2. x\n3. b');
	});

	it('one undo reverts the indent and its renumber together', () => {
		const h = mount(ORD, 10);
		h.tab();
		undo(EditorView.findFromDOM(host!)!);
		expect(h.buffer()).toBe(ORD);
	});

	it('Tab renumbers the shared doc too, on the collab arm', () => {
		const h = mountCollab(ORD, 10);
		h.tab();
		expect(ydoc!.getText('content').toString()).toBe('1. one\n  1. x\n2. two');
		expect(h.buffer()).toBe('1. one\n  1. x\n2. two');
	});

	const keys = (h: Harness, ks: string) => [...ks].forEach((k) => h.vim(k));
	const ORD4 = '1. a\n2. b\n3. c\n4. d';

	it('NORMAL >> and << renumber as Tab does', () => {
		const h = mount(ORD, 10);
		h.esc();
		keys(h, '>>');
		expect(h.buffer()).toBe('1. one\n  1. x\n2. two');
		keys(h, '<<');
		expect(h.buffer()).toBe(ORD);
	});

	it('…and one u reverts the shift and its renumber together', () => {
		const h = mount(ORD, 10);
		h.esc();
		keys(h, '>>u');
		expect(h.buffer()).toBe(ORD);
	});

	it('…and . repeats it, renumber included', () => {
		const h = mount(ORD4, 5);
		h.esc();
		keys(h, '>>j.');
		expect(h.buffer()).toBe('1. a\n  1. b\n  2. c\n2. d');
	});

	it('a count shifts that many lines, renumbered once', () => {
		const h = mount(ORD4, 5);
		h.esc();
		keys(h, '2>>');
		expect(h.buffer()).toBe('1. a\n  1. b\n  2. c\n2. d');
	});

	it('visual > and < renumber the selected lines', () => {
		const h = mount(ORD4, 5);
		h.esc();
		keys(h, 'Vj>');
		expect(h.buffer()).toBe('1. a\n  1. b\n  2. c\n2. d');
		keys(h, 'Vj<');
		expect(h.buffer()).toBe(ORD4);
	});

	// renumberShift on its own output would bump this list again
	it('renumbers once when the item adopts the ordinal of the run below', () => {
		const h = mount('- z\n  1. L\n5. p\n6. q', 6);
		h.esc();
		keys(h, '<<');
		expect(h.buffer()).toBe('- z\n5. L\n6. p\n7. q');
	});

	it('on the collab arm, u after >> reverts both in the shared doc', () => {
		const h = mountCollab(ORD, 10);
		h.esc();
		keys(h, '>>');
		expect(ydoc!.getText('content').toString()).toBe('1. one\n  1. x\n2. two');
		keys(h, 'u');
		expect(ydoc!.getText('content').toString()).toBe(ORD);
	});

	it('marks every soft-wrapped row after the first, and no row a newline opened', async () => {
		const h = mount('word '.repeat(40).trim() + '\nshort\nshort two', 0);
		host!.style.width = '260px';
		EditorView.findFromDOM(host!)!.requestMeasure();
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		const [long, short] = host!.querySelectorAll('.cm-line');
		const rowH = short!.getBoundingClientRect().height;
		const rows = Math.round(long!.getBoundingClientRect().height / rowH);
		expect(rows).toBeGreaterThan(2);
		// Counting nodes isn't enough, because a mode rule could hide them in place.
		const check = () => {
			const marks = [...host!.querySelectorAll<HTMLElement>('.cm-wrapCont')];
			expect(marks).toHaveLength(rows - 1);
			const text = long!.getBoundingClientRect();
			marks.forEach((m, i) => {
				const r = m.getBoundingClientRect();
				expect(r.top).toBeCloseTo(text.top + (i + 1) * rowH, 0);
				expect(r.left).toBeLessThan(text.left);
				expect(r.left).toBeGreaterThanOrEqual(host!.getBoundingClientRect().left);
				const s = getComputedStyle(m);
				expect(s.visibility).toBe('visible');
				expect(s.display).not.toBe('none');
				expect(getComputedStyle(m, '::before').content).toBe('"\u22ef"');
			});
		};
		check();
		h.esc();
		check();
	});

	it('never inserts a literal tab', () => {
		const h = mount(DOC, 14);
		h.tab();
		expect(editor!.buffer()).not.toContain('\t');
	});

	it('claims Tab in INSERT, but leaves it alone in NORMAL', () => {
		const h = mount(DOC, 14);
		expect(h.tab().defaultPrevented).toBe(true);
		const afterInsertIndent = editor!.buffer();
		h.esc();
		const inNormal = h.tab();
		expect(inNormal.defaultPrevented).toBe(false);
		expect(editor!.buffer()).toBe(afterInsertIndent);
	});

	it('ignores Ctrl-Tab in INSERT: no indent, not consumed', () => {
		const h = mount(DOC, 14);
		const ev = h.tab({ ctrl: true });
		expect(ev.defaultPrevented).toBe(false);
		expect(editor!.buffer()).toBe(DOC);
	});

	// Unconsumed, Tab would move focus and the blur would end the session.
	it('does not indent in REPLACE — Tab is not an INSERT-only alias', () => {
		const h = mount(DOC, 14);
		h.esc();
		h.vim('R');
		const ev = h.tab();
		expect(ev.defaultPrevented).toBe(true);
		expect(editor!.buffer()).toBe(DOC);
	});

	it('Esc in NORMAL discards a half-typed command before it leaves', () => {
		const h = mount();
		h.esc();
		h.vim('d');
		h.esc();
		expect(h.exits).toEqual([]);
		h.esc();
		expect(h.exits).toEqual([DOC]);
	});

	it('a count is a half-typed command too', () => {
		const h = mount();
		h.esc();
		h.vim('2');
		h.esc();
		expect(h.exits).toEqual([]);
	});

	it('the NORMAL block cursor is electric, not vim’s salmon default', async () => {
		stubTokens();
		const h = mount();
		h.esc();
		const cursor = await vi.waitUntil(() => host!.querySelector<HTMLElement>('.cm-fat-cursor'));
		expect(getComputedStyle(cursor).backgroundColor).toBe('rgb(1, 2, 3)');
	});

	it('…and the letter under it stays legible against that fill', async () => {
		stubTokens();
		const h = mount();
		h.esc();
		const cursor = await vi.waitUntil(() => host!.querySelector<HTMLElement>('.cm-fat-cursor'));
		expect(getComputedStyle(cursor).color).toBe('rgb(7, 8, 9)');
	});

	it('the INSERT caret is brass, a register away from NORMAL', async () => {
		stubTokens();
		mount();
		const caret = await vi.waitUntil(() => host!.querySelector<HTMLElement>('.cm-cursor'));
		expect(getComputedStyle(caret).borderLeftColor).toBe('rgb(4, 5, 6)');
	});

	it('REPLACE reports itself, and wears the caution register', () => {
		stubTokens();
		const h = mount();
		h.esc();
		h.vim('R');
		expect(h.modes.at(-1)).toBe('replace');
		expect(host!.querySelector('.cm-editor')?.classList.contains('cm-ashtwin-replace')).toBe(true);
	});

	it('H/L are line-ends in VISUAL too, so vHd cannot eat the lines above', () => {
		const h = mount('alpha\nbravo\ncharlie', 14);
		h.esc();
		h.vim('v');
		h.vim('H');
		h.vim('d');
		const lines = editor!.buffer().split('\n');
		expect(lines.slice(0, 2)).toEqual(['alpha', 'bravo']);
		expect(lines).toHaveLength(3);
	});

	it('a seed is the first history entry, so NORMAL `u` reverts the pre-mount change', () => {
		const h = mount('alpha\nbravo\ncharlie', 6, { from: 6, to: 11, insert: '' });
		expect(editor!.buffer()).toBe('alpha\n\ncharlie');
		h.esc();
		h.vim('u');
		expect(editor!.buffer()).toBe('alpha\nbravo\ncharlie');
	});

	it('a seed does not disturb the two-layer Esc unwind: NORMAL, then commit the seeded body', () => {
		const h = mount('alpha\nbravo\ncharlie', 6, { from: 6, to: 11, insert: '' });
		h.esc();
		expect(h.exits).toEqual([]);
		h.esc();
		expect(h.exits).toEqual(['alpha\n\ncharlie']);
	});

	it('vim owns the buffer: NORMAL-mode edits reach it, and Esc commits them', () => {
		const h = mount(DOC, 0);
		h.esc();
		h.vim('x');
		expect(editor!.buffer()).toBe('ntro para\n\n- a\n  - a1\n- b');
		h.esc();
		expect(h.exits).toEqual(['ntro para\n\n- a\n  - a1\n- b']);
	});

	for (const seq of [['x'], ['d', 'd'], ['d', 'w']]) {
		it(`collab undo after \`${seq.join('')}\` leaves a bare cursor, not a selection`, () => {
			const h = mountCollab();
			h.esc();
			for (const k of seq) h.vim(k);
			h.vim('u');
			expect(editor!.buffer()).toBe(DOC);
			expect(EditorView.findFromDOM(host!)!.state.selection.main.empty).toBe(true);
		});
	}

	for (const [name, open] of [
		['a plain buffer', () => mount('one two three', 0)],
		['a shared doc', () => mountCollab('one two three', 0)]
	] as const) {
		it(`undoes quick NORMAL commands one at a time in ${name}`, () => {
			const h = open();
			h.esc();
			for (const k of ['x', 'd', 'w', '.']) h.vim(k);
			expect(editor!.buffer()).toBe('three');
			h.vim('u');
			expect(editor!.buffer()).toBe('two three');
			h.vim('u');
			expect(editor!.buffer()).toBe('ne two three');
			h.vim('u');
			expect(editor!.buffer()).toBe('one two three');
		});
	}

	it('undoes a replayed macro in one step', () => {
		const h = mountCollab('one two three four five', 0);
		h.esc();
		for (const k of ['q', 'a', 'x', 'd', 'w', 'q']) h.vim(k);
		expect(editor!.buffer()).toBe('two three four five');
		for (const k of ['@', 'a']) h.vim(k);
		expect(editor!.buffer()).toBe('three four five');
		h.vim('u');
		expect(editor!.buffer()).toBe('two three four five');
		h.vim('u');
		expect(editor!.buffer()).toBe('ne two three four five');
	});

	it('undoes `:normal` on every line in one step', () => {
		const h = mountCollab('one\ntwo\nthree', 0);
		h.esc();
		h.vim('x');
		const cm = getCM(EditorView.findFromDOM(host!)!) as Parameters<typeof Vim.handleEx>[0];
		Vim.handleEx(cm, '%normal x');
		expect(editor!.buffer()).toBe('e\nwo\nhree');
		h.vim('u');
		expect(editor!.buffer()).toBe('ne\ntwo\nthree');
	});

	it('undoes a change and the word typed for it together', async () => {
		const h = mountCollab('one two three', 0);
		h.esc();
		for (const k of ['x', 'c', 'w']) h.vim(k);
		await userEvent.keyboard('four');
		h.esc();
		expect(editor!.buffer()).toBe('four two three');
		h.vim('u');
		expect(editor!.buffer()).toBe('ne two three');
	});

	it('collab undo clips the cursor into the line, so the next `x` bites', async () => {
		const h = mountCollab('abc\nzz', 3);
		await userEvent.keyboard('xy');
		expect(editor!.buffer()).toBe('abcxy\nzz');
		h.esc();
		h.vim('u');
		expect(editor!.buffer()).toBe('abc\nzz');
		h.vim('x');
		expect(editor!.buffer()).toBe('ab\nzz');
	});
});

// The popup only opens on typed input, and a synthetic keydown inserts no text,
// so these tests type through userEvent.keyboard.

/** userEvent.keyboard reads `[` as syntax, so a literal `[[` is typed `[[[[`. */
const OPEN = '[[[[';

const note = (title: string, agoMs: number): Note => ({
	id: title,
	title,
	body: '',
	tags: [],
	created_at: new Date(0).toISOString(),
	updated_at: new Date(Date.now() - agoMs).toISOString()
});

/** `quiet season` has no `r`, so it's the one title `ren` must not offer. */
const TITLES: Note[] = [
	note('render farm', 3_600_000),
	note('rendering pipeline', 40 * 86_400_000),
	note('quiet season', 2 * 86_400_000)
];

/** Past the library's 100ms activation delay and its 75ms interaction delay.
    An absence asserted earlier passes for the wrong reason. */
const settle = () => new Promise((r) => setTimeout(r, 400));

async function open(h: Harness, typed: string) {
	await userEvent.keyboard(typed);
	await vi.waitUntil(() => h.popup());
	await settle();
}

describe('the [[ title popup', () => {
	it('waits for a letter: a bare `[[` opens nothing', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await userEvent.keyboard(`see ${OPEN}`);
		await settle();
		expect(h.popup()).toBeFalsy();
		await userEvent.keyboard('{Enter}');
		expect(h.buffer()).toBe('see [[\n');
	});

	it('opens on a `[[` prefix typed in INSERT, fuzzy-filtered', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `see ${OPEN}ren`);
		expect(h.buffer()).toBe('see [[ren');
		expect([...h.options()].sort()).toEqual(['render farm', 'rendering pipeline']);
	});

	it('ranks a substring above scattered letters, even a recent note’s', async () => {
		titles = [note('Evergreen notes', 3_600_000), note('evening walk', 40 * 86_400_000)];
		const h = mount('', 0);
		await open(h, `${OPEN}ven`);
		expect(h.options()).toEqual(['evening walk', 'Evergreen notes']);
	});

	it('matches two scattered letters', async () => {
		titles = [note('Evergreen notes', 3_600_000), note('evening walk', 40 * 86_400_000)];
		const h = mount('', 0);
		await open(h, `${OPEN}gn`);
		expect(h.options()).toEqual(['Evergreen notes']);
	});

	// Both of these are prefix matches, which score identically.
	it('ranks the recent one first, against the alphabetical tiebreak', async () => {
		titles = [note('render alpha', 60 * 86_400_000), note('render zeta', 3_600_000)];
		const h = mount('', 0);
		await open(h, `${OPEN}render`);
		expect(h.options()).toEqual(['render zeta', 'render alpha']);
	});

	it('every row carries the note’s age, and none carries an icon', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		const rows = [...h.popup()!.querySelectorAll('li')].map((li) => [
			li.querySelector('.cm-completionLabel')!.textContent,
			li.querySelector('.cm-completionDetail')!.textContent
		]);
		expect(Object.fromEntries(rows)).toEqual({
			'render farm': age(TITLES[0]!.updated_at),
			'rendering pipeline': age(TITLES[1]!.updated_at)
		});
		expect(h.popup()!.querySelector('.cm-completionIcon')).toBeNull();
	});

	it('shifts left to stay inside the editor box', async () => {
		titles = TITLES;
		const h = mount('', 0);
		host!.style.width = '260px';
		host!.style.height = '200px';
		await open(h, `a note about ${OPEN}ren`);
		// Flush with the right edge, not only inside it, or a popup that never had
		// to shift would pass.
		const gap = host!.getBoundingClientRect().right - h.popup()!.getBoundingClientRect().right;
		expect(Math.abs(gap)).toBeLessThan(2);
	});

	it.each([
		['n', 'p'],
		['j', 'k']
	])('Ctrl-%s and Ctrl-%s walk the selection', async (down, up) => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		const [first, second] = h.options();
		expect(h.selected()).toBe(first);
		h.key(down, true);
		expect(h.selected()).toBe(second);
		h.key(up, true);
		expect(h.selected()).toBe(first);
	});

	it('keeps the walked-to row selected as more letters re-rank the list', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		h.key('n', true);
		const second = h.selected();
		await userEvent.keyboard('d');
		await settle();
		expect(h.options()).toHaveLength(2);
		expect(h.selected()).toBe(second);
	});

	it('Ctrl-j leaves INSERT when no popup is open', () => {
		const h = mount('abc', 3);
		h.key('j', true);
		expect(h.modes.at(-1)).toBe('normal');
	});

	it('Enter accepts: plain title, closing pair, caret past it, still INSERT', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `see ${OPEN}ren`);
		const pick = h.selected();
		h.key('Enter');
		expect(h.buffer()).toBe(`see [[${pick}]]`);
		expect(h.caret()).toBe(h.buffer().length);
		expect(h.modes.at(-1)).toBe('insert');
	});

	it('Tab accepts with the popup open, and indents once it is gone', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		const pick = h.selected();
		h.tab();
		expect(h.buffer()).toBe(`[[${pick}]]`);
		h.tab();
		expect(h.buffer()).toBe(`  [[${pick}]]`);
	});

	it('Tab indents right after a keystroke, with no popup in sight', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await userEvent.keyboard('- x');
		h.tab();
		expect(h.buffer()).toBe('  - x');
	});

	it('Tab accepts in REPLACE too, where it still does not indent', async () => {
		titles = TITLES;
		const h = mount('', 0);
		h.esc();
		h.vim('R');
		await open(h, `${OPEN}ren`);
		const pick = h.selected();
		expect(h.tab().defaultPrevented).toBe(true);
		expect(h.buffer()).toBe(`[[${pick}]]`);
	});

	it('Shift-Tab dedents regardless: it is never an accept', async () => {
		titles = TITLES;
		const h = mount('  ', 2);
		await open(h, `${OPEN}ren`);
		h.tab({ shift: true });
		expect(h.buffer()).toBe('[[ren');
	});

	it('an existing `]]` is stepped over, not duplicated', async () => {
		titles = TITLES;
		const h = mount('[[]]', 2);
		await open(h, 'ren');
		const pick = h.selected();
		h.key('Enter');
		expect(h.buffer()).toBe(`[[${pick}]]`);
		expect(h.caret()).toBe(h.buffer().length);
	});

	it('rewrites the whole title of the link the caret sits in', async () => {
		titles = TITLES;
		const h = mount('[[Rename notes]]', 5);
		await open(h, 'd');
		const pick = h.selected();
		h.key('Enter');
		expect(h.buffer()).toBe(`[[${pick}]]`);
		expect(h.caret()).toBe(h.buffer().length);
	});

	it('…and leaves an alias alone, stopping at the `|`', async () => {
		titles = TITLES;
		const h = mount('[[Ren|the farm]]', 5);
		await open(h, 'd');
		const pick = h.selected();
		h.key('Enter');
		expect(h.buffer()).toBe(`[[${pick}|the farm]]`);
	});

	it('…while a lone `]` is text the completion never matched', async () => {
		titles = TITLES;
		const h = mount('[[]', 2);
		await open(h, 'ren');
		const pick = h.selected();
		h.key('Enter');
		expect(h.buffer()).toBe(`[[${pick}]]]`);
	});

	it('…and a `|` in an unclosed line is not an alias', async () => {
		titles = TITLES;
		const h = mount('| [[Ren | x |', 7);
		await open(h, 'd');
		const pick = h.selected();
		h.key('Enter');
		expect(h.buffer()).toBe(`| [[${pick}]] | x |`);
	});

	// The library calls preventDefault on a mousedown on an option row, but not
	// on the card's padding.
	it('a press on the card’s padding does not end the session', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
		h.popup()!.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(true);
		expect(h.exits).toEqual([]);
	});

	it('`|` closes it: the alias half is free text', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		await userEvent.keyboard('|');
		await settle();
		expect(h.popup()).toBeNull();
	});

	it('Esc leaves INSERT and takes the popup with it — one press, not two', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		h.esc();
		expect(h.modes.at(-1)).toBe('normal');
		await vi.waitFor(() => expect(h.popup()).toBeNull());
	});

	it('…and Ctrl-c the same, being the same chord', async () => {
		titles = TITLES;
		const h = mount('', 0);
		await open(h, `${OPEN}ren`);
		h.esc('c');
		expect(h.modes.at(-1)).toBe('normal');
		await vi.waitFor(() => expect(h.popup()).toBeNull());
	});

	// Vim's user event for this edit is `input.type.compose`, which the library
	// counts as typing.
	it('a NORMAL edit after a `[[` prefix opens nothing', async () => {
		titles = TITLES;
		const h = mount('see [[ren', 9);
		h.esc();
		h.vim('x');
		expect(h.buffer()).toBe('see [[re');
		await settle();
		expect(h.popup()).toBeNull();
	});

	it('opens nothing inside inline code, where `[[…]]` is literal text', async () => {
		titles = TITLES;
		const h = mount('`ab`', 3);
		await userEvent.keyboard(`${OPEN}ren`);
		expect(h.buffer()).toBe('`ab[[ren`');
		await settle();
		expect(h.popup()).toBeNull();
	});

	it('…nor inside a fence', async () => {
		titles = TITLES;
		const h = mount('```\nab\n```', 6);
		await userEvent.keyboard(`${OPEN}ren`);
		expect(h.buffer()).toBe('```\nab[[ren\n```');
		await settle();
		expect(h.popup()).toBeNull();
	});
});
