import { deleteCharBackward, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { NoteHistory } from '$lib/notes/history';
import type { Note } from '$lib/notes/types';

import { mountBlockEditor, type BlockEditorHandle, type BlockIntent } from './block-editor';
import type { CollabTarget } from './editor-core';
import { mountParaEditor } from './para-editor';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));

const NOTES: Note[] = [
	{
		id: 'e',
		title: 'Evergreen notes',
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	},
	...['Old pier', 'harbor'].map((title) => ({
		id: title,
		title,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	}))
];

interface Editor {
	type(ch: string): void;
	backspace(): void;
	key(name: string, init?: KeyboardEventInit): KeyboardEvent;
	select(anchor: number, head: number): void;
	selection(): [number, number];
	/** The editor's undo, for a doc that isn't synced. */
	undo(): void;
	paste(text: string): void;
	/** Settles once the popup is up and accepts keys, or once it would be. */
	settle(): Promise<void>;
	/** Each row's title, with ` (new)` after a row marked new. */
	rows(): string[] | null;
	selected(): number;
	click(row: number): void;
	buffer(): string;
	caret(): number;
	intents: BlockIntent[];
	exits: string[];
}

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
	Reflect.deleteProperty(navigator, 'platform');
});

function newHost(): HTMLElement {
	host = document.createElement('div');
	host.style.cssText = 'width: 400px; font: 16px monospace';
	document.body.append(host);
	return host;
}

const keydown = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
	const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	target.dispatchEvent(ev);
	return ev;
};

const pasteInto = (target: HTMLElement, text: string) => {
	const data = new DataTransfer();
	data.setData('text/plain', text);
	target.dispatchEvent(
		new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
	);
};

const press = (row: Element | undefined) =>
	row?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));

function rowsOf(card: Element | null, row: string, label: string, detail: string) {
	if (!card) return null;
	return [...card.querySelectorAll(row)].map((r) => {
		const title = r.querySelector(label)?.textContent ?? '';
		return r.querySelector(detail)?.textContent === 'new' ? `${title} (new)` : title;
	});
}

function block(doc: string, caret: number, collab?: CollabTarget): Editor {
	const el = newHost();
	const intents: BlockIntent[] = [];
	const exits: string[] = [];
	editor = mountBlockEditor(el, {
		doc,
		collab,
		from: 0,
		to: doc.length,
		prefix: 0,
		item: false,
		caret,
		paste: { note: () => 'spec-note' },
		completions: { notes: () => NOTES, self: '' },
		onExit: (b) => exits.push(b),
		onRange: () => {},
		onIntent: (i) => intents.push(i)
	});
	const view = EditorView.findFromDOM(el)!;
	const content = el.querySelector<HTMLElement>('.cm-content')!;
	const card = () => el.querySelector('.cm-tooltip-autocomplete');
	return {
		type: (ch) => view.dispatch(view.state.replaceSelection(ch), { userEvent: 'input.type' }),
		backspace: () => void deleteCharBackward(view),
		key: (name, init) => keydown(content, name, init),
		select: (anchor, head) => view.dispatch({ selection: { anchor, head } }),
		selection: () => {
			const { from, to } = view.state.selection.main;
			return [from, to];
		},
		undo: () => void undo(view),
		paste: (text) => pasteInto(content, text),
		// The library queries after a typing pause and ignores an accept in
		// the first 75 ms of a popup.
		settle: () => new Promise((r) => setTimeout(r, 300)),
		rows: () => rowsOf(card(), 'li', '.cm-completionLabel', '.cm-completionDetail'),
		selected: () => [...(card()?.querySelectorAll('li') ?? [])].findIndex((r) => r.ariaSelected),
		click: (row) => press(card()?.querySelectorAll('li')[row]),
		buffer: () => editor!.buffer(),
		caret: () => view.state.selection.main.head,
		intents,
		exits
	};
}

/** The DOM point at `off` in a paragraph painted on one line. */
function pointIn(el: HTMLElement, off: number): [Node, number] {
	const walk = document.createTreeWalker(el.querySelector('.kp-line')!, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n; n = walk.nextNode()) {
		const len = n.textContent!.length;
		if (off <= len) return [n, off];
		off -= len;
	}
	return [el.querySelector('.kp-line')!, 0];
}

