import { redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isMac } from '$lib/dom';
import { lineStart, setApart } from '$lib/notes/edit';
import { fakePeer } from '$lib/notes/fake-peers';

import type { CollabTarget } from './editor-core';
import {
	mountBlockEditor,
	type BlockEditorHandle,
	type BlockEditorOpts,
	type BlockIntent
} from './block-editor';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));

const DOC = 'intro para\n\n- a\n  - a1\n- b\n\ntail';
/** `- a`: line 2, doc offsets 12..15, marker `- `. */
const ITEM = { from: 12, to: 15, prefix: 2, item: true };
/** `intro para`: line 0. */
const PARA = { from: 0, to: 10, prefix: 0, item: false };

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

interface Harness {
	intents: BlockIntent[];
	exits: string[];
	ranges: [number, number][];
	blank(): boolean;
	view: EditorView;
	key(name: string, init?: KeyboardEventInit): KeyboardEvent;
	/** Dispatches `text` as a user-event transaction, as a real keystroke would. */
	type(text: string): void;
	shown(): string;
	caret(): number;
	buffer(): string;
}

function mount(
	opts: Partial<BlockEditorOpts> & Pick<BlockEditorOpts, 'from' | 'to'>,
	pane = false
): Harness {
	host = document.createElement('div');
	host.style.width = '400px';
	if (pane) {
		host.className = 'body';
		host.style.height = '300px';
		host.style.scrollPaddingBottom = '32px';
	}
	document.body.append(host);
	const intents: BlockIntent[] = [];
	const exits: string[] = [];
	const ranges: [number, number][] = [];
	let blank = false;
	editor = mountBlockEditor(host, {
		doc: DOC,
		paste: { note: () => 'spec-note' },
		prefix: 0,
		item: false,
		caret: 0,
		onExit: (b) => exits.push(b),
		onRange: (l, e, b) => {
			ranges.push([l, e]);
			blank = b;
		},
		onIntent: (i) => intents.push(i),
		...opts
	});
	const view = EditorView.findFromDOM(host)!;
	const content = host.querySelector<HTMLElement>('.cm-content')!;
	return {
		intents,
		blank: () => blank,
		exits,
		ranges,
		view,
		key: (name, init = {}) => {
			const ev = new KeyboardEvent('keydown', {
				key: name,
				bubbles: true,
				cancelable: true,
				...init
			});
			content.dispatchEvent(ev);
			return ev;
		},
		type: (text) => view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' }),
		// a replaced range leaves a zero-width space behind
		shown: () => content.textContent.replaceAll(String.fromCharCode(0x200b), ''),
		caret: () => view.state.selection.main.head,
		buffer: () => editor!.buffer()
	};
}

/** The Edit menu's Undo or Redo. */
function menu(h: Harness, inputType: 'historyUndo' | 'historyRedo') {
	const ev = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
	h.view.contentDOM.dispatchEvent(ev);
}

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
});

describe('the shown block', () => {
	it('renders the block and nothing around it, the marker included', () => {
		const h = mount({ ...ITEM, caret: 15 });
		expect(h.shown()).toBe('a');
		expect(h.buffer()).toBe(DOC);
	});

	it('shows a paragraph whole', () => {
		const h = mount(PARA);
		expect(h.shown()).toBe('intro para');
	});
});

describe('the heading mark', () => {
	const level = () => /cm-h([1-6])/.exec(host!.querySelector('.cm-line')!.className)?.[1];

	it('is on a heading that has text before it, by its level', () => {
		mount({ doc: 'lead\n\n## two', from: 6, to: 12 });
		expect(level()).toBe('2');
	});

	it('is not on an item whose text starts with # marks', () => {
		mount({ doc: '- # a', from: 0, to: 5, prefix: 2, item: true });
		expect(level()).toBeUndefined();
	});

	it('is not on an unwritten block below a heading', () => {
		mount({ doc: '# a', from: 3, to: 3, apart: true });
		expect(level()).toBeUndefined();
	});

	it('is not on a paragraph below a heading', () => {
		mount({ doc: '# a\n\ntail', from: 5, to: 9 });
		expect(level()).toBeUndefined();
	});

	it('goes when an undo takes the marks, and the bounds are past the end', () => {
		const h = mount({ doc: '# a', from: 0, to: 3, caret: 3 });
		expect(level()).toBe('1');
		h.view.dispatch({ changes: { from: 0, to: 3 } });
		expect(level()).toBeUndefined();
	});
});

