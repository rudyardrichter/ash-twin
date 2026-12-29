import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NotePane from '$lib/components/NotePane.svelte';
import { installKpCopy, SOURCE_TYPE } from '$lib/notes/kp-copy';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import { mountBlockEditor, type BlockEditorHandle } from './block-editor';
import { mountParaEditor } from './para-editor';
import { prefs } from './prefs.svelte';
import { app, type NotePaneState } from './state.svelte';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));
// a mounted pane opens a socket for its note; there is no server here
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	spliceBody: () => false
}));

let wrap: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;
let uninstall: (() => void) | null = null;
/** Clipboard events that reached the body. */
let reached = 0;

afterEach(() => {
	reached = 0;
	editor?.destroy();
	editor = null;
	uninstall?.();
	uninstall = null;
	wrap?.remove();
	wrap = null;
	document.getSelection()?.removeAllRanges();
});

/** A host inside a stand-in for the note's body, with the body's copy listener. */
function host(): HTMLElement {
	wrap = document.createElement('div');
	document.body.append(wrap);
	uninstall = installKpCopy(wrap);
	wrap.addEventListener('copy', () => reached++);
	wrap.addEventListener('cut', () => reached++);
	const el = document.createElement('div');
	el.style.cssText = 'width: 400px; font: 16px monospace';
	wrap.append(el);
	return el;
}

const noop = { paste: { note: () => 'spec-note' }, onExit() {}, onRange() {}, onIntent() {} };

type ClipType = 'copy' | 'cut' | 'paste';

interface Opened {
	/** Selects `a` to `b`, offsets into the doc. */
	select(a: number, b: number): void;
	fire(type: ClipType, data?: DataTransfer): { event: ClipboardEvent; data: DataTransfer };
	buffer(): string;
	undo(): void;
}

function block(doc: string, from: number, to: number, prefix = 0, item = false): Opened {
	const el = host();
	editor = mountBlockEditor(el, { ...noop, doc, from, to, prefix, item, caret: from + prefix });
	const view = EditorView.findFromDOM(el)!;
	return {
		select: (a, b) => view.dispatch({ selection: { anchor: a, head: b } }),
		fire: (type, data = new DataTransfer()) => {
			const event = new ClipboardEvent(type, {
				clipboardData: data,
				bubbles: true,
				cancelable: true
			});
			view.contentDOM.dispatchEvent(event);
			return { event, data };
		},
		buffer: () => editor!.buffer(),
		undo: () => undo(view)
	};
}

function para(doc: string, from: number, to: number): Opened {
	const el = host();
	editor = mountParaEditor(el, {
		...noop,
		doc,
		from,
		to,
		caret: from,
		measure: (s: string) => s.length * 10
	});
	/** The DOM point `n` characters into the painted text. */
	const point = (n: number): [Node, number] => {
		const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		let left = n;
		for (let t = walk.nextNode() as Text | null; t; t = walk.nextNode() as Text | null) {
			if (!t.parentElement?.closest('.kp-line')) continue;
			if (left <= t.length) return [t, left];
			left -= t.length;
		}
		return [el, 0];
	};
	return {
		select: (a, b) =>
			document.getSelection()!.setBaseAndExtent(...point(a - from), ...point(b - from)),
		fire: (type, data = new DataTransfer()) => {
			const event = new ClipboardEvent(type, {
				clipboardData: data,
				bubbles: true,
				cancelable: true
			});
			el.dispatchEvent(event);
			return { event, data };
		},
		buffer: () => editor!.buffer(),
		undo: () =>
			el.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'historyUndo',
					bubbles: true,
					cancelable: true
				})
			)
	};
}

const html = (data: DataTransfer) =>
	new DOMParser().parseFromString(data.getData('text/html'), 'text/html').body;

