import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import NotePane from '$lib/components/NotePane.svelte';
import { NoteHistory } from '$lib/notes/history';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import { mountBlockEditor, type BlockEditorHandle, type BlockIntent } from './block-editor';
import type { CollabTarget } from './editor-core';
import { loadBlockEditor, loadParaEditor } from './editor-chunk';
import { mountParaEditor } from './para-editor';
import { prefs } from './prefs.svelte';
import { app, type NotePaneState } from './state.svelte';

// a mounted pane opens a WebSocket for its note; there is no server here
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	noteHistory: () => null,
	spliceBody: () => false
}));

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

function reset() {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
}

afterEach(() => {
	vi.restoreAllMocks();
	reset();
});

/** userEvent.keyboard reads `[` and `{` as the start of a key name. */
const keys = (text: string) => userEvent.keyboard(text.replaceAll('[', '[[').replaceAll('{', '{{'));

function attach(): HTMLElement {
	reset();
	host = document.createElement('div');
	host.style.cssText = 'width: 400px; font: 16px monospace';
	document.body.append(host);
	return host;
}

/** A live doc for `text`, with the note's history. */
function live(text: string): { collab: CollabTarget; history: NoteHistory } {
	const ydoc = new Y.Doc();
	const ytext = ydoc.getText('body');
	ytext.insert(0, text);
	const history = new NoteHistory(ytext);
	return { collab: { text: ytext, awareness: new Awareness(ydoc), history: history.um }, history };
}

/** A block editor on the whole of `doc`, a paragraph, with the caret at `|`. */
function block(marked: string, collab?: CollabTarget) {
	const caret = marked.indexOf('|');
	const doc = marked.replace('|', '');
	const intents: BlockIntent[] = [];
	editor = mountBlockEditor(attach(), {
		doc,
		collab,
		from: 0,
		to: doc.length,
		prefix: 0,
		item: false,
		caret,
		paste: { note: () => 'spec-note' },
		onExit: () => {},
		onRange: () => {},
		onIntent: (i) => intents.push(i)
	});
	const view = EditorView.findFromDOM(host!)!;
	return {
		intents,
		view,
		shown: () => {
			const text = view.state.doc.toString();
			const at = view.state.selection.main.head;
			return text.slice(0, at) + '|' + text.slice(at);
		}
	};
}

/** A paragraph editor on the whole of `doc`, with the caret at `|`. */
function para(marked: string, collab?: CollabTarget) {
	const caret = marked.indexOf('|');
	const doc = marked.replace('|', '');
	const intents: BlockIntent[] = [];
	const el = attach();
	editor = mountParaEditor(el, {
		doc,
		collab,
		from: 0,
		to: doc.length,
		caret,
		measure: (s) => s.length * 10,
		paste: { note: () => 'spec-note' },
		onExit: () => {},
		onRange: () => {},
		onIntent: (i) => intents.push(i)
	});
	const input = (inputType: string, data?: string) =>
		el.dispatchEvent(
			new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true })
		);
	return {
		intents,
		type: (text: string) => {
			for (const ch of text) input('insertText', ch);
		},
		backspace: () => input('deleteContentBackward'),
		undo: () => input('historyUndo'),
		shown: () => {
			const text = editor!.buffer();
			const sel = document.getSelection()!;
			const r = document.createRange();
			r.setStart(el, 0);
			r.setEnd(sel.focusNode!, sel.focusOffset);
			const at = r.toString().length;
			return text.slice(0, at) + '|' + text.slice(at);
		}
	};
}

describe('the link pair in the block editor', () => {
	it('closes [[ as it is typed, and steps over the ]]', async () => {
		const h = block('see |');
		await keys('[[');
		expect(h.shown()).toBe('see [[|]]');
		await keys('Ever');
		expect(h.shown()).toBe('see [[Ever|]]');
		await keys(']]');
		expect(h.shown()).toBe('see [[Ever]]|');
	});

	it('takes the empty pair back with one Backspace', async () => {
		const h = block('|');
		await keys('[[');
		await userEvent.keyboard('{Backspace}');
		expect(h.shown()).toBe('[|');
	});

	it('makes the typed [ and the ]] one undo step', async () => {
		const h = block('|');
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now);
		await keys('[');
		vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
		await keys('[');
		expect(h.shown()).toBe('[[|]]');
		undo(h.view);
		expect(h.shown()).toBe('[|');
	});

	it('adds nothing in a code span, before a word, or before a ]]', async () => {
		let h = block('`|');
		await keys('[[');
		expect(h.shown()).toBe('`[[|');
		h = block('[|word');
		await keys('[');
		expect(h.shown()).toBe('[[|word');
		h = block('[|]]');
		await keys('[');
		expect(h.shown()).toBe('[[|]]');
	});

	it('adds nothing in a fenced code block', async () => {
		const h = block('```\n[|\n```');
		await keys('[');
		expect(h.shown()).toBe('```\n[[|\n```');
	});
});