describe('the caret', () => {
	it('opens where asked, clamped into the block', () => {
		expect(mount({ ...ITEM, caret: 15 }).caret()).toBe(15);
		expect(mount({ ...ITEM, caret: 0 }).caret()).toBe(14);
		expect(mount({ ...ITEM, caret: 999 }).caret()).toBe(15);
	});

	it('cannot be moved out of the block', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.view.dispatch({ selection: { anchor: 0 } });
		expect(h.caret()).toBe(14);
		h.view.dispatch({ selection: { anchor: 3, head: DOC.length } });
		expect(h.view.state.selection.main.from).toBe(14);
		expect(h.view.state.selection.main.to).toBe(15);
	});

	it('lands by pointer x on the first or last row', () => {
		expect(mount({ ...PARA, caret: { x: 0, edge: 'top' } }).caret()).toBe(0);
		expect(mount({ ...PARA, caret: { x: 5000, edge: 'bottom' } }).caret()).toBe(10);
	});
});

describe('edits', () => {
	it('land inside the block and report its lines', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.type('x');
		expect(h.buffer()).toBe(DOC.replace('- a\n', '- ax\n'));
		expect(h.shown()).toBe('ax');
		expect(h.ranges.at(-1)).toEqual([2, 2]);
	});

	it('outside the block are dropped, the hidden marker included', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.view.dispatch({ changes: { from: 3, insert: 'X' }, userEvent: 'input.type' });
		h.view.dispatch({ changes: { from: 13, to: 14 }, userEvent: 'delete.backward' });
		h.view.dispatch({ changes: { from: 15, to: 16 }, userEvent: 'delete.forward' });
		expect(h.buffer()).toBe(DOC);
	});

	it('from outside a user event go through, a peer being one', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.view.dispatch({ changes: { from: 0, insert: 'X' } });
		expect(h.buffer()).toBe('X' + DOC);
		expect(h.ranges.at(-1)).toEqual([2, 2]);
	});

	it('turn a newline in an item into a space', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.type('\nmore');
		expect(h.buffer()).toBe(DOC.replace('- a\n', '- a more\n'));
	});

	it('keep the newline of Shift+Enter in a paragraph, whose lines then grow', () => {
		const h = mount({ ...PARA, caret: 5 });
		expect(h.key('Enter', { shiftKey: true }).defaultPrevented).toBe(true);
		expect(h.buffer()).toBe('intro\n para\n\n- a\n  - a1\n- b\n\ntail');
		expect(h.ranges.at(-1)).toEqual([0, 1]);
		expect(h.shown()).toBe('intro para');
		expect(h.intents).toEqual([]);
	});
});

