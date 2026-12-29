import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { blockBounds } from '$lib/notes/edit';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import { mountBlockEditor, type BlockEditorHandle, type BlockIntent } from './block-editor';
import { mountParaEditor } from './para-editor';
import { prefs } from './prefs.svelte';
import { app, type InsertSession, type NotePaneState } from './state.svelte';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	docEmpty: () => true,
	writeTyping: () => true,
	commitTitle: () => true,
	noteHistory: () => null,
	spliceBody: () => false
}));

const NOTE: Note = {
	id: 'n1',
	title: 'note keys fixture',
	body: '',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

const pane = (i = 0) => app.panes[i] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const session = () => app.insert as InsertSession;
const block = () => (app.insert?.on === 'note' ? app.insert.block : undefined);
const caret = () => session().caret;

function open(text: string, line: number, offset = 0) {
	notes.all = [{ ...NOTE, body: text }];
	const b = blockBounds(text, { line, lend: line });
	app.editBlock(pane(), line, b.from + b.prefix + offset);
}

const press = (intent: BlockIntent) => app.blockIntent(session(), intent, body());

function onMac() {
	Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
}

function offMac() {
	Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
}

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

interface Harness {
	intents: BlockIntent[];
	key(name: string, init?: KeyboardEventInit): KeyboardEvent;
}

function harness(target: HTMLElement, intents: BlockIntent[]): Harness {
	return {
		intents,
		key: (name, init = {}) => {
			const ev = new KeyboardEvent('keydown', {
				key: name,
				bubbles: true,
				cancelable: true,
				...init
			});
			target.dispatchEvent(ev);
			return ev;
		}
	};
}

function newHost(): HTMLElement {
	host = document.createElement('div');
	host.style.cssText = 'width: 400px; font: 16px monospace';
	document.body.append(host);
	return host;
}

function blockEditor(doc: string, from: number, to: number, caret: number, prefix = 0): Harness {
	const intents: BlockIntent[] = [];
	const el = newHost();
	editor = mountBlockEditor(el, {
		doc,
		from,
		to,
		prefix,
		item: prefix > 0,
		caret,
		paste: { note: () => 'spec-note' },
		onExit: () => {},
		onRange: () => {},
		onIntent: (i) => intents.push(i)
	});
	return harness(EditorView.findFromDOM(el)!.contentDOM, intents);
}

function paraEditor(doc: string, from: number, to: number, caret: number): Harness {
	const intents: BlockIntent[] = [];
	const el = newHost();
	editor = mountParaEditor(el, {
		doc,
		from,
		to,
		caret,
		measure: (s) => s.length * 10,
		paste: { note: () => 'spec-note' },
		onExit: () => {},
		onRange: () => {},
		onIntent: (i) => intents.push(i)
	});
	return harness(el, intents);
}

const EDITORS = [
	['the block editor', blockEditor],
	['the paragraph editor', paraEditor]
] as const;

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.all = [NOTE];
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.overlay = null;
	app.surface = null;
	app.grammar.clear();
	app.lastChange = null;
	app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
	app.focus = 0;
});

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
	Reflect.deleteProperty(navigator, 'platform');
	if (app.mode !== 'reader') app.exitEditor(null);
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('row 9: the chords in the editors', () => {
	for (const [name, mount] of EDITORS) {
		describe(name, () => {
			it('on a Mac, Cmd+Up and Cmd+Down send the jump', () => {
				onMac();
				const h = mount('Alpha.\n\nBeta.', 8, 13, 10);
				expect(h.key('ArrowUp', { metaKey: true }).defaultPrevented).toBe(true);
				expect(h.key('ArrowDown', { metaKey: true }).defaultPrevented).toBe(true);
				expect(h.intents).toEqual([
					{ kind: 'jump', to: 'first' },
					{ kind: 'jump', to: 'last' }
				]);
			});

			it('off a Mac, Ctrl+Home and Ctrl+End send the jump, and Ctrl+Up does not', () => {
				offMac();
				const h = mount('Alpha.\n\nBeta.', 8, 13, 10);
				h.key('Home', { ctrlKey: true });
				h.key('End', { ctrlKey: true });
				h.key('ArrowUp', { metaKey: true });
				expect(h.intents).toEqual([
					{ kind: 'jump', to: 'first' },
					{ kind: 'jump', to: 'last' }
				]);
			});

			it('leaves the key to the editor with Shift held', () => {
				onMac();
				const h = mount('Alpha.\n\nBeta.', 8, 13, 10);
				h.key('ArrowUp', { metaKey: true, shiftKey: true });
				expect(h.intents).toEqual([]);
			});
		});
	}
});

