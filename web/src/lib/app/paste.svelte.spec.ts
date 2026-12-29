import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import '$lib/styles/kp.css';

import { blockBounds } from '$lib/notes/edit';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { SOURCE_TYPE } from '$lib/notes/kp-copy';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import { mountBlockEditor, type BlockEditorHandle, type BlockIntent } from './block-editor';
import { mountParaEditor } from './para-editor';
import { prefs } from './prefs.svelte';
import { app, type InsertSession, type NotePaneState } from './state.svelte';

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
});

function clipboard(types: Record<string, string>): DataTransfer {
	const dt = new DataTransfer();
	for (const [type, value] of Object.entries(types)) dt.setData(type, value);
	return dt;
}

/** `«` and `»` mark the selection, `|` a caret; both are taken out of the text. */
function marked(src: string): { text: string; from: number; to: number } {
	const caret = src.indexOf('|');
	if (caret >= 0) return { text: src.replace('|', ''), from: caret, to: caret };
	const from = src.indexOf('«');
	const to = src.indexOf('»') - 1;
	return { text: src.replace('«', '').replace('»', ''), from, to };
}

interface Harness {
	intents: BlockIntent[];
	paste(types: Record<string, string>): void;
	buffer(): string;
	caret(): number;
	undo(): void;
}

function block(
	doc: string,
	span: { from: number; to: number; prefix?: number; item?: boolean },
	sel: { from: number; to: number }
): Harness {
	host = document.createElement('div');
	host.style.width = '400px';
	document.body.append(host);
	const intents: BlockIntent[] = [];
	editor = mountBlockEditor(host, {
		doc,
		paste: { note: () => 'spec-note' },
		prefix: span.prefix ?? 0,
		item: span.item ?? false,
		from: span.from,
		to: span.to,
		caret: sel.from,
		onExit() {},
		onRange() {},
		onIntent: (i) => intents.push(i)
	});
	const view = EditorView.findFromDOM(host)!;
	view.dispatch({ selection: { anchor: sel.from, head: sel.to } });
	return {
		intents,
		paste: (types) =>
			view.contentDOM.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: clipboard(types), bubbles: true })
			),
		buffer: () => editor!.buffer(),
		caret: () => view.state.selection.main.head,
		undo: () => undo(view)
	};
}

/** The paragraph editor over one paragraph `text` that fits on one line. */
function para(text: string, sel: { from: number; to: number }): Harness {
	host = document.createElement('div');
	host.style.cssText = 'width: 600px; font: 16px monospace';
	document.body.append(host);
	const el = host;
	const intents: BlockIntent[] = [];
	editor = mountParaEditor(el, {
		doc: text,
		paste: { note: () => 'spec-note' },
		from: 0,
		to: text.length,
		caret: sel.from,
		measure: (s) => s.length * 10,
		onExit() {},
		onRange() {},
		onIntent: (i) => intents.push(i)
	});
	const line = () => el.querySelector('.kp-line')!;
	/** The painted line draws each mark as an element, so it has several text nodes. */
	const point = (at: number): [Node, number] => {
		const walk = document.createTreeWalker(line(), NodeFilter.SHOW_TEXT);
		let n = walk.nextNode();
		for (; n && at > n.nodeValue!.length; n = walk.nextNode()) at -= n.nodeValue!.length;
		return n ? [n, at] : [line(), 0];
	};
	document.getSelection()!.setBaseAndExtent(...point(sel.from), ...point(sel.to));
	return {
		intents,
		paste: (types) =>
			el.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: clipboard(types), bubbles: true })
			),
		buffer: () => editor!.buffer(),
		caret: () => {
			const s = document.getSelection()!;
			if (!s.focusNode || !line().contains(s.focusNode)) return -1;
			const r = document.createRange();
			r.setStart(line(), 0);
			r.setEnd(s.focusNode, s.focusOffset);
			return r.toString().length;
		},
		undo: () =>
			el.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
			)
	};
}

const editors = {
	'the block editor': (src: string) => {
		const m = marked(src);
		return block(m.text, { from: 0, to: m.text.length }, m);
	},
	'the paragraph editor': (src: string) => {
		const m = marked(src);
		return para(m.text, m);
	}
};