describe('a new block inside the note', () => {
	const MID = { from: 10, to: 10, caret: 10, apart: true };
	const WRITTEN = DOC.replace('intro para', 'intro para\n\nx');

	it('shows nothing and writes nothing until typed into', () => {
		const h = mount(MID);
		expect(h.shown()).toBe('');
		h.key('Escape');
		expect(h.exits).toEqual([DOC]);
	});

	it('writes the blank line above it with the first input, on a line of its own', () => {
		const h = mount(MID);
		h.type('x');
		expect(h.buffer()).toBe(WRITTEN);
		expect(h.shown()).toBe('x');
		expect(h.ranges.at(-1)).toEqual([2, 2]);
		h.type('y');
		expect(h.buffer()).toBe(WRITTEN.replace('x', 'xy'));
		expect(h.shown()).toBe('xy');
	});

	it('writes a blank line below it too, above a block on the very next line', () => {
		const doc = '# head\ntext';
		const h = mount({ doc, from: 6, to: 6, caret: 6, apart: true });
		h.type('x');
		expect(h.buffer()).toBe('# head\n\nx\n\ntext');
		expect(h.shown()).toBe('x');
		undo(h.view);
		expect(h.buffer()).toBe(doc);
		expect(h.shown()).toBe('');
	});

	it('takes back both blank lines once emptied', () => {
		const doc = '# head\ntext';
		const h = mount({ doc, from: 6, to: 6, caret: 6, apart: true });
		h.type('x');
		h.view.dispatch({ changes: { from: 8, to: 9 }, userEvent: 'delete.backward' });
		h.key('Escape');
		expect(h.exits).toEqual([doc]);
	});

	it('takes back both blank lines after an undo and a redo', () => {
		const doc = '# head\ntext';
		const h = mount({ doc, from: 6, to: 6, caret: 6, apart: true });
		h.type('x');
		undo(h.view);
		redo(h.view);
		expect(h.buffer()).toBe('# head\n\nx\n\ntext');
		h.view.dispatch({ changes: { from: 8, to: 9 }, userEvent: 'delete.backward' });
		h.key('Escape');
		expect(h.exits).toEqual([doc]);
	});

	it('reads as the note was while emptied, with no exit', () => {
		const doc = '# head\ntext';
		const h = mount({ doc, from: 6, to: 6, caret: 6, apart: true });
		h.type('x');
		h.view.dispatch({ changes: { from: 8, to: 9 }, userEvent: 'delete.backward' });
		expect(h.buffer()).toBe(doc);
		h.type('y');
		expect(h.buffer()).toBe('# head\n\ny\n\ntext');
	});

	it('keeps a blank line that was there before it', () => {
		const doc = '# head\n\ntext';
		const h = mount({ doc, from: 6, to: 6, caret: 6, apart: true });
		h.type('x');
		expect(h.buffer()).toBe('# head\n\nx\n\ntext');
		h.view.dispatch({ changes: { from: 8, to: 9 }, userEvent: 'delete.backward' });
		h.key('Escape');
		expect(h.exits).toEqual([doc]);
	});

	it('writes the blank line below with no lead left to write', () => {
		const h = mount({ doc: 'a\n\n\nb', from: 3, to: 3, caret: 3, apart: true });
		h.type('x');
		expect(h.buffer()).toBe('a\n\nx\n\nb');
		expect(h.shown()).toBe('x');
	});

	it('writes the blank lines setApart writes for text typed before it mounts', () => {
		const docs = [
			[DOC, 10],
			[DOC, DOC.length],
			['# head\ntext', 6],
			['# head\n\ntext', 6]
		] as const;
		for (const [doc, at] of docs) {
			editor?.destroy();
			host?.remove();
			const h = mount({ doc, from: at, to: at, caret: at, apart: true });
			h.type('x');
			const line = h.ranges.at(-1)![0];
			const early = setApart(doc, line);
			const start = lineStart(early, line);
			expect(h.buffer()).toBe(early.slice(0, start) + 'x' + early.slice(start));
		}
	});

	it('writes its blank line again after an undo took it away', () => {
		const h = mount(MID);
		h.type('x');
		undo(h.view);
		expect(h.buffer()).toBe(DOC);
		expect(h.shown()).toBe('');
		expect(h.ranges.at(-1)).toEqual([2, 2]);
		h.type('y');
		expect(h.buffer()).toBe(WRITTEN.replace('x', 'y'));
		redo(h.view);
		expect(h.shown()).toBe('y');
	});

	it('takes back its blank line once emptied, and can be typed into again', () => {
		const h = mount(MID);
		h.type('x');
		expect(h.blank()).toBe(false);
		h.view.dispatch({ changes: { from: 12, to: 13 }, userEvent: 'delete.backward' });
		expect(h.shown()).toBe('');
		expect(h.blank()).toBe(true);
		h.key('ArrowUp');
		expect(h.intents).toEqual([{ kind: 'leave', dir: 'up', x: expect.any(Number) }]);
		expect(h.buffer()).toBe(DOC);
		expect(h.ranges.at(-1)).toEqual([2, 2]);
		h.type('z');
		expect(h.buffer()).toBe(WRITTEN.replace('x', 'z'));
		expect(h.shown()).toBe('z');
	});

	it('takes Enter while empty as an intent, writing nothing', () => {
		const h = mount(MID);
		expect(h.key('Enter').defaultPrevented).toBe(true);
		expect(h.intents).toEqual([{ kind: 'enter', at: 0 }]);
		expect(h.buffer()).toBe(DOC);
	});
});

describe('a new block at the end', () => {
	const END = { from: DOC.length, to: DOC.length, caret: DOC.length, apart: true };

	it('shows nothing and writes nothing until typed into', () => {
		const h = mount(END);
		expect(h.shown()).toBe('');
		h.key('Escape');
		expect(h.exits).toEqual([DOC]);
	});

	it('writes the blank line above it with the first input, and only then', () => {
		const h = mount(END);
		h.type('x');
		expect(h.buffer()).toBe(DOC + '\n\nx');
		expect(h.shown()).toBe('x');
		expect(h.ranges.at(-1)).toEqual([8, 8]);
		h.type('y');
		expect(h.buffer()).toBe(DOC + '\n\nxy');
	});

	it('writes it again after an undo took it away', () => {
		const h = mount(END);
		h.type('x');
		undo(h.view);
		expect(h.buffer()).toBe(DOC);
		h.type('y');
		expect(h.buffer()).toBe(DOC + '\n\ny');
		expect(h.shown()).toBe('y');
	});

	it('keeps its own line through an undo and a redo, never the line above', () => {
		const h = mount(END);
		h.type('x');
		undo(h.view);
		expect(h.ranges.at(-1)).toEqual([8, 8]);
		expect(h.shown()).toBe('');
		redo(h.view);
		expect(h.buffer()).toBe(DOC + '\n\nx');
		expect(h.shown()).toBe('x');
		expect(h.ranges.at(-1)).toEqual([8, 8]);
	});

	it('takes back its blank line once emptied, so leaving it writes nothing', () => {
		const h = mount(END);
		h.type('x');
		const at = DOC.length + 2;
		h.view.dispatch({ changes: { from: at, to: at + 1 }, userEvent: 'delete.backward' });
		expect(h.view.state.doc.toString()).toBe(DOC + '\n\n');
		h.key('Escape');
		expect(h.exits).toEqual([DOC]);
	});

	it('counts the newlines an input opens with toward the blank line', () => {
		const h = mount(END);
		h.type('\nx');
		expect(h.buffer()).toBe(DOC + '\n\nx');
	});

	it('takes Enter while empty without writing, nor continuing the list above', () => {
		const list = '- a\n- b';
		const h = mount({
			doc: list,
			from: list.length,
			to: list.length,
			caret: list.length,
			apart: true
		});
		expect(h.key('Enter').defaultPrevented).toBe(true);
		expect(h.buffer()).toBe(list);
		h.type('x');
		expect(h.buffer()).toBe(list + '\n\nx');
		expect(h.shown()).toBe('x');
	});
});