describe('row 9: the jump', () => {
	const TEXT = 'Alpha.\n\n- one\n- two\n\nOmega.';

	it('opens the first block with the caret at the start of its text', () => {
		open(TEXT, 3, 2);
		press({ kind: 'jump', to: 'first' });
		expect(block()).toMatchObject({ line: 0, lend: 0 });
		expect(caret()).toBe(0);
		expect(body()).toBe(TEXT);
	});

	it('opens the last block with the caret at the end of its text', () => {
		open(TEXT, 2);
		press({ kind: 'jump', to: 'last' });
		expect(block()).toMatchObject({ line: 5, lend: 5 });
		expect(caret()).toBe(TEXT.length);
	});

	it('puts the caret past the marker of a list item', () => {
		open('- one\n- two', 1);
		press({ kind: 'jump', to: 'first' });
		expect(block()).toMatchObject({ line: 0 });
		expect(caret()).toBe(2);
	});

	it("opens the block that was open again, and doesn't add an undo step", () => {
		open(TEXT, 0, 3);
		const was = session();
		press({ kind: 'jump', to: 'first' });
		expect(app.insert).not.toBe(was);
		expect(caret()).toBe(0);
		const now = session();
		press({ kind: 'history', dir: 'undo', at: 0 });
		expect(app.insert).toBe(now);
		expect(body()).toBe(TEXT);
	});

	it('skips the items of a shut fold', () => {
		notes.all = [{ ...NOTE, body: 'Alpha.\n\n- a\n  - a1' }];
		pane().closed = [2];
		open('Alpha.\n\n- a\n  - a1', 0);
		press({ kind: 'jump', to: 'last' });
		expect(block()).toMatchObject({ line: 2 });
		expect(caret()).toBe('Alpha.\n\n- a'.length);
	});

	it('from a new block with no text, ends that session first', () => {
		notes.all = [{ ...NOTE, body: 'Alpha.\n\nOmega.' }];
		app.appendBlock(pane(), 'Alpha.'.length);
		expect(block()).toMatchObject({ blank: true });
		press({ kind: 'jump', to: 'last' });
		expect(body()).toBe('Alpha.\n\nOmega.');
		expect(block()).toMatchObject({ line: 2 });
		expect(caret()).toBe('Alpha.\n\nOmega.'.length);
	});
});