describe('row 37: a URL pasted over a selection', () => {
	for (const [name, open] of Object.entries(editors)) {
		describe(name, () => {
			it('makes a link, the caret after it, and one undo takes it back', () => {
				const h = open('see «the docs» here');
				h.paste({ 'text/plain': 'https://example.com/a' });
				expect(h.buffer()).toBe('see [the docs](https://example.com/a) here');
				expect(h.caret()).toBe('see [the docs](https://example.com/a)'.length);
				h.undo();
				expect(h.buffer()).toBe('see the docs here');
			});

			for (const [src, clip, out] of <[string, string, string][]>[
				['see «the docs» here', 'not a url', 'see not a url here'],
				['see «http://a.b» here', 'https://example.com', 'see https://example.com here'],
				['see «the docs» here', 'https://x.y/a_(b)', 'see [the docs](https://x.y/a_%28b%29) here'],
				['see «docs (old)» here', 'https://x.y', 'see [docs (old)](https://x.y) here'],
				['[«x»](https://old.com)', 'https://new.com', '[x](https://new.com)'],
				['[x](«https://old.com»)', 'https://x.y/a_(b)', '[x](https://x.y/a_%28b%29)'],
				['see [[the «docs»]]', 'https://x.y', 'see [[the https://x.y]]'],
				['see https://a.b/«docs»', 'https://x.y', 'see https://a.b/https://x.y'],
				['see the docs|', 'https://example.com', 'see the docshttps://example.com'],
				['a `code «span» b', 'https://example.com', 'a `code https://example.com b'],
				['a `code` «word» b', 'https://example.com', 'a `code` [word](https://example.com) b'],
				['see «a [b]» here', 'https://example.com', 'see https://example.com here']
			])
				it(`pastes ${JSON.stringify(clip)} over ${JSON.stringify(src)}`, () => {
					const h = open(src);
					h.paste({ 'text/plain': clip });
					expect(h.buffer()).toBe(out);
				});

			it('trims the URL', () => {
				const h = open('see «the docs» here');
				h.paste({ 'text/plain': '  https://example.com/a\n' });
				expect(h.buffer()).toBe('see [the docs](https://example.com/a) here');
			});
		});
	}

	it("doesn't make a link in a code block", () => {
		const doc = '```\nsee the docs\n```';
		const h = block(doc, { from: 0, to: doc.length }, { from: 8, to: 11 });
		h.paste({ 'text/plain': 'https://example.com' });
		expect(h.buffer()).toBe('```\nsee https://example.com docs\n```');
	});

	it('makes a link in a list item, past its marker', () => {
		const doc = 'intro\n\n- see the docs';
		const h = block(doc, { from: 7, to: doc.length, prefix: 2, item: true }, { from: 13, to: 21 });
		h.paste({ 'text/plain': 'https://example.com' });
		expect(h.buffer()).toBe('intro\n\n- see [the docs](https://example.com)');
	});
});

/** An item block over `src`, whose last line is the item; `|` marks the caret. */
function item(src: string): Harness {
	const m = marked(src);
	const from = m.text.lastIndexOf('\n') + 1;
	const prefix = /^\s*(?:[-*+]|\d+[.)]) /.exec(m.text.slice(from))![0].length;
	return block(m.text, { from, to: m.text.length, prefix, item: true }, m);
}

describe('row 38: lines pasted into a list item', () => {
	it('sends the lines to the app, with the caret past the marker', () => {
		const h = item('- one|');
		h.paste({ 'text/plain': 'two\nthree' });
		expect(h.intents).toEqual([{ kind: 'paste', at: 3, text: 'two\nthree' }]);
		expect(h.buffer()).toBe('- one');
	});

	it('deletes the selection first', () => {
		const h = item('- a «XY»z');
		h.paste({ 'text/plain': 'b\r\nc' });
		expect(h.buffer()).toBe('- a z');
		expect(h.intents).toEqual([{ kind: 'paste', at: 2, text: 'b\r\nc' }]);
	});

	it('pastes a text whose later lines are empty as its first line, as one undo', () => {
		const h = item('- a|');
		h.paste({ 'text/plain': 'b\n' });
		expect(h.buffer()).toBe('- ab');
		expect(h.intents).toEqual([]);
		h.undo();
		expect(h.buffer()).toBe('- a');
	});

	it('leaves a paragraph to the plain paste', () => {
		const h = block('one', { from: 0, to: 3 }, { from: 3, to: 3 });
		h.paste({ 'text/plain': 'two\nthree' });
		expect(h.buffer()).toBe('onetwo\nthree');
		expect(h.intents).toEqual([]);
	});
});