describe('formatting', () => {
	const meta = { metaKey: true };

	it('⌘B wraps the selection and keeps it selected, and ⌘B again unwraps it', () => {
		const h = mount({ ...PARA });
		h.view.dispatch({ selection: { anchor: 0, head: 5 } });
		expect(h.key('b', meta).defaultPrevented).toBe(true);
		expect(h.buffer().slice(0, 14)).toBe('**intro** para');
		expect(editor!.formats()).toEqual({ marks: ['strong'], kind: 'p' });
		h.key('b', meta);
		expect(h.buffer()).toBe(DOC);
	});

	it('⌘I opens an empty pair, and from the end of what is typed in it steps out', () => {
		const h = mount({ ...PARA, caret: 10 });
		h.key('i', meta);
		h.type('x');
		h.key('i', meta);
		h.type('y');
		expect(h.shown()).toBe('intro para*x*y');
	});

	it('keeps a mark inside the block, the hidden marker untouched', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.view.dispatch({ selection: { anchor: 14, head: 15 } });
		editor!.format('code');
		expect(h.buffer()).toBe(DOC.replace('- a\n', '- `a`\n'));
		expect(editor!.formats().kind).toBe('ul');
	});

	it('⌘B starts bold in a new empty block', () => {
		const h = mount({ from: DOC.length, to: DOC.length, caret: DOC.length, apart: true });
		h.key('b', meta);
		h.type('x');
		expect(h.shown()).toBe('**x**');
	});

	it('a block kind is an intent, with the caret past the hidden marker', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.key('2', { ...meta, altKey: true, code: 'Digit2' });
		expect(h.intents).toEqual([{ kind: 'block', to: 'h2', at: 1 }]);
		expect(h.buffer()).toBe(DOC);
	});
});

