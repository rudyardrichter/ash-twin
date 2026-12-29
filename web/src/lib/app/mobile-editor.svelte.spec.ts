import { EditorView } from '@codemirror/view';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { userEvent } from 'vitest/browser';
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { wipeImages } from '$lib/blobs/blob-testing';
import { readItems } from '$lib/blobs/images-db';
import type { Note } from '$lib/notes/types';

import vectorFile from '../../../../docs/blob-name.vectors.json';

import { mountMobileEditor, type MobileEditorHandle } from './mobile-editor';
import { HEADING_DIAL } from './prefs.svelte';

const VECTOR = vectorFile.vectors[0]!;
const PASTE = { note: () => 'spec-note' };

const PAN = 300;
const VISIBLE = 200;
const vp = { height: window.innerHeight, offsetTop: 0, scale: 1, width: window.innerWidth };
const stubbed = (['height', 'offsetTop', 'scale', 'width'] as const).map(
	(k) => [k, Object.getOwnPropertyDescriptor(VisualViewport.prototype, k)!] as const
);
for (const [k] of stubbed)
	Object.defineProperty(VisualViewport.prototype, k, { configurable: true, get: () => vp[k] });

function keyboard(keys: number, pan = 0) {
	Object.assign(vp, { height: window.innerHeight - keys, offsetTop: pan });
	window.visualViewport!.dispatchEvent(new Event('resize'));
}

// The module measures the keys as height lost from the resting viewport, so it
// must read that viewport first.
beforeEach(() => keyboard(0));

/** iOS can report `documentElement.clientHeight` as the visual viewport while
    the keys are up. */
function clientHeight(px: number) {
	Object.defineProperty(document.documentElement, 'clientHeight', {
		configurable: true,
		get: () => px
	});
}

afterEach(() => Reflect.deleteProperty(document.documentElement, 'clientHeight'));

afterAll(() => {
	for (const [k, desc] of stubbed) Object.defineProperty(VisualViewport.prototype, k, desc);
});

let host: HTMLElement | null = null;
let editor: MobileEditorHandle | null = null;
let ydoc: Y.Doc | null = null;
let awareness: Awareness | null = null;

function note(id: string, title: string): Note {
	return {
		id,
		title,
		body: '',
		tags: [],
		created_at: new Date(0).toISOString(),
		updated_at: new Date().toISOString()
	};
}

const TITLES: Note[] = [note('render-farm', 'render farm')];
// More matches for `[[z` than the list's 10em cap shows.
const MANY = Array.from({ length: 12 }, (_, i) => note(`zone-${i}`, `zone ${i}`));

function mount(
	initial = 'hello world',
	notes: Note[] = TITLES,
	at: { anchor?: number; apart?: boolean } = {}
) {
	ydoc = new Y.Doc();
	const text = ydoc.getText('content');
	if (initial) ydoc.transact(() => text.insert(0, initial), 'seed');
	awareness = new Awareness(ydoc);
	host = document.createElement('div');
	document.body.append(host);
	editor = mountMobileEditor(host, {
		collab: { text, awareness },
		paste: PASTE,
		completions: { notes: () => notes, self: '' },
		...at
	});
	const view = EditorView.findFromDOM(host)!;
	return {
		text,
		view,
		type: (at: number, insert: string) => view.dispatch({ changes: { from: at, insert } }),
		// The popup only opens on typed input; this is the transaction the OS
		// keyboard produces.
		typed: (at: number, insert: string) =>
			view.dispatch({
				changes: { from: at, insert },
				selection: { anchor: at + insert.length },
				userEvent: 'input.type'
			}),
		peer: (at: number, insert: string) =>
			ydoc!.transact(() => text.insert(at, insert), 'remote-peer'),
		gesture: (inputType: 'historyUndo' | 'historyRedo') =>
			view.contentDOM.dispatchEvent(
				new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
			),
		paste: (file: File) => {
			const data = new DataTransfer();
			data.items.add(file);
			view.contentDOM.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: data, cancelable: true })
			);
		}
	};
}

afterEach(async () => {
	keyboard(0);
	await wipeImages();
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
	awareness?.destroy();
	ydoc?.destroy();
	awareness = null;
	ydoc = null;
});