describe('row 38: the paste intent', () => {
	const note = (body: string): Note => ({
		id: 'n1',
		title: 'paste fixture',
		body,
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	});
	const pane = () => app.panes[0] as NotePaneState;
	const body = () => notes.byId('n1')!.body;
	const session = () => app.insert as InsertSession;
	const block = () => {
		const s = app.insert;
		return s?.on === 'note' ? s.block : undefined;
	};

	beforeEach(() => {
		prefs.set('vim', 'off');
		notes.update = async (_id, patch) => ({ ...note(''), ...patch });
		saves.drain = () => Promise.resolve();
		if (app.mode !== 'reader') app.exitEditor(null);
		app.overlay = null;
		app.surface = null;
		app.lastChange = null;
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
	});

	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
	});

	function paste(start: string, line: number, at: number, text: string) {
		notes.all = [note(start)];
		const b = blockBounds(start, { line, lend: line });
		app.editBlock(pane(), line, b.from + b.prefix + at);
		app.blockIntent(session(), { kind: 'paste', at, text }, body());
	}

	it('writes the items, reopens the last one after the text, and one undo takes it back', () => {
		paste('intro\n\n- one\n- z', 2, 3, 'two\nthree');
		expect(body()).toBe('intro\n\n- onetwo\n- three\n- z');
		expect(block()?.line).toBe(3);
		const b = blockBounds(body(), { line: 3, lend: 3 });
		expect(session().caret).toBe(b.from + b.prefix + 5);
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe('intro\n\n- one\n- z');
		expect(block()?.line).toBe(2);
		expect(session().caret).toBe(blockBounds(body(), { line: 2, lend: 2 }).to);
	});

	it('numbers an ordered list again, the items below too', () => {
		paste('1. a\n2. z', 0, 1, '\nb\nc');
		expect(body()).toBe('1. a\n2. b\n3. c\n4. z');
		expect(block()?.line).toBe(2);
	});

	it('puts the items under an open parent first among its children', () => {
		paste('- a\n  - child', 0, 1, '\nb\nc');
		expect(body()).toBe('- a\n  - b\n  - c\n  - child');
	});

	it('puts the items after a shut parent', () => {
		notes.all = [note('- a\n  - child')];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [0] }];
		const b = blockBounds(body(), { line: 0, lend: 0 });
		app.editBlock(pane(), 0, b.from + b.prefix + 1);
		app.blockIntent(session(), { kind: 'paste', at: 1, text: '\nb' }, body());
		expect(body()).toBe('- a\n  - child\n- b');
	});

	it('keeps the session when no later line has text', () => {
		paste('- a', 0, 1, 'b\n');
		expect(body()).toBe('- a');
		expect(block()?.line).toBe(0);
	});
});

describe('row 36: a paste with HTML', () => {
	for (const [name, open] of Object.entries(editors)) {
		describe(name, () => {
			it('pastes the markdown for it, as one undo', () => {
				const h = open('x | y');
				h.paste({ 'text/html': '<p>a <b>bold</b> word</p>', 'text/plain': 'a bold word' });
				expect(h.buffer()).toBe('x a **bold** word y');
				expect(h.caret()).toBe('x a **bold** word'.length);
				h.undo();
				expect(h.buffer()).toBe('x  y');
			});

			it('replaces the selection with it', () => {
				const h = open('x «old» y');
				h.paste({ 'text/html': '<i>new</i>', 'text/plain': 'new' });
				expect(h.buffer()).toBe('x *new* y');
			});

			it('pastes the source of a copy from the app, and the app’s own HTML as plain text', () => {
				const html = '<div data-ashtwin><p><strong>a</strong></p></div>';
				const h = open('x |');
				h.paste({ 'text/html': html, 'text/plain': 'a' });
				h.paste({ 'text/html': html, 'text/plain': 'a', [SOURCE_TYPE]: '**b**' });
				expect(h.buffer()).toBe('x a**b**');
			});

			it('pastes text/plain when the HTML has no formatting', () => {
				const h = open('x |');
				h.paste({
					'text/html': '<div><span style="color:#000">let x = 1;</span></div>',
					'text/plain': 'let x = 1;'
				});
				expect(h.buffer()).toBe('x let x = 1;');
			});
		});
	}

	it('pastes text/plain in a code block', () => {
		const doc = '```\ncode\n```';
		const h = block(doc, { from: 0, to: doc.length }, { from: 8, to: 8 });
		h.paste({ 'text/html': '<p><b>x</b></p>', 'text/plain': 'x', [SOURCE_TYPE]: '**x**' });
		expect(h.buffer()).toBe('```\ncodex\n```');
	});

	it('makes a list pasted into a list item into items', () => {
		const h = item('- a|');
		h.paste({ 'text/html': '<ul><li>b</li><li><b>c</b></li></ul>', 'text/plain': 'b\nc' });
		expect(h.intents).toEqual([{ kind: 'paste', at: 1, text: '- b\n- **c**' }]);
	});
});