describe('the web link command', () => {
	const caretText = (h: ReturnType<typeof mount>) => {
		const at = h.view.state.selection.main.head;
		return h.buffer().slice(0, at) + '^' + h.buffer().slice(at);
	};
	const linked = (over: Partial<BlockEditorOpts> = {}) => {
		const h = mount({ ...PARA, ...over });
		h.view.dispatch({ selection: { anchor: 0, head: 5 } });
		editor!.format('extlink');
		return h;
	};

	it('links the selection, and Enter leaves the link without splitting the block', () => {
		const h = linked();
		expect(caretText(h)).toBe(DOC.replace('intro', '[intro](https://^)'));
		h.type('ex.com');
		h.key('Enter');
		expect(caretText(h)).toBe(DOC.replace('intro', '[intro](https://ex.com)^'));
		expect(h.intents).toEqual([]);
		h.key('Enter');
		expect(h.intents.map((i) => i.kind)).toEqual(['enter']);
	});

	it('fills the address from a pasted URL', () => {
		const h = linked();
		const data = new DataTransfer();
		data.setData('text/plain', 'https://ex.com/a');
		h.view.contentDOM.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
		);
		expect(caretText(h)).toBe(DOC.replace('intro', '[intro](https://ex.com/a)^'));
	});

	it('Esc takes an empty link back, and the next Esc ends the session', () => {
		const h = linked();
		h.key('Escape');
		expect(h.buffer()).toBe(DOC);
		expect(h.exits).toEqual([]);
		h.key('Escape');
		expect(h.exits).toEqual([DOC]);
	});

	it('gives back a selected URL as it was, on Esc and from the command', () => {
		const url = 'https://ex.com/a_%28b%29|c';
		for (const cancel of [
			(h: ReturnType<typeof mount>) => void h.key('Escape'),
			() => editor!.format('extlink')
		]) {
			const h = mount({ doc: url, from: 0, to: url.length, caret: 0 });
			h.view.dispatch({ selection: { anchor: 0, head: url.length } });
			editor!.format('extlink');
			expect(h.buffer()).toBe('[](https://ex.com/a_%28b%29%7Cc)');
			cancel(h);
			expect(h.buffer()).toBe(url);
			editor!.destroy();
		}
	});

	it('knows the link after an edit before it', () => {
		const doc = 'the docs';
		const h = mount({ doc, from: 0, to: doc.length, caret: 0 });
		h.view.dispatch({ selection: { anchor: 4, head: 8 } });
		editor!.format('extlink');
		h.view.dispatch({ changes: { from: 0, insert: 'see ' } });
		h.key('Escape');
		expect(h.buffer()).toBe('see the docs');
		expect(h.exits).toEqual([]);
	});

	it('knows the link again after undo and redo', () => {
		const doc = 'the docs';
		const h = mount({ doc, from: 0, to: doc.length, caret: 0 });
		h.view.dispatch({ selection: { anchor: 4, head: 8 } });
		editor!.format('extlink');
		const mod = isMac() ? { metaKey: true } : { ctrlKey: true };
		h.key('z', mod);
		expect(h.buffer()).not.toContain('](');
		h.key('z', { ...mod, shiftKey: true });
		expect(h.buffer()).toContain('](https://)');
		h.view.dispatch({ selection: { anchor: 19 } });
		h.key('Escape');
		expect(h.buffer()).toBe(doc);
		expect(h.exits).toEqual([]);
	});

	it('leaves a link typed by hand alone', () => {
		const doc = '(see [x](https://)';
		const h = mount({ doc, from: 0, to: doc.length, caret: doc.length - 1 });
		h.key('Escape');
		expect(h.exits).toEqual([doc]);
	});

	it('leaves the address of a link in a list item on Enter, and makes no item', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.view.dispatch({ selection: { anchor: 14, head: 15 } });
		editor!.format('extlink');
		h.type('ex.com');
		h.key('Enter');
		expect(h.buffer()).toBe(DOC.replace('- a\n', '- [a](https://ex.com)\n'));
		expect(h.intents).toEqual([]);
	});
});