describe('a new paragraph at the end', () => {
	const PARA = 'para';

	it('draws the blank line above the caret and sends nothing until typed into', () => {
		const h = mount(PARA, TITLES, { anchor: PARA.length, apart: true });
		let updates = 0;
		ydoc!.on('update', () => updates++);
		// read the native caret; `coordsAtPos` measures the gap's row
		h.view.focus();
		const sel = document.getSelection()!;
		const caret = (sel.anchorNode!.childNodes[sel.anchorOffset] as Element).getBoundingClientRect();
		const line = h.view.contentDOM.querySelector('.cm-line')!.getBoundingClientRect();
		expect(caret.top).toBeGreaterThan(line.top + 1.5 * h.view.defaultLineHeight);
		expect(updates).toBe(0);
		h.typed(PARA.length, 'x');
		expect(h.text.toString()).toBe('para\n\nx');
		expect(updates).toBe(1);
	});

	const gap = (view: EditorView) => view.contentDOM.querySelector('.cm-line > div');

	it('closes the blank line on Backspace, and the next text continues the paragraph', async () => {
		const h = mount(PARA, TITLES, { apart: true });
		let updates = 0;
		ydoc!.on('update', () => updates++);
		h.view.focus();
		expect(gap(h.view)).not.toBeNull();
		await userEvent.keyboard('{Backspace}');
		expect(gap(h.view)).toBeNull();
		expect(h.view.state.selection.main.head).toBe(PARA.length);
		expect(updates).toBe(0);
		await userEvent.keyboard('x{Backspace}{Backspace}');
		expect(h.text.toString()).toBe('par');
	});

	it('leaves a delete a soft keyboard sends to the editor, which replays it as the key', () => {
		const h = mount(PARA, TITLES, { apart: true });
		const ev = new InputEvent('beforeinput', {
			inputType: 'deleteContentBackward',
			bubbles: true,
			cancelable: true
		});
		h.view.contentDOM.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(false);
		expect(gap(h.view)).not.toBeNull();
	});

	it('closes it and keeps an empty list marker above it', async () => {
		const h = mount('- a\n- ', TITLES, { apart: true });
		h.view.focus();
		await userEvent.keyboard('{Backspace}');
		expect(gap(h.view)).toBeNull();
		expect(h.text.toString()).toBe('- a\n- ');
	});

	it('puts the caret at the end of the last block of a note that ends in a newline', async () => {
		const h = mount('- item\n', TITLES, { apart: true });
		h.view.focus();
		await userEvent.keyboard('{Backspace}');
		expect(h.view.state.selection.main.head).toBe(6);
		await userEvent.keyboard('x');
		expect(h.text.toString()).toBe('- itemx\n');
	});

	it('deletes a selection that ends at the blank line', async () => {
		const h = mount(PARA, TITLES, { apart: true });
		h.view.focus();
		h.view.dispatch({ selection: { anchor: 1, head: PARA.length } });
		await userEvent.keyboard('{Backspace}');
		expect(h.text.toString()).toBe('p');
	});

	it('draws it again when an undo brings the deleted paragraph back and takes it away', async () => {
		const h = mount(PARA, TITLES, { apart: true });
		h.view.focus();
		h.typed(PARA.length, 'x');
		h.view.dispatch({ changes: { from: 4, to: 7 }, userEvent: 'delete.backward' });
		expect(gap(h.view)).toBeNull();
		ydoc!.transact(() => h.text.insert(4, '\n\nx'), 'remote-peer');
		ydoc!.transact(() => h.text.delete(4, 3), 'remote-peer');
		h.view.dispatch({ selection: { anchor: 4 } });
		expect(gap(h.view)).not.toBeNull();
		h.typed(PARA.length, 'y');
		expect(h.text.toString()).toBe('para\n\ny');
	});

	it('does not draw it again when its text is deleted back to the paragraph', async () => {
		const h = mount(PARA, TITLES, { apart: true });
		h.view.focus();
		await userEvent.keyboard('x');
		expect(h.text.toString()).toBe('para\n\nx');
		await userEvent.keyboard('{Backspace}{Backspace}{Backspace}');
		expect(h.text.toString()).toBe(PARA);
		expect(gap(h.view)).toBeNull();
		await userEvent.keyboard('{Backspace}');
		expect(h.text.toString()).toBe('par');
	});

	it('reuses an empty line already at the end', () => {
		const h = mount('para\n', TITLES, { anchor: 5, apart: true });
		h.typed(5, 'x');
		expect(h.text.toString()).toBe('para\n\nx');
	});

	it("doesn't write a second blank line when the caret goes back to the old end", () => {
		const h = mount(PARA, TITLES, { apart: true });
		h.typed(PARA.length, 'x');
		h.typed(PARA.length, '!');
		expect(h.text.toString()).toBe('para!\n\nx');
	});

	it('writes the blank line again after the undo gesture took it away', () => {
		const h = mount(PARA, TITLES, { apart: true });
		h.typed(PARA.length, 'x');
		h.gesture('historyUndo');
		expect(h.text.toString()).toBe(PARA);
		h.typed(PARA.length, 'y');
		expect(h.text.toString()).toBe('para\n\ny');
	});

	it("follows the end below a peer's text appended while it waits", () => {
		const h = mount(PARA, TITLES, { apart: true });
		h.peer(PARA.length, ' more');
		expect(h.view.state.selection.main.head).toBe('para more'.length);
		h.typed('para more'.length, 'x');
		expect(h.text.toString()).toBe('para more\n\nx');
	});

	it('is a plain caret at the anchor without it', () => {
		const h = mount(PARA, TITLES, { anchor: PARA.length });
		h.typed(PARA.length, 'x');
		expect(h.text.toString()).toBe('parax');
	});
});

