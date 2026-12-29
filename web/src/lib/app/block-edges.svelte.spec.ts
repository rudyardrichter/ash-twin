import { redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NotePane from '$lib/components/NotePane.svelte';
import { blockBounds, lineStart } from '$lib/notes/edit';
import { parseBlocks } from '$lib/notes/md';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import {
	mountBlockEditor,
	type BlockEditorHandle,
	type BlockEditorOpts,
	type BlockIntent
} from './block-editor';
import { prefs } from './prefs.svelte';
import { app, type InsertSession, type NotePaneState } from './state.svelte';

const chunk = vi.hoisted(() => {
	const c = {
		gate: Promise.resolve(),
		land: () => {},
		hold() {
			c.gate = new Promise<void>((resolve) => (c.land = resolve));
		}
	};
	return c;
});

vi.mock('$lib/app/editor-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/app/editor-chunk')>()),
	loadBlockEditor: () => chunk.gate.then(() => import('$lib/app/block-editor')),
	loadParaEditor: () => chunk.gate.then(() => import('$lib/app/para-editor'))
}));

// A mounted pane opens a WebSocket for its note; there is no server here.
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
	title: 'block edges fixture',
	body: '',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const session = () => app.insert as InsertSession;
const block = () => (app.insert?.on === 'note' ? app.insert.block : undefined);
const caret = () => session().caret;

/** A session on the block at `line`, the caret `offset` past its hidden marker. */
function open(text: string, line: number, offset = 0) {
	notes.all = [{ ...NOTE, body: text }];
	const b = blockBounds(text, { line, lend: line });
	app.editBlock(pane(), line, b.from + b.prefix + offset);
}