describe.each([
	['the block editor', block],
	['the paragraph editor', para]
] as const)('a copy from a paragraph in %s', (_name, open) => {
	const DOC = 'a **bold** word';

	it('writes the source twice and its rendering once, inside the mark', () => {
		const h = open(DOC, 0, DOC.length);
		h.select(2, DOC.length);
		const { event, data } = h.fire('copy');
		expect(event.defaultPrevented).toBe(true);
		expect(reached).toBe(0);
		expect(data.getData('text/plain')).toBe('**bold** word');
		expect(data.getData(SOURCE_TYPE)).toBe('**bold** word');
		const root = html(data);
		expect(root.children).toHaveLength(1);
		expect(root.firstElementChild!.hasAttribute('data-ashtwin')).toBe(true);
		expect(root.firstElementChild!.innerHTML).toContain('<strong>bold</strong> word');
	});

	it('copies a wikilink as its text', () => {
		const doc = 'see [[Evergreen notes]]';
		const h = open(doc, 0, doc.length);
		h.select(4, doc.length);
		const { data } = h.fire('copy');
		expect(data.getData('text/plain')).toBe('[[Evergreen notes]]');
		expect(html(data).textContent).toBe('Evergreen notes');
		expect(html(data).querySelector('a')).toBeNull();
	});

	it('cuts the selection as one undo step', () => {
		const h = open(DOC, 0, DOC.length);
		h.select(2, DOC.length);
		const { data } = h.fire('cut');
		expect(reached).toBe(0);
		expect(data.getData(SOURCE_TYPE)).toBe('**bold** word');
		expect(data.getData('text/html')).toContain('<strong>bold</strong>');
		expect(h.buffer()).toBe('a ');
		h.undo();
		expect(h.buffer()).toBe(DOC);
	});

	it('leaves an empty selection as it was', () => {
		const h = open(DOC, 0, DOC.length);
		h.select(3, 3);
		const { data } = h.fire('copy');
		expect(data.getData(SOURCE_TYPE)).toBe('');
		expect(data.getData('text/html')).toBe('');
	});
});

describe('a copy from the block editor', () => {
	it('renders a selection in a list item as a paragraph', () => {
		const doc = '- one';
		const h = block(doc, 0, doc.length, 2, true);
		h.select(2, 5);
		const { data } = h.fire('copy');
		expect(data.getData('text/plain')).toBe('one');
		expect(data.getData(SOURCE_TYPE)).toBe('one');
		expect(html(data).firstElementChild!.innerHTML).toBe('<p>one</p>');
	});

	it('renders code lines selected inside a code block as one', () => {
		const doc = '```js\nlet x = 1 < 2;\n```';
		const h = block(doc, 0, doc.length);
		h.select(6, 20);
		const { data } = h.fire('copy');
		expect(data.getData('text/plain')).toBe('let x = 1 < 2;');
		expect(html(data).querySelector('pre')!.textContent).toBe('let x = 1 < 2;');
	});

	it("doesn't render a fence for a selection that runs through the closing one", () => {
		const doc = '```js\nlet x = 1 < 2;\n```';
		const h = block(doc, 0, doc.length);
		h.select(6, doc.length);
		const { data } = h.fire('copy');
		expect(data.getData('text/plain')).toBe('let x = 1 < 2;\n```');
		expect(html(data).querySelector('pre')!.textContent).toBe('let x = 1 < 2;');
	});
});