describe('the move chords in the editors', () => {
	for (const [name, mount] of EDITORS) {
		describe(name, () => {
			it('on a Mac, Ctrl+Shift+Up and Ctrl+Shift+Down send the move with the caret', () => {
				onMac();
				const h = mount('Alpha.\n\nBeta.', 8, 13, 10);
				expect(h.key('ArrowUp', { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
				expect(h.key('ArrowDown', { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
				h.key('ArrowUp', { ctrlKey: true });
				expect(h.intents).toEqual([
					{ kind: 'move', dir: -1, at: 2 },
					{ kind: 'move', dir: 1, at: 2 }
				]);
			});

			it('off a Mac, Alt+Shift+Up and Alt+Shift+Down send the move, and Ctrl+Shift+Up does not', () => {
				offMac();
				const h = mount('Alpha.\n\nBeta.', 8, 13, 10);
				h.key('ArrowUp', { altKey: true, shiftKey: true });
				h.key('ArrowDown', { altKey: true, shiftKey: true });
				h.key('ArrowUp', { ctrlKey: true, shiftKey: true });
				expect(h.intents).toEqual([
					{ kind: 'move', dir: -1, at: 2 },
					{ kind: 'move', dir: 1, at: 2 }
				]);
			});
		});
	}
});

describe('the move', () => {
	const ROWS: [string, string, number, 1 | -1, string, number | null][] = [
		['a paragraph up', 'A.\n\nB.\n\nC.', 2, -1, 'B.\n\nA.\n\nC.', 0],
		['the first block up', 'A.\n\nB.\n\nC.', 0, -1, 'A.\n\nB.\n\nC.', null],
		['an item with its child', '- a\n  - a1\n- b', 2, -1, '- b\n- a\n  - a1', 0],
		['a first child up', '- a\n  - a1\n- b', 1, -1, '- a\n  - a1\n- b', null],
		['an ordered item up', '1. a\n2. b', 1, -1, '1. b\n2. a', 0],
		['a paragraph above a list', 'A.\n\n- x\n- y\n\nB.', 5, -1, 'A.\n\nB.\n\n- x\n- y', 2],
		['a first item up', 'A.\n\n- x\n- y', 2, -1, 'A.\n\n- x\n- y', null]
	];

	for (const [what, text, line, dir, want, to] of ROWS) {
		it(`moves ${what}`, () => {
			open(text, line, 1);
			const was = session();
			press({ kind: 'move', dir, at: 1 });
			expect(body()).toBe(want);
			if (to === null) {
				expect(app.insert).toBe(was);
				return;
			}
			const b = blockBounds(want, { line: to, lend: to });
			expect(block()).toMatchObject({ line: to });
			expect(caret()).toBe(b.from + b.prefix + 1);
		});
	}

	it('is one undo step, and undo restores the body and the caret', () => {
		open('A.\n\nBeta.\n\nC.', 2, 3);
		const was = caret();
		press({ kind: 'move', dir: -1, at: 3 });
		expect(body()).toBe('Beta.\n\nA.\n\nC.');
		expect(caret()).toBe(3);
		press({ kind: 'history', dir: 'undo', at: 3 });
		expect(body()).toBe('A.\n\nBeta.\n\nC.');
		expect(caret()).toBe(was);
	});

	it('keeps a shut fold shut in both panes of the note, and after the undo', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [0] },
			{ type: 'note', id: 'n1', cur: 0, closed: [0] }
		];
		open('- a\n  - a1\n- b', 2);
		press({ kind: 'move', dir: -1, at: 0 });
		expect(body()).toBe('- b\n- a\n  - a1');
		expect(pane(0).closed).toEqual([1]);
		expect(pane(1).closed).toEqual([1]);
		press({ kind: 'history', dir: 'undo', at: 0 });
		expect(body()).toBe('- a\n  - a1\n- b');
		expect(pane(0).closed).toEqual([0]);
	});

	it('moves a shut fold inside the moved unit', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [1] },
			{ type: 'note', id: 'n1', cur: 0, closed: [1] }
		];
		open('- a\n- b\n  - b1', 1);
		press({ kind: 'move', dir: -1, at: 0 });
		expect(body()).toBe('- b\n  - b1\n- a');
		expect(pane(0).closed).toEqual([0]);
		expect(pane(1).closed).toEqual([0]);
		press({ kind: 'history', dir: 'undo', at: 0 });
		expect(body()).toBe('- a\n- b\n  - b1');
		expect(pane(0).closed).toEqual([1]);
	});

	it('after the undo, shuts no fold of the sibling that the block moved past', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [2] },
			{ type: 'note', id: 'n1', cur: 0, closed: [2] }
		];
		open('- a\n  - a1\n- b\n  - b1', 2);
		press({ kind: 'move', dir: -1, at: 0 });
		expect(body()).toBe('- b\n  - b1\n- a\n  - a1');
		expect(pane(0).closed).toEqual([0]);
		expect(pane(1).closed).toEqual([0]);
		press({ kind: 'history', dir: 'undo', at: 0 });
		expect(body()).toBe('- a\n  - a1\n- b\n  - b1');
		expect(pane(0).closed).toEqual([2]);
		expect(pane(1).closed).toEqual([]);
		press({ kind: 'history', dir: 'redo', at: 0 });
		expect(body()).toBe('- b\n  - b1\n- a\n  - a1');
		expect(pane(0).closed).toEqual([]);
		expect(pane(1).closed).toEqual([]);
	});

	it('does nothing in a new block with no text', () => {
		notes.all = [{ ...NOTE, body: 'Alpha.\n\nOmega.' }];
		app.appendBlock(pane(), 'Alpha.'.length);
		const was = session();
		press({ kind: 'move', dir: -1, at: 0 });
		expect(app.insert).toBe(was);
		expect(body()).toBe('Alpha.\n\nOmega.');
	});
});