describe('mountMobileEditor', () => {
	it('opens on the doc, and keystrokes land in it', () => {
		const h = mount();
		expect(h.view.state.doc.toString()).toBe('hello world');
		h.type(5, '!');
		expect(h.text.toString()).toBe('hello! world');
	});

	it('a peer’s mid-session edit merges into the open buffer', () => {
		const h = mount();
		h.peer(0, '> ');
		expect(h.view.state.doc.toString()).toBe('> hello world');
	});

	it('the undo gesture reverts this session’s edit, never the peer’s', () => {
		const h = mount('draft');
		h.type(5, ' mine');
		h.peer(0, 'theirs: ');
		expect(h.text.toString()).toBe('theirs: draft mine');
		h.gesture('historyUndo');
		expect(h.text.toString()).toBe('theirs: draft');
		h.gesture('historyRedo');
		expect(h.text.toString()).toBe('theirs: draft mine');
	});

	it('capitalizes sentences, and neither corrects nor underlines', () => {
		const el = mount().view.contentDOM;
		expect(el.getAttribute('autocapitalize')).toBe('sentences');
		expect(el.getAttribute('autocorrect')).toBe('off');
		expect(el.getAttribute('spellcheck')).toBe('false');
	});

	it('holds the 16px floor itself — contenteditable escapes base.css’s input rule', () => {
		mount();
		const scroller = host!.querySelector('.cm-scroller')!;
		expect(parseFloat(getComputedStyle(scroller).fontSize)).toBeGreaterThanOrEqual(16);
	});

	it('sets a heading at Heading size, and never under the floor', () => {
		const root = document.documentElement.style;
		onTestFinished(() => void root.removeProperty('--heading-scale'));
		root.setProperty('--heading-scale', '1');
		mount('# One\n\n### Three\n\ntext');
		const px = () =>
			[...host!.querySelectorAll('.cm-line')].map((l) => parseFloat(getComputedStyle(l).fontSize));
		const [one, , three, , text] = px();
		expect([one, three]).toEqual([21.25, 17.85]);
		root.setProperty('--heading-scale', HEADING_DIAL.scales[0]!);
		expect(px()[0]).toBeLessThan(one!);
		expect(px()[2]).toBe(16);
		expect(px()[4]).toBe(text);
	});

	it('a `[[` prefix offers the titles, and tapping one writes it with its `]]`', async () => {
		const h = mount('see ');
		h.typed(4, '[[r');
		// from the document, since the mount puts the popup on the body
		const row = await vi.waitUntil(() =>
			document.querySelector<HTMLElement>('.cm-tooltip-autocomplete li')
		);
		row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
		expect(h.text.toString()).toBe('see [[render farm]]');
	});

	it('a tap on the card, off any row, does not blur the editor', async () => {
		const h = mount('see ');
		h.typed(4, '[[r');
		const card = await vi.waitUntil(() =>
			document.querySelector<HTMLElement>('.cm-tooltip-autocomplete')
		);
		const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
		card.dispatchEvent(down);
		expect(down.defaultPrevented).toBe(true);
		expect(h.text.toString()).toBe('see [[r');
	});

	// Client rects exclude the pan, so the strip is 0..VISIBLE at any pan; a
	// non-zero PAN tests that. iOS can report either viewport as clientHeight.
	it.each([window.innerHeight, VISIBLE])(
		'opens into the strip the keys leave, never past either edge (clientHeight %i)',
		async (reported) => {
			const h = mount('see ', MANY);
			// too little room under the caret to open there, and too little over it
			// to open whole
			host!.style.marginTop = `${120 - h.view.coordsAtPos(0)!.top}px`;
			clientHeight(reported);
			keyboard(window.innerHeight - VISIBLE, PAN);
			h.typed(4, '[[z');
			// a tooltip off screen also passes the "above the caret" check
			const card = await vi.waitFor(() => {
				const el = document.querySelector<HTMLElement>('.cm-tooltip-autocomplete');
				const top = el?.style.top;
				expect(top, 'the popup was never placed on screen').toBeTruthy();
				expect(top).not.toBe('-10000px');
				return el!;
			});
			const caret = h.view.coordsAtPos(h.view.state.selection.main.head)!;
			const rect = card.getBoundingClientRect();
			expect(caret.bottom).toBeLessThan(VISIBLE);
			expect(caret.bottom + rect.height).toBeGreaterThan(VISIBLE);
			expect(rect.bottom).toBeLessThanOrEqual(caret.top);
			expect(rect.top).toBeGreaterThanOrEqual(0);
		}
	);

	// Nothing exceeds `Infinity`, so without the clientHeight guard the library
	// never flips or clamps, at any caret.
	it('with the keys down the strip is the screen, not `Infinity`', async () => {
		const h = mount('see ', MANY);
		host!.style.marginTop = `${120 - h.view.coordsAtPos(0)!.top}px`;
		clientHeight(VISIBLE);
		keyboard(0);
		h.typed(4, '[[z');
		const card = await vi.waitFor(() => {
			const el = document.querySelector<HTMLElement>('.cm-tooltip-autocomplete');
			expect(el?.style.top, 'the popup was never placed on screen').toBeTruthy();
			return el!;
		});
		const caret = h.view.coordsAtPos(h.view.state.selection.main.head)!;
		const rect = card.getBoundingClientRect();
		expect(caret.bottom + rect.height).toBeGreaterThan(VISIBLE);
		expect(rect.bottom).toBeLessThanOrEqual(VISIBLE);
		expect(rect.bottom).toBeLessThanOrEqual(caret.top);
	});

	const press = (view: EditorView, key: string) =>
		view.contentDOM.dispatchEvent(
			new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
		);
	// past the library's interaction delay, during which it ignores an accept
	const settle = () => new Promise((r) => setTimeout(r, 400));

	// On a phone, Return is the only way to open a line and there's no Esc to
	// close the popup first, so the popup must not take the key.
	it('Return opens a line with the popup up, it does not accept', async () => {
		const h = mount('see ');
		keyboard(300);
		h.typed(4, '[[r');
		await vi.waitUntil(() => document.querySelector('.cm-tooltip-autocomplete'));
		await settle();
		press(h.view, 'Enter');
		expect(h.text.toString()).toBe('see [[r\n');
	});

	it.each([
		['a bullet opens the next bullet', '- a', ['Enter'], '- a\n- '],
		['an empty second bullet ends the list', '- a', ['Enter', 'Enter'], '- a\n'],
		['an empty third bullet ends the list', '- a\n- b', ['Enter', 'Enter'], '- a\n- b\n'],
		['Return after the list opens a plain line', '- a', ['Enter', 'Enter', 'Enter'], '- a\n\n'],
		['a number opens the next number', '1. a', ['Enter'], '1. a\n2. '],
		['an empty second number ends the list', '1. a', ['Enter', 'Enter'], '1. a\n'],
		['a task opens an empty box', '- [ ] a', ['Enter'], '- [ ] a\n- [ ] '],
		['an empty second task ends the list', '- [ ] a', ['Enter', 'Enter'], '- [ ] a\n'],
		[
			'an empty nested bullet moves out a level',
			'- a\n  - b',
			['Enter', 'Enter'],
			'- a\n  - b\n- '
		],
		['a loose list stays loose', '- a\n\n- b', ['Enter'], '- a\n\n- b\n\n- '],
		['an empty bullet of a loose list ends it', '- a\n\n- b', ['Enter', 'Enter'], '- a\n\n- b\n\n'],
		['Backspace ends the list at an empty bullet', '- a', ['Enter', 'Backspace'], '- a\n'],
		['Backspace ends the list at an empty task', '- [ ] a', ['Enter', 'Backspace'], '- [ ] a\n'],
		['Backspace ends the list at an empty number', '1. a', ['Enter', 'Backspace'], '1. a\n'],
		['a word after the list stays', '- a', ['Enter', 'Enter', 'h', 'i', 'Enter'], '- a\nhi\n'],
		[
			'a word after a removed bullet stays',
			'- a',
			['Enter', 'Backspace', 'h', 'i', 'Enter'],
			'- a\nhi\n'
		],
		['a quote opens the next quoted line', '> a', ['Enter'], '> a\n> ']
	])('%s', (_, doc, keys, want) => {
		const h = mount(doc, TITLES, { anchor: doc.length });
		for (const key of keys) {
			if (key.length === 1) h.typed(h.view.state.selection.main.head, key);
			else press(h.view, key);
		}
		expect(h.text.toString()).toBe(want);
		expect(h.view.state.selection.main.head).toBe(want.length);
	});

	it.each([
		['pinch-zoomed', () => Object.assign(vp, { scale: 2 })],
		['rotated with the keys up', () => (keyboard(300), Object.assign(vp, { width: vp.width + 1 }))]
	])('Return opens a line with the popup up while %s', async (_, unsure) => {
		const { width, scale } = vp;
		try {
			const h = mount('see ');
			unsure();
			window.visualViewport!.dispatchEvent(new Event('resize'));
			h.typed(4, '[[r');
			await vi.waitUntil(() => document.querySelector('.cm-tooltip-autocomplete'));
			await settle();
			press(h.view, 'Enter');
			expect(h.text.toString()).toBe('see [[r\n');
		} finally {
			Object.assign(vp, { width, scale });
		}
	});

	it('takes the keys again once a rotated keyboard is seen to close', async () => {
		const { width } = vp;
		try {
			const h = mount('see ');
			keyboard(300);
			Object.assign(vp, { width: width + 1 });
			keyboard(300);
			keyboard(0);
			h.typed(4, '[[r');
			await vi.waitUntil(() => document.querySelector('.cm-tooltip-autocomplete'));
			await settle();
			press(h.view, 'Enter');
			expect(h.text.toString()).toBe('see [[render farm]]');
		} finally {
			Object.assign(vp, { width });
		}
	});

	it('with the software keys down, the arrows walk the rows and Enter accepts', async () => {
		const h = mount('see ', MANY);
		h.typed(4, '[[z');
		await vi.waitUntil(() => document.querySelector('.cm-tooltip-autocomplete'));
		await settle();
		const rows = () => [...document.querySelectorAll('.cm-tooltip-autocomplete li')];
		const selected = () => rows().findIndex((li) => li.hasAttribute('aria-selected'));
		expect(selected()).toBe(0);
		press(h.view, 'ArrowDown');
		expect(selected()).toBe(1);
		const title = rows()[1]!.querySelector('.cm-completionLabel')!.textContent;
		press(h.view, 'Enter');
		expect(h.text.toString()).toBe(`see [[${title}]]`);
	});

	it('a pasted image lands its reference in the doc', async () => {
		const h = mount('');
		// With a server, the pass that ends every paste could take the note out
		// of the item read below.
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
		h.paste(
			new File([Uint8Array.from(atob(VECTOR.bytes_b64), (c) => c.charCodeAt(0))], 'x', {
				type: VECTOR.type
			})
		);
		await vi.waitFor(() => expect(h.text.toString()).toBe(`![](${VECTOR.expected_name})`));
		const items = await readItems();
		expect(items.map((item) => [item.name, Object.keys(item.notes)])).toEqual([
			[VECTOR.expected_name, ['spec-note']]
		]);
	});

	it('the plain arm reports the buffer after every change', () => {
		const seen: string[] = [];
		host = document.createElement('div');
		document.body.append(host);
		editor = mountMobileEditor(host, {
			paste: PASTE,
			onInput: (t) => seen.push(t)
		});
		const view = EditorView.findFromDOM(host)!;
		expect(host.querySelector('.cm-placeholder')?.textContent).toBe('write…');
		view.dispatch({ changes: { from: 0, insert: 'a thought' } });
		view.dispatch({ changes: { from: 9, insert: ', half' } });
		expect(seen).toEqual(['a thought', 'a thought, half']);
	});

	it('the plain arm opens on its text and writes a new paragraph with the first input', () => {
		const seen: string[] = [];
		host = document.createElement('div');
		document.body.append(host);
		editor = mountMobileEditor(host, {
			paste: PASTE,
			doc: 'para',
			apart: true,
			onInput: (t) => seen.push(t)
		});
		const view = EditorView.findFromDOM(host)!;
		expect(view.state.selection.main.head).toBe(4);
		view.dispatch({
			changes: { from: 4, insert: 'x' },
			selection: { anchor: 5 },
			userEvent: 'input.type'
		});
		expect(seen).toEqual(['para\n\nx']);
	});

	it('destroy unmounts the view and ends the session', () => {
		const h = mount();
		editor!.destroy();
		editor = null;
		expect(host!.querySelector('.cm-editor')).toBeNull();
		expect(() => h.peer(0, 'late')).not.toThrow();
	});
});