function para(doc: string, caret: number, collab?: CollabTarget): Editor {
	const el = newHost();
	const intents: BlockIntent[] = [];
	const exits: string[] = [];
	const offset = (node: Node, off: number) => {
		const r = document.createRange();
		r.setStart(el.querySelector('.kp-line')!, 0);
		r.setEnd(node, off);
		return r.toString().length;
	};
	editor = mountParaEditor(el, {
		doc,
		collab,
		from: 0,
		to: doc.length,
		caret,
		measure: (s) => s.length * 10,
		paste: { note: () => 'spec-note' },
		completions: { notes: () => NOTES, self: '' },
		onExit: (b) => exits.push(b),
		onRange: () => {},
		onIntent: (i) => intents.push(i)
	});
	const card = () => el.querySelector('.link-complete');
	return {
		type: (ch) =>
			el.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertText',
					data: ch,
					bubbles: true,
					cancelable: true
				})
			),
		backspace: () =>
			el.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'deleteContentBackward',
					bubbles: true,
					cancelable: true
				})
			),
		key: (name, init) => keydown(el, name, init),
		select: (anchor, head) =>
			document.getSelection()!.setBaseAndExtent(...pointIn(el, anchor), ...pointIn(el, head)),
		selection: () => {
			const sel = document.getSelection()!;
			const a = offset(sel.anchorNode!, sel.anchorOffset);
			const b = offset(sel.focusNode!, sel.focusOffset);
			return [Math.min(a, b), Math.max(a, b)];
		},
		undo: () => void keydown(el, 'z', { ctrlKey: true }),
		paste: (text) => pasteInto(el, text),
		settle: () => Promise.resolve(),
		rows: () => rowsOf(card(), '[role="option"]', '.label', '.detail'),
		selected: () =>
			[...(card()?.querySelectorAll('[role="option"]') ?? [])].findIndex((r) =>
				r.hasAttribute('aria-selected')
			),
		click: (row) => press(card()?.querySelectorAll('[role="option"]')[row]),
		buffer: () => editor!.buffer(),
		caret: () => {
			const sel = document.getSelection()!;
			const r = document.createRange();
			r.setStart(el.querySelector('.kp-line')!, 0);
			r.setEnd(sel.focusNode!, sel.focusOffset);
			return r.toString().length;
		},
		intents,
		exits
	};
}

/** Mounts `before + after` with the caret between, then types the last
    character of `before`, as the popup only opens on typing. */
async function open(
	mount: (doc: string, caret: number) => Editor,
	before: string,
	after = ''
): Promise<Editor> {
	const doc = before.slice(0, -1) + after;
	const ed = mount(doc, before.length - 1);
	ed.type(before.slice(-1));
	await ed.settle();
	return ed;
}

describe.each([
	['the block editor', block],
	['the paragraph editor', para]
])('%s', (_, mount) => {
	it('Enter on a note writes its title and closes the pair', async () => {
		const ed = await open(mount, 'see [[Ever');
		ed.key('Enter');
		expect(ed.buffer()).toBe('see [[Evergreen notes]]');
		expect(ed.caret()).toBe('see [[Evergreen notes]]'.length);
	});

	it('Enter before a closing pair writes one pair', async () => {
		const ed = await open(mount, 'see [[Ever', ']]');
		ed.key('Enter');
		expect(ed.buffer()).toBe('see [[Evergreen notes]]');
		expect(ed.caret()).toBe('see [[Evergreen notes]]'.length);
	});

	it('lists the note, then the typed title marked new', async () => {
		const ed = await open(mount, 'see [[Ever');
		expect(ed.rows()).toEqual(['Evergreen notes', 'Ever (new)']);
		expect(ed.selected()).toBe(0);
	});

	it('offers no new row for a title that folds to a note', async () => {
		const ed = await open(mount, 'see [[evergreen notes');
		expect(ed.rows()).toEqual(['Evergreen notes']);
	});

	it('with no note to match, offers the typed title alone, selected', async () => {
		const ed = await open(mount, 'see [[Zqxv new');
		expect(ed.rows()).toEqual(['Zqxv new (new)']);
		expect(ed.selected()).toBe(0);
	});

	it('Enter on the new row closes the link in the one paragraph', async () => {
		const ed = await open(mount, 'see [[Zqxv new');
		ed.key('Enter');
		expect(ed.buffer()).toBe('see [[Zqxv new]]');
		expect(ed.caret()).toBe('see [[Zqxv new]]'.length);
		expect(ed.intents).toEqual([]);
		expect(ed.rows()).toBeNull();
	});

	it('Enter on the new row before a closing pair writes one pair', async () => {
		const ed = await open(mount, 'see [[Zqxv new', ']]');
		ed.key('Enter');
		expect(ed.buffer()).toBe('see [[Zqxv new]]');
		expect(ed.caret()).toBe('see [[Zqxv new]]'.length);
	});

	it('Tab and a click accept the new row too', async () => {
		const tab = await open(mount, 'see [[Zqxv new', ']]');
		tab.key('Tab');
		expect(tab.buffer()).toBe('see [[Zqxv new]]');
		expect(tab.caret()).toBe('see [[Zqxv new]]'.length);
		editor?.destroy();
		host?.remove();
		const click = await open(mount, 'see [[Ever');
		click.click(1);
		expect(click.buffer()).toBe('see [[Ever]]');
		expect(click.caret()).toBe('see [[Ever]]'.length);
	});

	it('Escape closes the popup and leaves the text and the caret', async () => {
		const ed = await open(mount, 'see [[Ever');
		ed.key('Escape');
		expect(ed.rows()).toBeNull();
		expect(ed.buffer()).toBe('see [[Ever');
		expect(ed.caret()).toBe('see [[Ever'.length);
		expect(ed.exits).toEqual([]);
	});

	it("doesn't open a popup on the pair alone", async () => {
		const ed = await open(mount, 'see [[');
		expect(ed.rows()).toBeNull();
	});
});

