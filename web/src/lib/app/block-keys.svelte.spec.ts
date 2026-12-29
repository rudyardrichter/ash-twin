import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isEscChord } from '$lib/dom';

import {
	mountBlockEditor,
	type BlockEditorHandle,
	type BlockEditorOpts,
	type BlockIntent
} from './block-editor';
import { chordLabel, formatChord } from './format';
import { handleKeydown } from './keys';
import { prefs } from './prefs.svelte';
import { app } from './state.svelte';

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

interface Harness {
	intents: BlockIntent[];
	exits: string[];
	view: EditorView;
	key(name: string, init?: KeyboardEventInit): KeyboardEvent;
	buffer(): string;
	sel(): [number, number];
	select(anchor: number, head?: number): void;
}

function mount(
	doc: string,
	caret = 0,
	from = 0,
	to = doc.length,
	extra: Partial<BlockEditorOpts> = {}
): Harness {
	host = document.createElement('div');
	host.style.width = '400px';
	document.body.append(host);
	const intents: BlockIntent[] = [];
	const exits: string[] = [];
	editor = mountBlockEditor(host, {
		doc,
		from,
		to,
		prefix: 0,
		item: false,
		caret,
		paste: { note: () => 'spec-note' },
		onExit: (b) => exits.push(b),
		onRange: () => {},
		onIntent: (i) => intents.push(i),
		...extra
	});
	const view = EditorView.findFromDOM(host)!;
	return {
		intents,
		exits,
		view,
		key: (name, init = {}) => {
			const ev = new KeyboardEvent('keydown', {
				key: name,
				bubbles: true,
				cancelable: true,
				...init
			});
			view.contentDOM.dispatchEvent(ev);
			return ev;
		},
		buffer: () => editor!.buffer(),
		sel: () => [view.state.selection.main.anchor, view.state.selection.main.head],
		select: (anchor, head = anchor) => view.dispatch({ selection: { anchor, head } })
	};
}

function onMac() {
	Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
}

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
	Reflect.deleteProperty(navigator, 'platform');
	prefs.set('vim', 'off');
});

beforeEach(() => {
	prefs.set('vim', 'off');
	app.mode = 'reader';
	app.overlay = null;
});

describe('spellcheck', () => {
	it('is on unless the option is false', () => {
		expect(mount('word').view.contentDOM.getAttribute('spellcheck')).toBe('true');
		editor?.destroy();
		host?.remove();
		const off = mount('word', 0, 0, 4, { spellcheck: false });
		expect(off.view.contentDOM.getAttribute('spellcheck')).toBe('false');
	});
});

describe('format chords off a Mac', () => {
	beforeEach(() => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
	});

	it('Ctrl+B on a selection makes it bold', () => {
		const h = mount('one two', 0);
		h.select(0, 3);
		expect(h.key('b', { ctrlKey: true }).defaultPrevented).toBe(true);
		expect(h.buffer()).toBe('**one** two');
	});

	it('Ctrl+Alt+2 makes the block a level 2 heading', () => {
		const h = mount('one', 1);
		h.key('™', { code: 'Digit2', ctrlKey: true, altKey: true });
		expect(h.intents).toEqual([{ kind: 'block', to: 'h2', at: 1 }]);
	});

	it('Ctrl+Alt+2 with AltGraph formats nothing and lets the key type', () => {
		const h = mount('one', 1);
		const ev = h.key('@', {
			code: 'Digit2',
			ctrlKey: true,
			altKey: true,
			modifierAltGraph: true
		});
		expect(ev.defaultPrevented).toBe(false);
		expect(h.intents).toEqual([]);
	});

	it('takes every chord of the buttons with Ctrl, and still with Meta', () => {
		const ev = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);
		expect(formatChord(ev({ key: 'X', shiftKey: true, ctrlKey: true }))).toBe('del');
		expect(formatChord(ev({ key: '&', code: 'Digit7', shiftKey: true, ctrlKey: true }))).toBe('ol');
		expect(formatChord(ev({ key: 'e', metaKey: true }))).toBe('code');
		expect(formatChord(ev({ key: 'b', metaKey: true, ctrlKey: true }))).toBeNull();
	});

	it('Ctrl+C on a selection keeps the block open and lets the browser copy', () => {
		const h = mount('one two', 0);
		h.select(0, 3);
		const ev = h.key('c', { ctrlKey: true });
		expect(ev.defaultPrevented).toBe(false);
		expect(h.exits).toEqual([]);
	});

	it('Ctrl+C with no editor open is not prevented', () => {
		const ev = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
		const el = document.createElement('div');
		el.addEventListener('keydown', handleKeydown);
		el.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(false);
	});

	it('Escape still exits', () => {
		const h = mount('one', 0);
		expect(h.key('Escape').defaultPrevented).toBe(true);
		expect(h.exits).toEqual(['one']);
	});

	it('Ctrl+C is an exit with Vim keys on', () => {
		prefs.set('vim', 'on');
		expect(isEscChord(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }))).toBe(true);
	});

	it('labels the chords with words', () => {
		expect(chordLabel({ key: 'b' })).toBe('Ctrl+B');
		expect(chordLabel({ key: '1', alt: true })).toBe('Ctrl+Alt+1');
		expect(chordLabel({ key: 'x', shift: true })).toBe('Ctrl+Shift+X');
	});
});