describe('intents', () => {
	it('Enter on an item, with the caret offset into its text', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.key('Enter');
		expect(h.intents).toEqual([{ kind: 'enter', at: 1 }]);
		expect(h.buffer()).toBe(DOC);
	});

	it('Enter in a paragraph, with the caret offset into its text and no newline', () => {
		const h = mount({ ...PARA, caret: 5 });
		expect(h.key('Enter').defaultPrevented).toBe(true);
		expect(h.intents).toEqual([{ kind: 'enter', at: 5 }]);
		expect(h.buffer()).toBe(DOC);
	});

	it('Enter in a code block the paragraph session grew is a newline', () => {
		const doc = 'para\n```\nif x:\n    y\n```';
		const h = mount({ doc, from: 0, to: doc.length, caret: doc.indexOf(':') + 1 });
		h.key('Enter');
		expect(h.intents).toEqual([]);
		expect(h.buffer()).toBe('para\n```\nif x:\n\n    y\n```');
	});

	it('Enter that confirms a composition is no intent', () => {
		const h = mount({ ...PARA, caret: 5 });
		h.key('Enter', { isComposing: true });
		h.key('Enter', { keyCode: 229 });
		expect(h.intents).toEqual([]);
	});

	it('Enter over a selection deletes it first', () => {
		const h = mount({ ...PARA });
		h.view.dispatch({ selection: { anchor: 5, head: 10 } });
		h.key('Enter');
		expect(h.intents).toEqual([{ kind: 'enter', at: 5 }]);
		expect(h.buffer()).toBe(DOC.replace('intro para', 'intro'));
	});

	it('Enter in a heading is an intent, and in a quote or a code block a newline', () => {
		const head = '# head';
		const h = mount({ doc: head, from: 0, to: head.length, caret: head.length });
		h.key('Enter');
		expect(h.intents).toEqual([{ kind: 'enter', at: head.length }]);
		for (const [doc, after] of [
			['> quote', '> quote\n> '],
			['```\ncode\n```', '```\ncode\n\n```']
		] as const) {
			editor?.destroy();
			host?.remove();
			const q = mount({ doc, from: 0, to: doc.length, caret: doc.indexOf('e') + 1 });
			q.key('Enter');
			expect(q.intents).toEqual([]);
			expect(q.buffer()).toBe(after);
		}
	});

	it('Backspace at the start, and only there', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.key('Backspace');
		expect(h.buffer()).toBe(DOC.replace('- a\n', '- \n'));
		expect(h.intents).toEqual([]);
		h.key('Backspace');
		expect(h.intents).toEqual([{ kind: 'backspace' }]);
		expect(h.buffer()).toBe(DOC.replace('- a\n', '- \n'));
	});

	it('Backspace past an empty box, as at the start', () => {
		const doc = '- a\n- [ ] ';
		const h = mount({ doc, from: 4, to: doc.length, prefix: 2, item: true, caret: doc.length });
		h.key('Backspace');
		expect(h.intents).toEqual([{ kind: 'backspace' }]);
		expect(h.buffer()).toBe(doc);
	});

	it('Tab and Shift-Tab on an item', () => {
		const h = mount({ ...ITEM, caret: 15 });
		expect(h.key('Tab').defaultPrevented).toBe(true);
		h.key('Tab', { shiftKey: true });
		expect(h.intents).toEqual([
			{ kind: 'shift', dir: 1, at: 1 },
			{ kind: 'shift', dir: -1, at: 1 }
		]);
	});

	it('Tab in a paragraph is swallowed and does nothing', () => {
		const h = mount({ ...PARA, caret: 5 });
		expect(h.key('Tab').defaultPrevented).toBe(true);
		expect(h.intents).toEqual([]);
		expect(h.buffer()).toBe(DOC);
	});

	it('the arrows leave at the edges and move inside', () => {
		const h = mount({ ...PARA, caret: 5 });
		h.key('ArrowLeft');
		h.key('ArrowRight');
		expect(h.intents).toEqual([]);
		h.view.dispatch({ selection: { anchor: 0 } });
		h.key('ArrowLeft');
		h.view.dispatch({ selection: { anchor: 10 } });
		h.key('ArrowRight');
		h.key('ArrowUp');
		h.key('ArrowDown');
		expect(h.intents.map((i) => (i.kind === 'leave' ? i.dir : i.kind))).toEqual([
			'left',
			'right',
			'up',
			'down'
		]);
	});

	it('Escape exits with the body', () => {
		const h = mount({ ...ITEM, caret: 15 });
		h.type('!');
		h.key('Escape');
		expect(h.exits).toEqual([DOC.replace('- a\n', '- a!\n')]);
	});

	it('Escape closes an open completion popup before it ends the session', async () => {
		const titles = [
			{ id: 'x', title: 'intro note', tags: [], body: '', created_at: '', updated_at: '' }
		];
		const h = mount({ ...PARA, caret: 10, completions: { notes: () => titles, self: '' } });
		h.type(' [[in');
		await new Promise((r) => setTimeout(r, 150));
		expect(host!.querySelector('.cm-tooltip-autocomplete')).not.toBeNull();
		h.key('Escape');
		expect(host!.querySelector('.cm-tooltip-autocomplete')).toBeNull();
		expect(h.exits).toEqual([]);
		h.key('Escape');
		expect(h.exits).toEqual([DOC.replace('intro para', 'intro para [[in')]);
	});

	it('shows the completion popup for a caret on the last line of a block', async () => {
		const titles = [
			{ id: 'x', title: 'intro note', tags: [], body: '', created_at: '', updated_at: '' }
		];
		const h = mount({ ...PARA, caret: 10, completions: { notes: () => titles, self: '' } }, true);
		const margin = () =>
			h.view.state
				.facet(EditorView.scrollMargins)
				.reduce((sum, of) => sum + (of(h.view)?.bottom ?? 0), 0);
		expect(margin()).toBe(32);
		h.type(' [[in');
		await vi.waitFor(() => {
			const card = host!.querySelector('.cm-tooltip-autocomplete');
			expect(card).not.toBeNull();
			const line = h.view.coordsAtPos(h.caret())!;
			expect(card!.getBoundingClientRect().top).toBeGreaterThanOrEqual(line.bottom - 1);
		});
		h.key('Escape');
		expect(margin()).toBe(32);
	});
});