describe('the link pair in the paragraph editor', () => {
	it('closes [[ as it is typed, and steps over the ]]', () => {
		const h = para('see |');
		h.type('[[');
		expect(h.shown()).toBe('see [[|]]');
		h.type('Ever');
		expect(h.shown()).toBe('see [[Ever|]]');
		h.type(']]');
		expect(h.shown()).toBe('see [[Ever]]|');
	});

	it('takes the empty pair back with one Backspace', () => {
		const h = para('|');
		h.type('[[');
		h.backspace();
		expect(h.shown()).toBe('[|');
	});

	it('makes the typed [ and the ]] one undo step', () => {
		const h = para('|');
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now);
		h.type('[');
		vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
		h.type('[');
		h.undo();
		expect(h.shown()).toBe('[|');
	});

	it('adds nothing in a code span, before a word, or before a ]]', () => {
		let h = para('`|');
		h.type('[[');
		expect(h.shown()).toBe('`[[|');
		h = para('[|word');
		h.type('[');
		expect(h.shown()).toBe('[[|word');
		h = para('[|]]');
		h.type('[');
		expect(h.shown()).toBe('[[|]]');
	});
});

const LONG = 'one two three four five six seven';

describe('a step of typing', () => {
	it('ends at a space after 20 characters, in the block editor with no doc', async () => {
		const h = block('|');
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		await keys(LONG);
		expect(h.view.state.doc.toString()).toBe(LONG);
		undo(h.view);
		expect(h.shown()).toBe('one two three four five|');
		undo(h.view);
		expect(h.shown()).toBe('|');
	});

	it('takes short words back whole, in the block editor with no doc', async () => {
		const h = block('|');
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		await keys('short words');
		undo(h.view);
		expect(h.shown()).toBe('|');
	});

	it("ends at a space after 20 characters, in the block editor on the note's history", async () => {
		const { collab, history } = live('');
		block('|', collab);
		await keys(LONG);
		expect(collab.text.toString()).toBe(LONG);
		history.um.undo();
		expect(collab.text.toString()).toBe('one two three four five');
		history.um.undo();
		expect(collab.text.toString()).toBe('');
	});

	it('ends at a space after 20 characters, in the paragraph editor with no doc', () => {
		const h = para('|');
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		h.type(LONG);
		h.undo();
		expect(h.shown()).toBe('one two three four five|');
		h.undo();
		expect(h.shown()).toBe('|');
	});

	it('takes short words back whole, in the paragraph editor with no doc', () => {
		const h = para('|');
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		h.type('short words');
		h.undo();
		expect(h.shown()).toBe('|');
	});

	it("ends at a space after 20 characters, in the paragraph editor on the note's history", () => {
		const { collab, history } = live('');
		const h = para('|', collab);
		h.type(LONG);
		expect(collab.text.toString()).toBe(LONG);
		history.um.undo();
		expect(collab.text.toString()).toBe('one two three four five');
		history.um.undo();
		expect(collab.text.toString()).toBe('');
	});

	it('counts again from a pause, so the space after it ends nothing', () => {
		const h = para('|');
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		h.type('one two three four ');
		clock.mockReturnValue(now + 600);
		h.type('five six');
		h.undo();
		expect(h.shown()).toBe('one two three four |');
		h.undo();
		expect(h.shown()).toBe('|');
	});
});

let pane: ReturnType<typeof mount> | null = null;
const notePane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const session = () => app.insert;
const cm = () => document.querySelector<HTMLElement>('.blk .cm-content');
/** The open item's one line as the editor shows it, `|` at the caret. */
function open(): string {
	const content = cm()!;
	const view = EditorView.findFromDOM(content)!;
	const head = view.state.selection.main.head;
	const line = view.state.doc.lineAt(head);
	const shown = content.textContent.replaceAll(String.fromCharCode(0x200b), '');
	const at = head - line.from - (line.length - shown.length);
	return shown.slice(0, at) + '|' + shown.slice(at);
}

async function settled() {
	flushSync();
	await Promise.all([loadBlockEditor(), loadParaEditor()]);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

function show(text: string) {
	if (pane) void unmount(pane);
	host = document.createElement('div');
	host.style.width = '700px';
	document.body.append(host);
	const note: Note = {
		id: 'n1',
		title: 'typed markers',
		body: text,
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};
	notes.all = [note];
	notes.update = async (_id, patch) => ({ ...note, ...patch });
	app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
	app.focus = 0;
	pane = mount(NotePane, { target: host, props: { pane: notePane(), width: 700 } });
	flushSync();
}

/** With justify on, a paragraph with text opens in the paragraph editor. */
function inPane() {
	beforeEach(() => {
		prefs.set('vim', 'off');
		prefs.set('justify', 'kp');
		saves.drain = () => Promise.resolve();
		if (app.mode !== 'reader') app.exitEditor(null);
	});

	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		if (pane) void unmount(pane);
		pane = null;
		prefs.set('justify', 'off');
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
	});
}