const press = (intent: BlockIntent) => app.blockIntent(session(), intent, body());

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.all = [NOTE];
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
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
	if (app.mode !== 'reader') app.exitEditor(null);
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('the editor alone', () => {
	let host: HTMLElement | null = null;
	let editor: BlockEditorHandle | null = null;

	afterEach(() => {
		editor?.destroy();
		editor = null;
		host?.remove();
		host = null;
	});

	function mountAt(opts: Partial<BlockEditorOpts> & Pick<BlockEditorOpts, 'doc' | 'from' | 'to'>) {
		host = document.createElement('div');
		host.style.width = '400px';
		document.body.append(host);
		const intents: BlockIntent[] = [];
		const exits: string[] = [];
		editor = mountBlockEditor(host, {
			paste: { note: () => 'spec-note' },
			prefix: 0,
			item: false,
			caret: opts.from,
			onExit: (b) => exits.push(b),
			onRange: () => {},
			onIntent: (i) => intents.push(i),
			...opts
		});
		const view = EditorView.findFromDOM(host)!;
		const content = host.querySelector<HTMLElement>('.cm-content')!;
		return {
			intents,
			exits,
			view,
			key: (key: string) => {
				const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
				content.dispatchEvent(ev);
				return ev;
			},
			type: (text: string) =>
				view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' }),
			shown: () => content.textContent.replaceAll(String.fromCharCode(0x200b), '')
		};
	}

	const apart = (doc: string, at: number) =>
		mountAt({ doc, from: at, to: at, caret: at, apart: true });

	describe('row 18: a new block above a block', () => {
		it('writes the blank lines around the text typed into it', () => {
			for (const [doc, at, out] of [
				['Alpha.\n\nBeta.', 6, 'Alpha.\n\nx\n\nBeta.'],
				['Alpha.\n\nBeta.', 0, 'x\n\nAlpha.\n\nBeta.'],
				['- a\n\nBeta.', 3, '- a\n\nx\n\nBeta.']
			] as const) {
				const h = apart(doc, at);
				h.type('x');
				expect(h.shown()).toBe('x');
				h.key('Escape');
				expect(h.exits).toEqual([out]);
				editor?.destroy();
				host?.remove();
			}
		});

		it('above the first block, writes nothing with nothing typed', () => {
			const h = apart('Alpha.', 0);
			expect(h.shown()).toBe('');
			h.key('Escape');
			expect(h.exits).toEqual(['Alpha.']);
		});

		it('above the first block, takes back its blank lines once emptied', () => {
			const h = apart('Alpha.', 0);
			h.type('x');
			expect(h.view.state.doc.toString()).toBe('x\n\nAlpha.');
			h.view.dispatch({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' });
			h.key('Escape');
			expect(h.exits).toEqual(['Alpha.']);
		});

		it('above the first block, takes back its blank lines after an undo and a redo', () => {
			const h = apart('Alpha.', 0);
			h.type('x');
			undo(h.view);
			expect(h.view.state.doc.toString()).toBe('Alpha.');
			redo(h.view);
			expect(h.view.state.doc.toString()).toBe('x\n\nAlpha.');
			expect(h.shown()).toBe('x');
			h.view.dispatch({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' });
			h.key('Escape');
			expect(h.exits).toEqual(['Alpha.']);
		});

		it('sends Enter as an intent at a quote marker, and leaves the rest of a quote to the keymap', () => {
			const doc = 'Alpha.\n\n> quoted';
			for (const [at, sent] of [
				[8, true],
				[10, true],
				[11, false]
			] as const) {
				const h = mountAt({ doc, from: 8, to: doc.length, caret: at });
				h.key('Enter');
				expect(h.intents).toEqual(sent ? [{ kind: 'enter', at: at - 8 }] : []);
				editor?.destroy();
				host?.remove();
			}
		});
	});

	describe('row 22: Backspace in a heading or a quote', () => {
		it('sends Backspace as an intent at the start and at the end of the marker', () => {
			for (const [doc, at, sent] of [
				['Alpha.\n\n## Title', 8, true],
				['Alpha.\n\n## Title', 11, true],
				['Alpha.\n\n## Title', 10, false],
				['Alpha.\n\n## Title', 12, false],
				['Alpha.\n\n> one\n> two', 10, true],
				['Alpha.\n\n## ', 8, true],
				['Alpha.\n\n## ', 11, false]
			] as const) {
				const h = mountAt({ doc, from: 8, to: doc.length, caret: at });
				h.key('Backspace');
				expect(h.intents).toEqual(sent ? [{ kind: 'backspace' }] : []);
				editor?.destroy();
				host?.remove();
			}
		});
	});

	describe('row 24: Enter on the empty last line of a quote', () => {
		it('removes the line and sends Enter at the end of the quote', () => {
			for (const doc of ['> one\n> ', '> one\n>', '> one\n']) {
				const h = mountAt({ doc, from: 0, to: doc.length, caret: doc.length });
				h.key('Enter');
				expect(h.intents).toEqual([{ kind: 'enter', at: 5 }]);
				expect(h.view.state.doc.toString()).toBe('> one');
				editor?.destroy();
				host?.remove();
			}
		});

		it('leaves Enter on an empty line that is not the last, or under no text, to the keymap', () => {
			for (const [doc, at] of [
				['> one\n> \n> two', 8],
				['> \n> ', 5]
			] as const) {
				const h = mountAt({ doc, from: 0, to: doc.length, caret: at });
				h.key('Enter');
				expect(h.intents).toEqual([]);
				editor?.destroy();
				host?.remove();
			}
		});
	});

	describe('row 21: Backspace in a to-do', () => {
		it('sends Backspace as an intent at the start and at the end of the box', () => {
			const doc = '- [ ] task';
			for (const [at, sent] of [
				[2, true],
				[6, true],
				[7, false]
			] as const) {
				const h = mountAt({ doc, from: 0, to: doc.length, prefix: 2, item: true, caret: at });
				h.key('Backspace');
				expect(h.intents).toEqual(sent ? [{ kind: 'backspace' }] : []);
				editor?.destroy();
				host?.remove();
			}
		});
	});
});

describe('row 21: Backspace at the start of a list item', () => {
	it('makes a top-level item a paragraph, then joins the paragraph upward', () => {
		open('Alpha.\n\n- one\n- two', 2);
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha.\n\none\n\n- two');
		expect(block()).toMatchObject({ line: 2, lend: 2 });
		expect(caret()).toBe(lineStart(body(), 2));
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha. one\n\n- two');
	});

	it('is one undo step that restores the body and the caret', () => {
		open('Alpha.\n\n- one\n- two', 2);
		press({ kind: 'backspace' });
		press({ kind: 'history', dir: 'undo', at: 0 });
		expect(body()).toBe('Alpha.\n\n- one\n- two');
		expect(block()).toMatchObject({ line: 2, lend: 2 });
		expect(caret()).toBe(lineStart(body(), 2) + 2);
	});

	it('sets the paragraph apart from the items on either side, and a second Backspace joins it back', () => {
		open('- a\n- b\n- c', 1);
		press({ kind: 'backspace' });
		expect(body()).toBe('- a\n\nb\n\n- c');
		press({ kind: 'backspace' });
		expect(body()).toBe('- a b\n- c');
	});

	it('keeps the numbers of the ordered list below the paragraph', () => {
		open('1. a\n2. b\n3. c', 1);
		press({ kind: 'backspace' });
		expect(body()).toBe('1. a\n\nb\n\n3. c');
	});

	it('takes the box off a to-do', () => {
		open('- [ ] task', 0);
		press({ kind: 'backspace' });
		expect(body()).toBe('task');
		expect(caret()).toBe(0);
	});

	it('keeps the nested items of an item as a list below the paragraph', () => {
		open('- a\n  - a1', 0);
		pane().closed = [0];
		app.editBlock(pane(), 0, 2);
		press({ kind: 'backspace' });
		expect(body()).toBe('a\n\n  - a1');
		const list = parseBlocks(body())[1];
		expect(list?.kind === 'list' && list.items.map((it) => it.line)).toEqual([2]);
		expect(pane().closed).toEqual([]);
	});

	it('moves a nested item out one level', () => {
		open('- a\n  - b', 1);
		press({ kind: 'backspace' });
		expect(body()).toBe('- a\n- b');
	});

	it('joins an item whose text would not read as a paragraph', () => {
		open('- a\n- # b', 1);
		press({ kind: 'backspace' });
		expect(body()).toBe('- a # b');
	});
});

describe('row 22: Backspace at the start of a heading or a quote', () => {
	it('makes a heading a paragraph, then joins the paragraph upward', () => {
		open('Alpha.\n\n## Title', 2);
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha.\n\nTitle');
		expect(block()).toMatchObject({ line: 2, lend: 2 });
		expect(caret()).toBe(lineStart(body(), 2));
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha. Title');
	});

	it('is one undo step that restores the body and the caret', () => {
		open('Alpha.\n\n## Title', 2);
		press({ kind: 'backspace' });
		press({ kind: 'history', dir: 'undo', at: 0 });
		expect(body()).toBe('Alpha.\n\n## Title');
		expect(block()).toMatchObject({ line: 2, lend: 2 });
		expect(caret()).toBe(lineStart(body(), 2));
	});

	it('takes the marker off every line of a quote', () => {
		open('Alpha.\n\n> one\n> two', 2);
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha.\n\none\ntwo');
		expect(caret()).toBe(lineStart(body(), 2));
	});

	it('makes a heading of level 4 a paragraph', () => {
		open('Alpha.\n\n#### Deep', 2);
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha.\n\nDeep');
	});

	it('removes a heading that only has its marker and moves up', () => {
		open('Alpha.\n\n## ', 2);
		press({ kind: 'backspace' });
		expect(body()).toBe('Alpha.');
		expect(block()).toMatchObject({ line: 0, lend: 0 });
		expect(caret()).toBe(6);
	});

	it('keeps the session and the body of a quote it cannot make a paragraph', () => {
		const text = 'Alpha.\n\n> a\n>\n> b';
		open(text, 2);
		const s = session();
		press({ kind: 'backspace' });
		expect(session()).toBe(s);
		expect(body()).toBe(text);
	});

	it('keeps the session and the body of a table, a code block and a footnote', () => {
		for (const rest of ['| a | b |\n| - | - |\n| 1 | 2 |', '```\ncode\n```', '[^1]: note']) {
			const text = `Alpha.\n\n${rest}`;
			open(text, 2);
			const s = session();
			press({ kind: 'backspace' });
			expect(session()).toBe(s);
			expect(body()).toBe(text);
		}
	});
});

describe('row 18: Enter at the start of a block', () => {
	it('opens a blank block above a paragraph, and writes nothing', () => {
		open('Alpha.\n\nBeta.', 2);
		press({ kind: 'enter', at: 0 });
		expect(body()).toBe('Alpha.\n\nBeta.');
		expect(block()).toMatchObject({ line: 2, apart: true, blank: true });
		expect(caret()).toBe(6);
		app.exitEditor(body());
		expect(body()).toBe('Alpha.\n\nBeta.');
	});

	it('opens a blank block above the first block', () => {
		open('Alpha.\n\nBeta.', 0);
		press({ kind: 'enter', at: 0 });
		expect(body()).toBe('Alpha.\n\nBeta.');
		expect(block()).toMatchObject({ line: 0, apart: true, blank: true });
		expect(caret()).toBe(0);
	});

	it('opens a blank block above a heading from anywhere in its marker', () => {
		for (const at of [0, 1, 3]) {
			open('Alpha.\n\n## Title', 2, at);
			press({ kind: 'enter', at });
			expect(body()).toBe('Alpha.\n\n## Title');
			expect(block()).toMatchObject({ line: 2, apart: true, blank: true });
			expect(caret()).toBe(6);
		}
	});

	it('opens a blank block above a quote from anywhere in its first marker', () => {
		for (const at of [0, 2]) {
			open('Alpha.\n\n> quoted', 2, at);
			press({ kind: 'enter', at });
			expect(body()).toBe('Alpha.\n\n> quoted');
			expect(block()).toMatchObject({ line: 2, apart: true, blank: true });
			expect(caret()).toBe(6);
		}
	});

	it('opens a blank block between a list and the paragraph below it', () => {
		open('- a\n\nBeta.', 2);
		press({ kind: 'enter', at: 0 });
		expect(body()).toBe('- a\n\nBeta.');
		expect(block()).toMatchObject({ line: 2, apart: true, blank: true });
		expect(caret()).toBe(3);
	});

	it('leaves a blank block above the first block down to that block, and not up', () => {
		open('Alpha.\n\nBeta.', 0);
		press({ kind: 'enter', at: 0 });
		const s = session();
		press({ kind: 'leave', dir: 'up', x: 0 });
		expect(session()).toBe(s);
		press({ kind: 'leave', dir: 'down', x: 0 });
		expect(block()).toMatchObject({ line: 0, lend: 0 });
		expect(block()?.apart).toBeUndefined();
	});

	it('takes a block kind in a blank block above the first block', () => {
		open('Alpha.', 0);
		press({ kind: 'enter', at: 0 });
		press({ kind: 'block', to: 'h2', at: 0 });
		expect(body()).toBe('## \n\nAlpha.');
		expect(block()).toMatchObject({ line: 0 });
		expect(caret()).toBe(3);
	});
});

describe('rows 18 and 24 in the pane', () => {
	let host: HTMLElement;
	let comp: ReturnType<typeof mount> | null = null;

	beforeEach(() => {
		chunk.hold();
		host = document.createElement('div');
		document.body.append(host);
	});

	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		if (comp) void unmount(comp);
		comp = null;
		host.remove();
	});

	function show(text: string) {
		notes.all = [{ ...NOTE, body: text }];
		comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
		flushSync();
	}

	async function land() {
		chunk.land();
		await vi.waitUntil(() => host.querySelector('.blk .cm-content, .blk.kp'));
		flushSync();
	}

	const first = () => host.querySelector('.body > p:not(.kp-probe)')!;
	const above = () =>
		host.querySelector('.blk')!.compareDocumentPosition(first()) & Node.DOCUMENT_POSITION_FOLLOWING;

	for (const justify of ['off', 'kp'] as const) {
		it(`Enter at the start of a paragraph opens a block above it, justify ${justify}`, async () => {
			prefs.set('justify', justify);
			show('Alpha.\n\nBeta.');
			app.editBlock(pane(), 2, lineStart('Alpha.\n\nBeta.', 2));
			flushSync();
			await land();
			expect(host.querySelector(justify === 'off' ? '.blk .cm-content' : '.blk.kp')).not.toBeNull();
			await userEvent.keyboard('{Enter}');
			flushSync();
			expect(block()).toMatchObject({ line: 2, apart: true, blank: true });
			expect(body()).toBe('Alpha.\n\nBeta.');
			await vi.waitUntil(() => host.querySelector('.blk .cm-content'));
			await userEvent.keyboard('x{Escape}');
			expect(body()).toBe('Alpha.\n\nx\n\nBeta.');
		});
	}

	it('a second Enter at the end of a quote leaves it for a blank block below', async () => {
		show('> one');
		app.editBlock(pane(), 0, 5);
		flushSync();
		await land();
		await userEvent.keyboard('{Enter}');
		expect(app.insert!.buffer!()).toBe('> one\n> ');
		await userEvent.keyboard('{Enter}');
		flushSync();
		expect(body()).toBe('> one');
		expect(block()).toMatchObject({ line: 2, apart: true, blank: true });
		await vi.waitUntil(() => host.querySelector('.blk .cm-content'));
		await userEvent.keyboard('x{Escape}');
		expect(body()).toBe('> one\n\nx');
	});

	it('draws a blank block above the first block in front of it', async () => {
		show('Alpha.\n\nBeta.');
		app.editBlock(pane(), 0, 0);
		press({ kind: 'enter', at: 0 });
		flushSync();
		expect(above()).toBeTruthy();
		expect(first().textContent).toBe('Alpha.');
	});

	it('keeps a key typed above the first block before the editor loads', async () => {
		show('Alpha.\n\nBeta.');
		app.editBlock(pane(), 0, 0);
		press({ kind: 'enter', at: 0 });
		flushSync();
		await userEvent.keyboard('x');
		expect(app.insert!.buffer!()).toBe('x\n\nAlpha.\n\nBeta.');
		await land();
		expect(app.insert!.buffer!()).toBe('x\n\nAlpha.\n\nBeta.');
		await userEvent.keyboard('y{Escape}');
		expect(body()).toBe('xy\n\nAlpha.\n\nBeta.');
	});
});