describe('undo past the session', () => {
	const meta = { metaKey: true };

	it('leaves ⌘Z to the session while it has typing to undo', () => {
		const h = mount({ ...PARA, caret: 10 });
		h.type('!');
		h.key('z', meta);
		h.type('?');
		menu(h, 'historyUndo');
		expect(h.intents).toEqual([]);
	});

	it('hands ⌘Z and ⌘⇧Z on when the session has nothing to walk', () => {
		const h = mount({ ...PARA, caret: 10 });
		expect(h.key('z', meta).defaultPrevented).toBe(true);
		h.key('z', { ...meta, shiftKey: true });
		menu(h, 'historyUndo');
		expect(h.intents).toMatchObject([
			{ kind: 'history', dir: 'undo' },
			{ kind: 'history', dir: 'redo' },
			{ kind: 'history', dir: 'undo' }
		]);
	});

	it('keeps ⌘Z while typing it undid waits for its redo', () => {
		const h = mount({ ...PARA, caret: 10 });
		h.type('!');
		undo(h.view);
		h.key('z', meta);
		expect(h.buffer()).toBe(DOC);
		expect(h.intents).toEqual([]);
	});

	it('keeps ⌘⇧Z after new typing, which left nothing to redo', () => {
		const h = mount({ ...PARA, caret: 10 });
		h.type('!');
		h.key('z', { ...meta, shiftKey: true });
		menu(h, 'historyRedo');
		expect(h.intents).toEqual([]);
	});
});

describe('a change from outside the block', () => {
	it('that removes the block folds the caret onto what is left, without throwing', () => {
		const h = mount({ ...ITEM, caret: 15 });
		expect(() => h.view.dispatch({ changes: { from: 12, to: 16 } })).not.toThrow();
		expect(h.buffer()).toBe('intro para\n\n  - a1\n- b\n\ntail');
		expect(h.caret()).toBeLessThanOrEqual(h.view.state.doc.length);
	});
});