describe('format chords on a Mac', () => {
	beforeEach(onMac);

	it('Ctrl+B formats nothing', () => {
		const h = mount('one two', 0);
		h.select(0, 3);
		h.key('b', { ctrlKey: true });
		expect(h.buffer()).toBe('one two');
	});

	it('Meta+B makes the selection bold', () => {
		const h = mount('one two', 0);
		h.select(0, 3);
		h.key('b', { metaKey: true });
		expect(h.buffer()).toBe('**one** two');
	});

	it('Ctrl+C closes the block', () => {
		const h = mount('one', 0);
		expect(h.key('c', { ctrlKey: true }).defaultPrevented).toBe(true);
		expect(h.exits).toEqual(['one']);
	});

	it('labels the chords with symbols', () => {
		expect(chordLabel({ key: 'b' })).toBe('⌘B');
		expect(chordLabel({ key: '1', alt: true })).toBe('⌘⌥1');
		expect(chordLabel({ key: 'x', shift: true })).toBe('⌘⇧X');
	});
});

describe('Tab in a code block', () => {
	const DOC = 'intro\n\n```\nx\n```\n\ntail';
	const FROM = DOC.indexOf('```');
	const TO = DOC.lastIndexOf('```') + 3;
	const X = DOC.indexOf('x');

	it('inserts two spaces at the caret, as one undo step', () => {
		const h = mount(DOC, X + 1, FROM, TO);
		h.view.dispatch(h.view.state.replaceSelection('y'), { userEvent: 'input.type' });
		expect(h.key('Tab').defaultPrevented).toBe(true);
		expect(h.buffer()).toBe('intro\n\n```\nxy  \n```\n\ntail');
		expect(h.sel()).toEqual([X + 4, X + 4]);
		undo(h.view);
		expect(h.buffer()).toBe('intro\n\n```\nxy\n```\n\ntail');
		expect(h.sel()).toEqual([X + 2, X + 2]);
	});

	it('indents each selected line, and Shift+Tab takes it back', () => {
		const h = mount('```\na\nb\n```', 4);
		h.select(4, 7);
		h.key('Tab');
		expect(h.buffer()).toBe('```\n  a\n  b\n```');
		h.key('Tab', { shiftKey: true });
		expect(h.buffer()).toBe('```\na\nb\n```');
	});

	it('does nothing with the caret on a fence, and keeps the session', () => {
		const h = mount(DOC, FROM + 1, FROM, TO);
		expect(h.key('Tab').defaultPrevented).toBe(true);
		expect(h.buffer()).toBe(DOC);
		expect(h.exits).toEqual([]);
	});

	it('leaves Enter as it is', () => {
		const h = mount('```\n  x\n```', 7);
		h.key('Enter');
		expect(h.buffer()).toBe('```\n  x\n  \n```');
	});
});

describe('Tab and Enter in a table', () => {
	const DOC = 'intro\n\n| a | b |\n|---|---|\n| c | d |\n| e | f |\n\ntail';
	const FROM = DOC.indexOf('| a');
	const TO = DOC.indexOf('\n\ntail');
	const ROW = '\n|  |  |';
	const at = (s: string) => DOC.indexOf(s);
	const selected = (h: Harness) => h.view.state.sliceDoc(...h.sel());

	it('Tab selects the next cell and writes nothing', () => {
		const h = mount(DOC, at('a'), FROM, TO);
		expect(h.key('Tab').defaultPrevented).toBe(true);
		expect(selected(h)).toBe('b');
		h.key('Tab');
		expect(selected(h)).toBe('c');
		expect(h.buffer()).toBe(DOC);
	});

	it('Shift+Tab selects the cell before, and does nothing in the first header cell', () => {
		const h = mount(DOC, at('c'), FROM, TO);
		h.key('Tab', { shiftKey: true });
		expect(selected(h)).toBe('b');
		h.select(at('a'));
		expect(h.key('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
		expect(h.sel()).toEqual([at('a'), at('a')]);
	});

	it('Tab in the last cell adds a row inside the block, as one undo step', () => {
		const h = mount(DOC, at('f'), FROM, TO);
		h.key('Tab');
		expect(h.buffer()).toBe(DOC.slice(0, TO) + ROW + DOC.slice(TO));
		expect(h.sel()).toEqual([TO + 3, TO + 3]);
		h.view.dispatch(h.view.state.replaceSelection('g'), { userEvent: 'input.type' });
		expect(h.buffer()).toContain('| g |  |\n\ntail');
		undo(h.view);
		undo(h.view);
		expect(h.buffer()).toBe(DOC);
	});

	it('Enter goes down a column and adds a row at the bottom', () => {
		const h = mount(DOC, at('d'), FROM, TO);
		expect(h.key('Enter').defaultPrevented).toBe(true);
		expect(selected(h)).toBe('f');
		h.key('Enter');
		expect(h.buffer()).toBe(DOC.slice(0, TO) + ROW + DOC.slice(TO));
		expect(h.sel()).toEqual([TO + 6, TO + 6]);
		expect(h.intents).toEqual([]);
	});

	it('Shift+Enter breaks the line as before', () => {
		const h = mount(DOC, at('c') + 1, FROM, TO);
		h.key('Enter', { shiftKey: true });
		expect(h.buffer()).toBe(DOC.replace('| c', '| c\n'));
	});

	it('leaves an Enter that confirms a composition alone', () => {
		const h = mount(DOC, at('d'), FROM, TO);
		h.key('Enter', { isComposing: true });
		expect(selected(h)).toBe('');
	});
});