const item = () => document.querySelector('.body li .blk .cm-editor') !== null;
const esc = async () => {
	await userEvent.keyboard('{Escape}');
	flushSync();
};

describe('a typed list marker', () => {
	inPane();

	it("makes an item at once in a new block at the note's end", async () => {
		show('Alpha.');
		app.appendBlock(notePane());
		await settled();
		await keys('- one');
		await settled();
		expect(item()).toBe(true);
		expect(open()).toBe('one|');
		await esc();
		expect(body()).toBe('Alpha.\n\n- one');
	});

	it('makes the next item on Enter', async () => {
		show('Alpha.');
		app.appendBlock(notePane());
		await settled();
		await keys('- one');
		await settled();
		await userEvent.keyboard('{Enter}');
		await settled();
		await keys('two');
		await esc();
		expect(body()).toBe('Alpha.\n\n- one\n- two');
	});

	it('makes a paragraph an item, the caret before its text', async () => {
		show('Alpha.\n\nBeta.');
		app.editBlock(notePane(), 0, 0);
		await settled();
		expect(document.querySelector('.blk.kp')).not.toBeNull();
		await keys('1. ');
		await settled();
		expect(item()).toBe(true);
		expect(open()).toBe('|Alpha.');
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(0);
		await esc();
		expect(body()).toBe('1. Alpha.\n\nBeta.');
	});

	it('takes one undo to become a paragraph again', async () => {
		show('Alpha.\n\nBeta.');
		app.editBlock(notePane(), 0, 0);
		await settled();
		await keys('- ');
		await settled();
		expect(item()).toBe(true);
		cm()!.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
		);
		await settled();
		expect(body()).toBe('Alpha.\n\nBeta.');
		expect(item()).toBe(false);
		expect(document.querySelector('.blk.kp')).not.toBeNull();
	});

	it('is typing in a paragraph of two lines', async () => {
		show('a\nb');
		app.editBlock(notePane(), 0, 0);
		await settled();
		const s = session();
		await keys('- ');
		await settled();
		expect(session()).toBe(s);
		await esc();
		expect(body()).toBe('- a\nb');
	});

	it('is typing past the start of a paragraph', async () => {
		show('Alpha.');
		app.editBlock(notePane(), 0, 3);
		await settled();
		const s = session();
		await keys('- ');
		await settled();
		expect(session()).toBe(s);
		await esc();
		expect(body()).toBe('Alp- ha.');
	});
});

describe('a typed box', () => {
	inPane();

	for (const typed of ['[] ', '[ ] '])
		it(`makes a to-do of a new block from ${typed}`, async () => {
			show('Alpha.');
			app.appendBlock(notePane());
			await settled();
			await keys(`${typed}buy milk`);
			await settled();
			expect(item()).toBe(true);
			expect(open()).toBe('[ ] buy milk|');
			await esc();
			expect(body()).toBe('Alpha.\n\n- [ ] buy milk');
		});

	it('makes a to-do of a paragraph with text', async () => {
		show('Alpha.\n\nBeta.');
		app.editBlock(notePane(), 0, 0);
		await settled();
		expect(document.querySelector('.blk.kp')).not.toBeNull();
		await keys('[] ');
		await settled();
		expect(item()).toBe(true);
		expect(open()).toBe('[ ] |Alpha.');
		await esc();
		expect(body()).toBe('- [ ] Alpha.\n\nBeta.');
	});

	for (const [text, done] of [
		['- one', '- [ ] one'],
		['1. one', '1. [ ] one']
	])
		it(`gives the item ${text} a box and keeps its marker`, async () => {
			show(text!);
			app.editBlock(notePane(), 0, text!.indexOf('one'));
			await settled();
			await keys('[] ');
			await settled();
			expect(open()).toBe('[ ] |one');
			await esc();
			expect(body()).toBe(done);
		});

	it('writes nothing for a box typed whole in an item', async () => {
		show('- one');
		app.editBlock(notePane(), 0, 2);
		await settled();
		const s = session();
		await keys('[ ] ');
		await settled();
		expect(session()).toBe(s);
		await esc();
		expect(body()).toBe('- [ ] one');
	});

	it('takes one undo to give back the typed text, the caret after it', async () => {
		show('Alpha.');
		app.appendBlock(notePane());
		await settled();
		await keys('[] ');
		await settled();
		expect(item()).toBe(true);
		cm()!.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
		);
		await settled();
		expect(body()).toBe('Alpha.\n\n[] ');
		expect(item()).toBe(false);
		expect(session()?.caret).toBe(body().length);
	});

	it('leaves a ticked box as typed', async () => {
		show('Alpha.');
		app.appendBlock(notePane());
		await settled();
		await keys('[x] done');
		await settled();
		expect(item()).toBe(false);
		await esc();
		expect(body()).toBe('Alpha.\n\n[x] done');
	});
});