describe('on a collab doc', () => {
	let ydoc: Y.Doc | null = null;

	afterEach(() => {
		ydoc?.destroy();
		ydoc = null;
	});

	function collab(doc = DOC): CollabTarget {
		ydoc = new Y.Doc();
		const text = ydoc.getText('content');
		text.insert(0, doc);
		return { text, awareness: new Awareness(ydoc) };
	}

	it('types into the doc and follows a peer above the block', () => {
		const c = collab();
		const h = mount({ ...ITEM, caret: 15, collab: c });
		h.type('x');
		expect(c.text.toString()).toBe(DOC.replace('- a\n', '- ax\n'));
		c.text.insert(0, 'new line\n');
		expect(h.shown()).toBe('ax');
		expect(h.ranges.at(-1)).toEqual([3, 3]);
		h.type('y');
		expect(c.text.toString()).toBe('new line\n' + DOC.replace('- a\n', '- axy\n'));
	});

	// The binding marks its own echo with a transaction annotation, which a clamp
	// that rebuilt the transaction would drop.
	it('takes a peer edit that moves the caret without applying it twice', () => {
		const c = collab();
		const h = mount({ ...ITEM, caret: 15, collab: c });
		c.text.delete(12, 4);
		expect(c.text.toString()).toBe('intro para\n\n  - a1\n- b\n\ntail');
		expect(h.buffer()).toBe(c.text.toString());
		c.text.delete(3, 3);
		expect(c.text.toString()).toBe('intpara\n\n  - a1\n- b\n\ntail');
		expect(h.buffer()).toBe(c.text.toString());
	});

	it('only draws a peer in a new block once the block is written', async () => {
		const c = collab();
		const end = 'intro para'.length;
		const h = mount({ from: end, to: end, caret: end, apart: true, collab: c });
		const carets = () => h.view.dom.querySelectorAll('.peer-caret').length;
		const ana = fakePeer(c, { id: 'u2', name: 'ana', color: '#ac3973' });
		ana.moveTo(end);
		await new Promise((r) => setTimeout(r, 20));
		expect(carets()).toBe(0);
		ana.leave();
		h.type('new');
		fakePeer(c, { id: 'u3', name: 'ben', color: '#39ac99' }).moveTo(end + 2);
		await vi.waitFor(() => expect(carets()).toBe(1));
	});

	it('undoes its own typing and not a peer’s, and keeps undo while that waits for redo', () => {
		const c = collab();
		const h = mount({ ...ITEM, caret: 15, collab: c });
		h.type('x');
		ydoc!.transact(() => c.text.insert(0, 'peer\n'), 'peer');
		menu(h, 'historyUndo');
		menu(h, 'historyUndo');
		expect(c.text.toString()).toBe('peer\n' + DOC);
		expect(h.intents).toEqual([]);
	});

	it('hands every undo on when it types into the note’s history', () => {
		const c = collab();
		const h = mount({ ...ITEM, caret: 15, collab: { ...c, history: new Y.UndoManager(c.text) } });
		const mac = isMac();
		const mod = mac ? { metaKey: true } : { ctrlKey: true };
		h.type('x');
		menu(h, 'historyUndo');
		h.key('z', mod);
		// off a Mac Ctrl-Y redoes; on one it yanks, and only ⌘⇧Z redoes
		if (mac) h.key('y', { ctrlKey: true });
		h.key(mac ? 'z' : 'y', mac ? { metaKey: true, shiftKey: true } : mod);
		expect(c.text.toString()).toBe(DOC.replace('- a\n', '- ax\n'));
		expect(h.intents).toMatchObject([
			{ kind: 'history', dir: 'undo' },
			{ kind: 'history', dir: 'undo' },
			{ kind: 'history', dir: 'redo' }
		]);
	});

	it('hands an undo on from an emptied new block without a step of its own', () => {
		const c = collab();
		const history = new Y.UndoManager(c.text);
		const end = DOC.length;
		const h = mount({ from: end, to: end, caret: end, apart: true, collab: { ...c, history } });
		h.type('x');
		h.view.dispatch({ changes: { from: end + 2, to: end + 3 }, userEvent: 'delete.backward' });
		let updates = 0;
		ydoc!.on('update', () => updates++);
		menu(h, 'historyUndo');
		expect(h.intents).toMatchObject([{ kind: 'history', dir: 'undo' }]);
		expect(updates).toBe(0);
	});

	it('keeps the heading and the text apart when a peer deleted a blank line it wrote', () => {
		const c = collab('# head\ntext');
		const h = mount({ from: 6, to: 6, caret: 6, apart: true, collab: c });
		h.type('x');
		h.view.dispatch({ changes: { from: 8, to: 9 }, userEvent: 'delete.backward' });
		expect(c.text.toString()).toBe('# head\n\n\n\ntext');
		ydoc!.transact(() => c.text.delete(8, 1), 'remote-peer');
		h.key('Escape');
		expect(c.text.toString()).toBe('# head\ntext');
	});

	it("keeps a peer's blank line below a new block it never typed into", () => {
		const c = collab('# head\ntext');
		const h = mount({ from: 6, to: 6, caret: 6, apart: true, collab: c });
		ydoc!.transact(() => c.text.insert(6, '\n'), 'remote-peer');
		h.key('Escape');
		expect(c.text.toString()).toBe('# head\n\ntext');
	});

	it("doesn't send an update for a new block left empty, and sends one for its first input", () => {
		const c = collab();
		let updates = 0;
		ydoc!.on('update', () => updates++);
		const h = mount({
			from: DOC.length,
			to: DOC.length,
			caret: DOC.length,
			apart: true,
			collab: c
		});
		h.key('Escape');
		expect(updates).toBe(0);
		h.type('x');
		expect(updates).toBe(1);
		expect(c.text.toString()).toBe(DOC + '\n\nx');
	});

	it("doesn't send an update for a new block inside the note left empty, and sends one for its first input", () => {
		const c = collab();
		let updates = 0;
		ydoc!.on('update', () => updates++);
		const h = mount({ from: 10, to: 10, caret: 10, apart: true, collab: c });
		h.key('ArrowUp');
		h.key('Escape');
		expect(updates).toBe(0);
		h.type('x');
		expect(updates).toBe(1);
		expect(c.text.toString()).toBe(DOC.replace('intro para', 'intro para\n\nx'));
	});

	it("stays below a peer's text at the end of the block above a new block", () => {
		const c = collab();
		const h = mount({ from: 10, to: 10, caret: 10, apart: true, collab: c });
		c.text.insert(10, ' more');
		expect(h.shown()).toBe('');
		h.type('x');
		expect(c.text.toString()).toBe(DOC.replace('intro para', 'intro para more\n\nx'));
		expect(h.shown()).toBe('x');
		expect(h.ranges.at(-1)).toEqual([2, 2]);
	});

	it("follows a peer's edit above a new block left empty, still on its own line", () => {
		const c = collab();
		const h = mount({
			from: DOC.length,
			to: DOC.length,
			caret: DOC.length,
			apart: true,
			collab: c
		});
		c.text.insert(0, 'new line\n');
		expect(h.ranges.at(-1)).toEqual([9, 9]);
		expect(h.shown()).toBe('');
		h.type('x');
		expect(c.text.toString()).toBe('new line\n' + DOC + '\n\nx');
	});

	it("stays below a peer's text appended while it waits empty", () => {
		const c = collab();
		const h = mount({
			from: DOC.length,
			to: DOC.length,
			caret: DOC.length,
			apart: true,
			collab: c
		});
		c.text.insert(DOC.length, ' more');
		expect(h.shown()).toBe('');
		expect(h.caret()).toBe(DOC.length + 5);
		expect(h.ranges.at(-1)).toEqual([8, 8]);
		h.type('x');
		expect(c.text.toString()).toBe(DOC + ' more\n\nx');
		expect(h.shown()).toBe('x');
	});
});