describe('a copy from the rendered note', () => {
	const NOTE: Note = {
		id: 'n1',
		title: 'copy fixture',
		body: 'Para with **bold**.\n\n- one\n- two\n  - nested\n\nPara with bold.',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};
	let pane: ReturnType<typeof mount> | null = null;

	function open(closed: number[] = [], body = NOTE.body) {
		notes.all = [{ ...NOTE, body }];
		app.mode = 'reader';
		app.surface = null;
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed }];
		app.focus = 0;
		wrap = document.createElement('div');
		wrap.style.width = '700px';
		document.body.append(wrap);
		pane = mount(NotePane, {
			target: wrap,
			props: { pane: app.panes[0] as NotePaneState, width: 700 }
		});
		flushSync();
	}

	const stop = (n: number) => wrap!.querySelector<HTMLElement>(`[data-stop="${n}"]`)!;

	function firstText(el: Element): Text {
		const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		for (let t = walk.nextNode(); t; t = walk.nextNode())
			if (t.textContent?.trim()) return t as Text;
		throw new Error('the element has no text');
	}

	const textOf = (n: number) => firstText(stop(n));

	function copy(a: Text, aOff: number, b: Text, bOff: number): DataTransfer {
		document.getSelection()!.setBaseAndExtent(a, aOff, b, bOff);
		const data = new DataTransfer();
		a.parentElement!.dispatchEvent(
			new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })
		);
		return data;
	}

	beforeEach(() => prefs.set('vim', 'off'));
	afterEach(() => {
		if (pane) void unmount(pane);
		pane = null;
	});

	it('writes the source of a whole paragraph', () => {
		open();
		const range = document.createRange();
		range.selectNodeContents(stop(0));
		document.getSelection()!.removeAllRanges();
		document.getSelection()!.addRange(range);
		const data = new DataTransfer();
		stop(0).dispatchEvent(
			new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })
		);
		expect(data.getData(SOURCE_TYPE)).toBe('Para with **bold**.');
		expect(data.getData('text/plain')).toBe('Para with bold.');
	});

	it('writes the source of whole items, and their markers in the text', () => {
		open();
		const two = textOf(2);
		const data = copy(textOf(1), 0, two, two.length);
		expect(data.getData(SOURCE_TYPE)).toBe('- one\n- two');
		expect(data.getData('text/plain')).toBe('- one\n- two');
	});

	it('numbers ordered items once and writes boxes, from the drawn list', () => {
		open([], '1. x\n2. y\n\n- [x] done\n- [ ] open');
		const y = textOf(1);
		expect(copy(textOf(0), 0, y, y.length).getData('text/plain')).toBe('1. x\n2. y');
		const label = wrap!.querySelector('.ordmark')!.firstChild as Text;
		expect(copy(label, 0, y, y.length).getData('text/plain')).toBe('1. x\n2. y');
		const last = textOf(3);
		const data = copy(textOf(2), 0, last, last.length);
		expect(data.getData('text/plain')).toBe('- [x] done\n- [ ] open');
		expect(data.getData(SOURCE_TYPE)).toBe('- [x] done\n- [ ] open');
	});

	it("doesn't write source for a part of a paragraph", () => {
		open();
		const para = textOf(4);
		const data = copy(para, 5, para, 9);
		expect(data.getData('text/plain')).toBe('with');
		expect(data.getData(SOURCE_TYPE)).toBe('');
	});

	it("doesn't write source for an item whose nested items a shut fold hides", () => {
		open([3]);
		const two = textOf(2);
		const data = copy(two, 0, two, two.length);
		expect(data.getData('text/plain')).toBe('two');
		expect(data.getData(SOURCE_TYPE)).toBe('');
	});

	function pasteInBlock(data: DataTransfer): string {
		void unmount(pane!);
		pane = null;
		wrap!.remove();
		const h = block('', 0, 0);
		h.fire('paste', data);
		return h.buffer();
	}

	it('pastes into a block as the source of the blocks that it copied', () => {
		open();
		const two = textOf(2);
		const data = copy(textOf(0), 0, two, two.length);
		expect(html(data).querySelector('strong')!.textContent).toBe('bold');
		expect(pasteInBlock(data)).toBe('Para with **bold**.\n\n- one\n- two');
	});

	it('pastes a part of a paragraph as its text, with no mark from the HTML', () => {
		open();
		const bold = firstText(stop(0).querySelector('strong')!);
		const data = copy(textOf(0), 5, bold, bold.length);
		expect(html(data).querySelector('strong')!.textContent).toBe('bold');
		expect(pasteInBlock(data)).toBe('with bold');
	});
});