function live(text: string): { collab: CollabTarget; history: NoteHistory } {
	const ydoc = new Y.Doc();
	const ytext = ydoc.getText('body');
	ytext.insert(0, text);
	const history = new NoteHistory(ytext);
	return { collab: { text: ytext, awareness: new Awareness(ydoc), history: history.um }, history };
}

const TEXT = 'see the probe now';
const LINKED = 'see [[|the probe]] now';
const chord = (ed: Editor) => ed.key('k', { ctrlKey: true });
/** On a Mac host CodeMirror takes Ctrl+K to delete the rest of the line. */
const metaK = (ed: Editor) => ed.key('k', { metaKey: true });
const button = () => editor!.format('link');

describe.each([
	['the block editor', block],
	['the paragraph editor', para]
])('in %s', (_, mount) => {
	beforeEach(() => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
	});

	describe.each([
		['the link chord', (ed: Editor) => expect(chord(ed).defaultPrevented).toBe(true)],
		['the Link button', () => button()]
	])('%s', (_, press) => {
		async function linked(text = TEXT, from = 4, to = 13, collab?: CollabTarget) {
			const ed = mount(text, 0, collab);
			ed.select(from, to);
			press(ed);
			await ed.settle();
			return ed;
		}

		it('makes the selection the alias of a link with no title, ranked by the alias', async () => {
			const ed = await linked();
			expect(ed.buffer()).toBe(LINKED);
			expect(ed.caret()).toBe(6);
			expect(ed.rows()).toEqual(['the probe (new)']);
			expect(ed.selected()).toBe(0);
		});

		it('Enter on the new row as it opened makes the alias the title', async () => {
			const ed = await linked();
			ed.key('Enter');
			expect(ed.buffer()).toBe('see [[the probe]] now');
		});

		it('Enter on a note titled exactly as the alias drops the alias', async () => {
			const ed = await linked('see harbor now', 4, 10);
			expect(ed.rows()).toEqual(['harbor']);
			ed.key('Enter');
			expect(ed.buffer()).toBe('see [[harbor]] now');
		});

		it('keeps an alias that differs from the title in case', async () => {
			const ed = await linked('see Harbor now', 4, 10);
			expect(ed.rows()).toEqual(['harbor']);
			ed.key('Enter');
			expect(ed.buffer()).toBe('see [[harbor|Harbor]] now');
		});

		it('ranks by the typed title, then by the alias again once it is deleted', async () => {
			const ed = await linked('see harbor now', 4, 10);
			for (const ch of 'old') ed.type(ch);
			await ed.settle();
			expect(ed.rows()).toEqual(['Old pier', 'old (new)']);
			for (let i = 0; i < 3; i++) ed.backspace();
			await ed.settle();
			expect(ed.buffer()).toBe('see [[|harbor]] now');
			expect(ed.rows()).toEqual(['harbor']);
		});

		it('a picked title goes before the alias', async () => {
			const ed = await linked('see harbor now', 4, 10);
			for (const ch of 'old') ed.type(ch);
			await ed.settle();
			ed.key('Enter');
			expect(ed.buffer()).toBe('see [[Old pier|harbor]] now');
		});

		it('one undo after it gives the text back', async () => {
			const ed = await linked();
			ed.undo();
			expect(ed.buffer()).toBe(TEXT);
		});

		it('one undo after a row is taken gives the link with no title back', async () => {
			const ed = await linked();
			ed.key('Enter');
			ed.undo();
			expect(ed.buffer()).toBe(LINKED);
		});

		it('one undo on a synced doc after a row is taken gives the link with no title back', async () => {
			const { collab, history } = live(TEXT);
			const ed = await linked(TEXT, 4, 13, collab);
			ed.key('Enter');
			expect(collab.text.toString()).toBe('see [[the probe]] now');
			history.um.undo();
			expect(collab.text.toString()).toBe(LINKED);
			history.um.undo();
			expect(collab.text.toString()).toBe(TEXT);
		});

		it('Escape with the popup open puts the text back, selected, and the block stays open', async () => {
			const ed = await linked();
			ed.key('Escape');
			expect(ed.buffer()).toBe(TEXT);
			expect(ed.selection()).toEqual([4, 13]);
			expect(ed.rows()).toBeNull();
			expect(ed.exits).toEqual([]);
		});

		it('Escape after a typed title closes the popup, then the block', async () => {
			const ed = await linked();
			ed.type('E');
			await ed.settle();
			ed.key('Escape');
			expect(ed.buffer()).toBe('see [[E|the probe]] now');
			expect(ed.exits).toEqual([]);
			ed.key('Escape');
			expect(ed.exits).toEqual(['see [[E|the probe]] now']);
		});

		it('a typed URL taken as a new title makes a web link of the alias', async () => {
			const ed = await linked();
			for (const ch of 'https://example.com') ed.type(ch);
			await ed.settle();
			expect(ed.rows()).toEqual(['https://example.com (new)']);
			ed.key('Enter');
			expect(ed.buffer()).toBe('see [the probe](https://example.com) now');
		});

		it('a URL pasted in the empty title makes a web link of the alias', async () => {
			const ed = await linked();
			ed.paste('https://example.com');
			expect(ed.buffer()).toBe('see [the probe](https://example.com) now');
			expect(ed.caret()).toBe('see [the probe](https://example.com)'.length);
		});

		it('makes a selected whole link the text it shows', async () => {
			const ed = await linked('see [[Gabbro|the probe]] now', 4, 24);
			expect(ed.buffer()).toBe(TEXT);
			expect(ed.selection()).toEqual([4, 13]);
			expect(ed.rows()).toBeNull();
		});
	});

	it('Escape with the popup shut puts the text back too, and so does an empty alias', () => {
		const ed = mount(LINKED, 6);
		ed.key('Escape');
		expect(ed.buffer()).toBe(TEXT);
		expect(ed.selection()).toEqual([4, 13]);
		expect(ed.exits).toEqual([]);
		editor?.destroy();
		host?.remove();
		const empty = mount('see [[|]] now', 6);
		empty.key('Escape');
		expect(empty.buffer()).toBe('see  now');
		expect(empty.exits).toEqual([]);
	});

	it('the Link button with no selection types the pair and lists no title', async () => {
		const ed = mount(TEXT, 4);
		button();
		await ed.settle();
		expect(ed.buffer()).toBe('see [[the probe now');
		expect(ed.caret()).toBe(6);
		expect(ed.rows()).toBeNull();
	});

	it('the chord with no selection changes nothing and leaves the key alone', () => {
		const ed = mount(TEXT, 4);
		expect(metaK(ed).defaultPrevented).toBe(false);
		expect(ed.buffer()).toBe(TEXT);
	});

	it.each([
		['across the edge of a mark', 'see **the pro**be now', 6, 17],
		['inside a code span', 'see `the probe` now', 5, 14],
		['with a bracket in it', 'see the [probe now', 4, 14],
		['with a bar in it', 'see the |probe now', 4, 14]
	])('a selection %s: neither control changes anything', (_, text, from, to) => {
		const ed = mount(text, 0);
		ed.select(from, to);
		expect(metaK(ed).defaultPrevented).toBe(false);
		button();
		expect(ed.buffer()).toBe(text);
	});

	it('the chord is Cmd+K on a Mac, where Ctrl+K is not', async () => {
		Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
		const ed = mount(TEXT, 0);
		ed.select(4, 13);
		chord(ed);
		expect(ed.buffer()).not.toContain('[[');
		editor?.destroy();
		host?.remove();
		const mac = mount(TEXT, 0);
		mac.select(4, 13);
		expect(mac.key('k', { metaKey: true }).defaultPrevented).toBe(true);
		expect(mac.buffer()).toBe(LINKED);
	});
});
