import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { loadBlockEditor, loadEditor, loadParaEditor } from '$lib/app/editor-chunk';
import { handleKeydown } from '$lib/app/keys';
import { HEADING_DIAL, PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { releaseField } from '$lib/dom';
import { applyEdits, editsOnto } from '$lib/notes/diff';
import { heldWrites } from '$lib/notes/docs-shared.svelte';
import { EDIT, NoteHistory } from '$lib/notes/history';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { markUnsynced, storedSaves, storeSave, unsyncedIds } from '$lib/notes/unsynced';
import type { Note } from '$lib/notes/types';

import tallFace from '@fontsource/source-serif-4/files/source-serif-4-latin-600-normal.woff2?url';

import NotePane from './NotePane.svelte';

/** The synced doc a test lends the pane, or null for the plain arm. */
const synced = vi.hoisted(() => ({
	doc: null as null | { ydoc: Y.Doc; text: Y.Text; awareness: Awareness },
	history: null as null | NoteHistory,
	flush: null as null | (() => void)
}));
const titles = vi.hoisted(() => ({
	/** The doc's `meta.typing`. */
	typing: null as string | null,
	committed: [] as string[],
	/** Whether this device typed `typing`. */
	here: false,
	/** Delays the doc's first sync until it resolves; null doesn't delay it. */
	gate: null as Promise<void> | null,
	barred: false,
	/** The doc a pane opens never syncs unless this is set. */
	syncs: false
}));

// A mounted pane opens a WebSocket for its note, and there's no server here.
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		get live() {
			const d = synced.doc;
			const history = synced.history ?? undefined;
			return d
				? { content: d.text, awareness: d.awareness, ready: true, writable: writable(), history }
				: null;
		},
		whenReady: titles.syncs
			? (titles.gate ?? Promise.resolve()).then(() => ({
					content: new Y.Text(),
					awareness: new Awareness(new Y.Doc()),
					meta: new Y.Doc().getMap('meta'),
					whenSynced: new Promise<never>(() => {})
				}))
			: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => synced.doc !== null,
	docEmpty: () => titles.committed.length === 0,
	typingHere: () => (titles.here ? titles.typing : null),
	writeTyping: (_id: string, given: string) => {
		titles.typing = given;
		return true;
	},
	commitTitle: () => {
		if (titles.barred) return true;
		if (titles.typing !== null) titles.committed.push(titles.typing);
		titles.typing = null;
		return true;
	},
	noteHistory: () => (writable() ? synced.history : null),
	flushStore: () => synced.flush?.(),
	spliceBody: (_id: string, body: string, from?: string, tracked = false) => {
		const d = synced.doc;
		if (!d || !writable()) return false;
		const cur = d.text.toString();
		if (cur === body) return true;
		d.ydoc.transact(() => applyEdits(d.text, editsOnto(cur, body, from)), tracked ? EDIT : 'local');
		return true;
	}
}));

function writable() {
	const owed = Object.values(storedSaves()).some((s) => s.note === 'n1');
	return synced.doc !== null && !owed && !heldWrites.has('n1');
}

const PARA =
	'Notes should be written to evolve, not to be filed. A note earns its keep by being linked, revisited, and rewritten, the garden metaphor over the archive metaphor. The failure mode of every notes app is the write-only append log.';

const NOTE: Note = {
	id: 'n1',
	title: 'modeless pane fixture',
	body: `${PARA}\n\n- a\n  - a1\n- b`,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const editorEl = () => host.querySelector<HTMLElement>('.blk .cm-editor');
const paragraphs = () => host.querySelectorAll('.body > p:not(.kp-probe)');
const view = () => EditorView.findFromDOM(host)!;
const shown = () =>
	host.querySelector('.cm-content')!.textContent.replaceAll(String.fromCharCode(0x200b), '');
const key = (name: string, init: KeyboardEventInit = {}) =>
	host
		.querySelector('.cm-content')!
		.dispatchEvent(
			new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })
		);
const type = (text: string) =>
	view().dispatch(view().state.replaceSelection(text), { userEvent: 'input.type' });

function open(note: Note, closed: number[] = [], width = 700) {
	if (comp) void unmount(comp);
	host.style.width = `${width}px`;
	notes.all = [note];
	app.panes = [{ type: 'note', id: note.id, cur: 0, closed }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width } });
	flushSync();
}

async function settled() {
	flushSync();
	await Promise.all([loadBlockEditor(), loadParaEditor()]);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

beforeEach(() => {
	prefs.set('vim', 'off');
	prefs.set('justify', 'off');
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.overlay = null;
	app.surface = null;
	titles.typing = null;
	titles.committed = [];
	titles.here = false;
	titles.gate = null;
	titles.syncs = false;
	titles.barred = false;
	host = document.createElement('div');
	document.body.append(host);
	open(NOTE);
});

afterEach(() => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('the block editor in the pane', () => {
	it("takes the paragraph's slot at the paragraph's width, the rest still rendered", async () => {
		const p = paragraphs()[0]!;
		const width = Math.round(p.getBoundingClientRect().width);
		app.editBlock(pane(), 0, 5);
		await settled();
		const blk = host.querySelector<HTMLElement>('.body > .blk')!;
		expect(blk).not.toBeNull();
		expect(paragraphs().length).toBe(0);
		expect(host.querySelectorAll('.body li').length).toBe(3);
		expect(Math.round(blk.getBoundingClientRect().width)).toBe(width);
		const content = blk.querySelector<HTMLElement>('.cm-content')!;
		expect(Math.round(content.getBoundingClientRect().width)).toBe(width);
		expect(shown()).toBe(PARA);
	});

	it('keeps a heading at its size, its weight and its place, with its # marks', async () => {
		host.style.setProperty('--heading-scale', '1.2');
		// Taller than a heading's line box, as the default heading face is.
		const face = await new FontFace('Spec tall', `url(${tallFace})`, { weight: '600' }).load();
		document.fonts.add(face);
		onTestFinished(() => void document.fonts.delete(face));
		host.style.setProperty('--serif-h', "'Spec tall'");
		open({ ...NOTE, body: 'lead\n\n## Second\n\ntail' });
		const h = host.querySelector<HTMLElement>('.body > h2')!;
		const { fontSize, fontWeight, fontFamily, lineHeight } = getComputedStyle(h);
		expect(fontSize).toBe('20.4px');
		const top = h.getBoundingClientRect().top;
		const tail = () => paragraphs()[1]!.getBoundingClientRect().top;
		const tailTop = tail();
		app.editBlock(pane(), 2, 8);
		await settled();
		expect(shown()).toBe('## Second');
		const line = host.querySelector<HTMLElement>('.body > .blk .cm-line')!;
		for (const el of [line, ...line.querySelectorAll('span')]) {
			const drawn = getComputedStyle(el);
			expect([drawn.fontSize, drawn.fontWeight, drawn.fontFamily, drawn.lineHeight]).toEqual([
				fontSize,
				fontWeight,
				fontFamily,
				lineHeight
			]);
		}
		expect(line.getBoundingClientRect().top).toBeCloseTo(top, 0);
		expect(tail()).toBeCloseTo(tailTop, 0);
		const para = getComputedStyle(paragraphs()[0]!);
		view().dispatch({ changes: { from: 6, to: 9 }, userEvent: 'delete' });
		await settled();
		expect(shown()).toBe('Second');
		const plain = getComputedStyle(host.querySelector<HTMLElement>('.body > .blk .cm-line')!);
		expect([plain.fontSize, plain.fontWeight, plain.fontFamily]).toEqual([
			para.fontSize,
			para.fontWeight,
			para.fontFamily
		]);
	});

	it('keeps a level 4 heading at its size while it is edited', async () => {
		host.style.setProperty('--heading-scale', '1.2');
		onTestFinished(() => void host.style.removeProperty('--heading-scale'));
		open({ ...NOTE, body: 'lead\n\n#### Fourth\n\ntail' });
		const size = getComputedStyle(host.querySelector<HTMLElement>('.body > h4')!).fontSize;
		expect(size).toBe('17.4px');
		app.editBlock(pane(), 2, 8);
		await settled();
		const line = host.querySelector<HTMLElement>('.body > .blk .cm-line')!;
		expect(getComputedStyle(line).fontSize).toBe(size);
	});

	it('sets a heading larger under vim too, in a row as tall as any other', async () => {
		host.style.setProperty('--note-scale', '1');
		prefs.set('vim', 'on');
		open({ ...NOTE, body: 'lead\n# One\n## Two\n### Three\n#### Four\ntail' });
		await loadEditor();
		app.enterInsert('i');
		flushSync();
		await vi.waitUntil(() => host.querySelector('.raw .cm-content'));
		flushSync();
		const rows = [...host.querySelectorAll<HTMLElement>('.raw .cm-line')];
		const px = rows.map((r) => Math.round(parseFloat(getComputedStyle(r).fontSize) * 100) / 100);
		expect(px).toEqual([13, 17.03, 15.24, 13.9, 13, 13]);
		const tall = () => rows.map((r) => r.getBoundingClientRect().height);
		for (const h of tall()) expect(h).toBeCloseTo(tall()[0]!, 1);
		host.style.setProperty('--heading-scale', HEADING_DIAL.scales.at(-1)!);
		onTestFinished(() => void host.style.removeProperty('--heading-scale'));
		for (const heading of rows.slice(1, 5))
			expect(parseFloat(getComputedStyle(heading).fontSize)).toBeGreaterThan(17.03);
		for (const h of tall()) expect(h).toBeCloseTo(tall()[0]!, 1);
	});

	it('opens on a click with the caret at the pointer, and Escape renders the paragraph again', async () => {
		const p = paragraphs()[0]!;
		const r = p.getBoundingClientRect();
		p.dispatchEvent(
			new MouseEvent('click', { bubbles: true, clientX: r.left + 60, clientY: r.top + 8 })
		);
		await settled();
		expect(editorEl()).not.toBeNull();
		expect(app.mode).toBe('insert');
		const caret = app.insert?.caret ?? -1;
		expect(caret).toBeGreaterThan(0);
		expect(caret).toBeLessThan(20);
		key('Escape');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(editorEl()).toBeNull();
		expect(paragraphs().length).toBe(1);
	});

	it('gives ⌘K to the palette and ⌘, to the settings, and keeps what was typed', async () => {
		window.addEventListener('keydown', handleKeydown);
		try {
			app.editBlock(pane(), 0, 5);
			await settled();
			type('X');
			key('k', { metaKey: true });
			flushSync();
			expect(app.overlay).toBe('palette');
			expect(app.mode).toBe('reader');
			expect(editorEl()).toBeNull();
			expect(body().startsWith('NotesX should')).toBe(true);

			app.overlay = null;
			app.editBlock(pane(), 0, 6);
			await settled();
			type('Y');
			key(',', { metaKey: true });
			flushSync();
			expect(app.overlay).toBe('settings');
			expect(editorEl()).toBeNull();
			expect(body().startsWith('NotesXY should')).toBe(true);
		} finally {
			window.removeEventListener('keydown', handleKeydown);
		}
	});

	it('keeps ⌘K from the palette when it links a selection on a Mac', async () => {
		Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		window.addEventListener('keydown', handleKeydown);
		try {
			app.editBlock(pane(), 0, 5);
			await settled();
			view().dispatch({ selection: { anchor: 0, head: 5 } });
			key('k', { metaKey: true });
			flushSync();
			expect(app.overlay).toBeNull();
			expect(app.mode).toBe('insert');
			expect(editorEl()).not.toBeNull();
			expect(shown().startsWith('[[|Notes]] should')).toBe(true);
		} finally {
			window.removeEventListener('keydown', handleKeydown);
		}
	});

	it("gives ⌘K to the palette when the selection doesn't make a link on a Mac", async () => {
		Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		window.addEventListener('keydown', handleKeydown);
		try {
			app.editBlock(pane(), 0, 5);
			await settled();
			view().dispatch({ changes: { from: 5, insert: '|' }, selection: { anchor: 0, head: 6 } });
			key('k', { metaKey: true });
			flushSync();
			expect(app.overlay).toBe('palette');
			expect(body().startsWith('Notes| should')).toBe(true);
		} finally {
			window.removeEventListener('keydown', handleKeydown);
		}
	});

	it('has the wash of the theme in force after the theme changes', async () => {
		const tokens = {
			'--cursorbg': 'light-dark(rgb(255, 0, 0), rgb(0, 0, 255))',
			'--duration-fast': '1ms',
			'--ease-out': 'linear'
		};
		const root = document.documentElement.style;
		for (const [name, value] of Object.entries(tokens)) root.setProperty(name, value);
		try {
			prefs.set('theme', 'light');
			app.editBlock(pane(), 0, 5);
			await settled();
			const blk = host.querySelector<HTMLElement>('.body > .blk')!;
			await Promise.all(blk.getAnimations().map((a) => a.finished));
			expect(getComputedStyle(blk).backgroundColor).toBe('rgb(255, 0, 0)');
			prefs.set('theme', 'dark');
			expect(getComputedStyle(blk).backgroundColor).toBe('rgb(0, 0, 255)');
		} finally {
			prefs.set('theme', PREF_DEFAULTS.theme);
			for (const name of Object.keys(tokens)) root.removeProperty(name);
		}
	});

	it('hosts an item inside its li with the marker drawn by the pane', async () => {
		app.editBlock(pane(), 2, 14);
		await settled();
		const li = host.querySelector('.body li')!;
		const content = li.querySelector('.blk .cm-content')!;
		expect(content).not.toBeNull();
		expect(shown()).toBe('a');
		expect(li.querySelector('.foldcount')).toBeNull();
	});
});

describe('a tag chip', () => {
	it('opens its tag: pane on a click, as under vim', () => {
		open({ ...NOTE, tags: ['moss'] });
		host.querySelector<HTMLElement>('.tagrow .slip.tag:not(.ghost)')!.click();
		expect(app.panes[1]).toMatchObject({ type: 'query', q: 'tag:moss' });
		expect(app.tagRow).toBeNull();
	});
});

describe('a tag suggestion under the page-wide field release', () => {
	afterEach(() => removeEventListener('mousedown', releaseField));

	it('commits the suggestion clicked, not the letters typed so far', async () => {
		addEventListener('mousedown', releaseField);
		notes.all = [NOTE, { ...NOTE, id: 'n2', title: 'tagged', tags: ['moss'] }];
		app.editTagChip(pane(), 0);
		flushSync();
		const input = host.querySelector<HTMLInputElement>('.tagin')!;
		input.focus();
		await userEvent.keyboard('mo');
		await userEvent.click(host.querySelector('.acrow')!);
		await vi.waitFor(() => expect(notes.byId('n1')!.tags).toEqual(['moss']));
	});
});

describe('the overlay keys in a field of the note, off a Mac', () => {
	beforeEach(() => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		addEventListener('keydown', handleKeydown);
	});
	afterEach(() => {
		removeEventListener('keydown', handleKeydown);
		Reflect.deleteProperty(navigator, 'platform');
	});

	const pressIn = (field: Element, k: string) => {
		const e = new KeyboardEvent('keydown', {
			key: k,
			ctrlKey: true,
			bubbles: true,
			cancelable: true
		});
		field.dispatchEvent(e);
		flushSync();
		return e.defaultPrevented;
	};

	it.each(['k', 'f'])(
		'Ctrl+%s in the title opens the palette, and the title is kept',
		async (k) => {
			app.chooseTitle(pane(), NOTE.title);
			flushSync();
			const field = host.querySelector<HTMLInputElement>('input.title')!;
			field.focus();
			await userEvent.keyboard('z');
			const typed = field.value;
			expect(typed).toContain('z');
			expect(pressIn(field, k)).toBe(true);
			expect(app.overlay).toBe('palette');
			expect(field.value).toBe(typed);
		}
	);

	it('Ctrl+, in the title opens the settings and leaves the title', async () => {
		app.chooseTitle(pane(), NOTE.title);
		flushSync();
		const field = host.querySelector<HTMLInputElement>('input.title')!;
		field.focus();
		await userEvent.keyboard('z');
		expect(pressIn(field, ',')).toBe(true);
		expect(app.overlay).toBe('settings');
		expect(document.activeElement!.matches('input, textarea')).toBe(false);
	});

	it('in a tag, Ctrl+F opens the palette and Ctrl+K goes up its suggestions', () => {
		app.editTagChip(pane(), 0);
		flushSync();
		const field = host.querySelector<HTMLInputElement>('.tagin')!;
		expect(pressIn(field, 'k')).toBe(true);
		expect(app.overlay).toBeNull();
		expect(pressIn(field, 'f')).toBe(true);
		expect(app.overlay).toBe('palette');
	});
});

describe('a blank note', () => {
	const BLANK: Note = { ...NOTE, body: '' };

	it('says where to write, and a click there opens the editor on its one line', async () => {
		open(BLANK);
		const hint = host.querySelector<HTMLElement>('.body .blank')!;
		expect(hint.textContent).toBe('Click to write.');
		hint.click();
		await settled();
		expect(app.mode).toBe('insert');
		expect(host.querySelector('.body .blank')).toBeNull();
		expect(editorEl()).not.toBeNull();
		type('first words');
		key('Escape');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('first words');
		expect(paragraphs().length).toBe(1);
	});

	it('opens from a click anywhere in the body but the tag row', async () => {
		open(BLANK);
		host.querySelector<HTMLElement>('.tagrow')!.click();
		expect(app.mode).toBe('reader');
		host.querySelector<HTMLElement>('.body')!.click();
		await settled();
		expect(app.mode).toBe('insert');
	});
});

describe('Enter in a paragraph', () => {
	async function enter(before: string, at: number) {
		open({ ...NOTE, body: before });
		app.editBlock(pane(), 0, at);
		await settled();
		key('Enter');
		await settled();
		expect(app.mode).toBe('insert');
		expect(host.querySelectorAll('.cm-editor').length).toBe(1);
	}
	const leave = () => {
		key('Escape');
		flushSync();
		return [...paragraphs()].map((p) => p.textContent);
	};

	it('splits it at the caret, and the editor is on the new paragraph', async () => {
		await enter('one two\n\ntail', 3);
		expect(body()).toBe('one\n\ntwo\n\ntail');
		expect(shown()).toBe('two');
		expect(view().state.selection.main.head).toBe(5);
		type('x');
		expect(leave()).toEqual(['one', 'xtwo', 'tail']);
	});

	it('opens an empty paragraph at its end, above the next block', async () => {
		await enter('one\n\ntail', 3);
		expect(body()).toBe('one\n\ntail');
		expect(shown()).toBe('');
		const drawn = [...host.querySelectorAll('.body > p:not(.kp-probe), .body > .blk')];
		expect(drawn.map((el) => el.className.includes('blk'))).toEqual([false, true, false]);
		type('new');
		expect(leave()).toEqual(['one', 'new', 'tail']);
		expect(body()).toBe('one\n\nnew\n\ntail');
	});

	it('writes nothing for an empty paragraph left empty', async () => {
		await enter('one\n\ntail', 3);
		key('Enter');
		await settled();
		expect(leave()).toEqual(['one', 'tail']);
		expect(body()).toBe('one\n\ntail');
		expect(host.querySelector('.settled')).toBeNull();
	});

	it('goes on from one new paragraph to the next', async () => {
		await enter('one\n\ntail', 3);
		type('two');
		key('Enter');
		await settled();
		expect(shown()).toBe('');
		type('three');
		expect(leave()).toEqual(['one', 'two', 'three', 'tail']);
		expect(body()).toBe('one\n\ntwo\n\nthree\n\ntail');
	});

	it('sets a paragraph under a heading apart from the line below the heading', async () => {
		await enter('# head\ntext', 6);
		type('new');
		leave();
		expect(body()).toBe('# head\n\nnew\n\ntext');
	});

	it('with Shift is a line break in the same paragraph', async () => {
		open({ ...NOTE, body: 'one two\n\ntail' });
		app.editBlock(pane(), 0, 3);
		await settled();
		key('Enter', { shiftKey: true });
		expect(shown()).toBe('one two');
		expect(leave().length).toBe(2);
		expect(body()).toBe('one\n two\n\ntail');
	});
});

function clickBelow() {
	const b = host.querySelector<HTMLElement>('.body')!;
	const r = b.getBoundingClientRect();
	b.dispatchEvent(
		new MouseEvent('click', { bubbles: true, clientX: r.left + 40, clientY: r.bottom - 4 })
	);
}

const below = () => {
	expect(app.mode).toBe('insert');
	expect(host.querySelectorAll('.cm-editor').length).toBe(1);
	expect(host.querySelector('.body > :last-child .cm-editor')).not.toBeNull();
	expect(shown()).toBe('');
};
const apart = () => app.insert?.on === 'note' && app.insert.block?.apart;

describe('an empty item', () => {
	async function edit(before: string, at: number, ...keys: string[]) {
		open({ ...NOTE, body: before });
		app.editBlock(pane(), before.slice(0, at).split('\n').length - 1, at);
		for (const name of keys) {
			await settled();
			key(name);
		}
		await settled();
		expect(host.querySelectorAll('.cm-editor').length).toBe(1);
	}
	const leave = () => {
		key('Escape');
		flushSync();
		return body();
	};

	for (const name of ['Enter', 'Backspace']) {
		it(`leaves the list on ${name}, for a paragraph below the list`, async () => {
			await edit('- a\n- b', 7, 'Enter', name);
			expect(body()).toBe('- a\n- b');
			expect(host.querySelectorAll('.body li').length).toBe(2);
			expect(host.querySelector('.body > :last-child .cm-editor')).not.toBeNull();
			type('more');
			expect(leave()).toBe('- a\n- b\n\nmore');
		});

		it(`leaves the list on ${name}, for a paragraph between the items around it`, async () => {
			await edit('- a\n- \n- b', 6, name);
			expect(body()).toBe('- a\n- b');
			const drawn = [...host.querySelectorAll('.body > ul, .body > .blk')];
			expect(drawn.map((el) => el.tagName)).toEqual(['UL', 'DIV', 'UL']);
			type('x');
			expect(leave()).toBe('- a\n\nx\n\n- b');
		});
	}

	it('writes nothing when the paragraph it left is left empty', async () => {
		await edit('- a\n- \n- b', 6, 'Enter');
		expect(leave()).toBe('- a\n- b');
	});

	it('is as tall as an item with text, with spaces for its text too', () => {
		open({ ...NOTE, body: '- a\n- \n-   \n- b' });
		const [a, empty, spaces] = [...host.querySelectorAll('.body li')].map(
			(li) => li.getBoundingClientRect().height
		);
		expect(a).toBeGreaterThan(0);
		expect([empty, spaces]).toEqual([a, a]);
	});

	it('takes a line above its children', () => {
		open({ ...NOTE, body: '- \n  - child' });
		const [parent, child] = [...host.querySelectorAll('.body li')].map((li) =>
			li.getBoundingClientRect()
		);
		expect(child!.top - parent!.top).toBeGreaterThanOrEqual(child!.height);
	});

	it('stays, emptied, when Enter replaces a selection of all its text', async () => {
		await edit('- a\n- bb\n- c', 8);
		view().dispatch({ selection: { anchor: 6, head: 8 } });
		key('Enter');
		await settled();
		expect(view().state.doc.toString()).toBe('- a\n- \n- c');
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(1);
		expect(leave()).toBe('- a\n- \n- c');
	});
});

describe('a click below the last block', () => {
	async function append(before: string, typed: string) {
		open({ ...NOTE, body: before });
		clickBelow();
		await settled();
		expect(app.mode).toBe('insert');
		expect(host.querySelector('.body > :last-child .cm-editor')).not.toBeNull();
		expect(shown()).toBe('');
		type(typed);
		key('Escape');
		flushSync();
		expect(app.mode).toBe('reader');
		return body();
	}

	it('opens a paragraph after a paragraph', async () => {
		expect(await append('para', 'more')).toBe('para\n\nmore');
		expect(paragraphs().length).toBe(2);
	});

	it('opens a paragraph after a list, outside it', async () => {
		expect(await append('- a\n- b', 'more')).toBe('- a\n- b\n\nmore');
		expect(host.querySelectorAll('.body li').length).toBe(2);
		expect(paragraphs()[0]!.textContent).toBe('more');
	});

	it('opens a paragraph after a todo, outside it', async () => {
		expect(await append('- [ ] task', 'more')).toBe('- [ ] task\n\nmore');
		expect(host.querySelectorAll('.body li').length).toBe(1);
		expect(paragraphs()[0]!.textContent).toBe('more');
	});

	it('types into the empty lines already at the end', async () => {
		expect(await append('para\n\n', 'more')).toBe('para\n\nmore');
		expect(await append('para\n', 'more')).toBe('para\n\nmore');
	});

	it('stays open on the new paragraph through an undo', async () => {
		open({ ...NOTE, body: 'para' });
		clickBelow();
		await settled();
		type('more');
		undo(view());
		await settled();
		expect(app.mode).toBe('insert');
		expect(host.querySelectorAll('.cm-editor').length).toBe(1);
		expect(host.querySelector('.body > :last-child .cm-editor')).not.toBeNull();
		type('x');
		key('Escape');
		flushSync();
		expect(body()).toBe('para\n\nx');
	});

	it('stays open below the last block through ⌘Z of a paragraph typed there before', async () => {
		open({ ...NOTE, body: 'para' });
		clickBelow();
		await settled();
		type('more');
		key('Escape');
		flushSync();
		clickBelow();
		await settled();
		key('z', { metaKey: true });
		await settled();
		expect(body()).toBe('para');
		below();
	});

	it('leaves the body byte-identical when left untouched', async () => {
		open({ ...NOTE, body: 'para' });
		clickBelow();
		await settled();
		key('Escape');
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe('para');
		expect(host.querySelector('.blk')).toBeNull();
		expect(paragraphs().length).toBe(1);
	});

	it('does nothing with vim on', async () => {
		prefs.set('vim', 'on');
		open(NOTE);
		clickBelow();
		await settled();
		expect(app.mode).toBe('reader');
		expect(body()).toBe(NOTE.body);
	});
});

describe('a draft’s title', () => {
	const DRAFT: Note = { ...NOTE, title: 'Heron sighting at dawn', titled: false };
	const header = () => host.querySelector<HTMLElement>('header span.title[role=button]')!;
	const field = () => host.querySelector<HTMLInputElement>('header input.title');

	function suggest(): HTMLInputElement {
		open(DRAFT);
		header().click();
		flushSync();
		return field()!;
	}

	it('renders gray, and a titled note’s does not', () => {
		open(DRAFT);
		expect(header().classList.contains('draft-label')).toBe(true);
		open(NOTE);
		expect(header().classList.contains('draft-label')).toBe(false);
	});

	const rows = () =>
		[...host.querySelectorAll<HTMLButtonElement>('.menu [role=menuitem]')].map((b) =>
			b.textContent!.trim()
		);

	it('opens on a click as the label, the caret at its end, the menu under it', () => {
		const f = suggest();
		expect(f.value).toBe(DRAFT.title);
		expect(document.activeElement).toBe(f);
		expect([f.selectionStart, f.selectionEnd]).toEqual([DRAFT.title.length, DRAFT.title.length]);
		expect(rows()).toEqual(['copy link', 'copy as markdown', 'copy as rich text', 'delete']);
	});

	it('takes the label as its title on Enter, closing the menu and opening no editor', async () => {
		suggest();
		await userEvent.keyboard('{Enter}');
		expect(titles.committed).toEqual([DRAFT.title]);
		expect(app.noteMenu).toBeNull();
		await settled();
		expect(app.mode).toBe('reader');
		expect(host.querySelector('.cm-editor')).toBeNull();
	});

	it('stays a draft when left untouched, by a click away or by Escape', async () => {
		suggest().blur();
		flushSync();
		expect(titles.committed).toEqual([]);
		expect(field()).toBeNull();
		suggest();
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(titles.committed).toEqual([]);
		expect(app.noteMenu).toBeNull();
	});

	it('deletes the draft from the menu under the field, in two steps', async () => {
		const del = vi.spyOn(notes, 'delete').mockResolvedValue(undefined);
		suggest();
		const remove = () =>
			[...host.querySelectorAll<HTMLButtonElement>('.menu [role=menuitem]')].at(-1)!;
		remove().click();
		flushSync();
		expect(rows().at(-1)).toBe('really delete?');
		expect(del).not.toHaveBeenCalled();
		remove().click();
		expect(del).toHaveBeenCalledWith(DRAFT.id);
		expect(titles.committed).toEqual([]);
		del.mockRestore();
	});

	it('writes nothing into a draft deleted with its title half typed', async () => {
		const del = vi.spyOn(notes, 'delete').mockImplementation(async (id) => {
			notes.all = notes.all.filter((n) => n.id !== id);
		});
		suggest();
		await userEvent.keyboard(', gray');
		const remove = () =>
			[...host.querySelectorAll<HTMLButtonElement>('.menu [role=menuitem]')].at(-1)!;
		remove().click();
		flushSync();
		remove().click();
		await vi.waitFor(() => expect(app.panes).toEqual([]));
		expect(titles.committed).toEqual([]);
		del.mockRestore();
	});

	it('commits an edited label when left', async () => {
		suggest();
		await userEvent.keyboard(', gray');
		expect(titles.typing).toBe(`${DRAFT.title}, gray`);
		field()!.blur();
		expect(titles.committed).toEqual([`${DRAFT.title}, gray`]);
	});

	it('offers a blank field, not the placeholder label, on a draft with no words', async () => {
		open({ ...DRAFT, title: 'untitled', body: '' });
		header().click();
		flushSync();
		expect(field()!.value).toBe('');
		await userEvent.keyboard('{Enter}');
		expect(titles.committed).toEqual([]);
	});

	it('opens the same way from the menu’s rename', () => {
		open(DRAFT);
		app.retitle(pane(), DRAFT);
		flushSync();
		const f = field()!;
		expect(f.value).toBe(DRAFT.title);
		expect([f.selectionStart, f.selectionEnd]).toEqual([DRAFT.title.length, DRAFT.title.length]);
	});

	it('leaves a titled note’s click on the menu', () => {
		open(NOTE);
		header().click();
		flushSync();
		expect(app.noteMenu).not.toBeNull();
		expect(field()).toBeNull();
		app.noteMenu!.close();
	});

	it('opens a titled note’s rename on its title, and Escape untouched commits nothing', async () => {
		app.retitle(pane(), NOTE);
		flushSync();
		expect(field()!.value).toBe(NOTE.title);
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(titles.committed).toEqual([]);
		expect(field()).toBeNull();
	});

	it.each(['off', 'on'] as const)(
		'commits a rename on Enter and leaves the pane as it was, vim %s',
		async (vim) => {
			prefs.set('vim', vim);
			open(NOTE);
			app.retitle(pane(), NOTE);
			flushSync();
			await userEvent.keyboard('!{Enter}');
			expect(titles.committed).toEqual([`${NOTE.title}!`]);
			await settled();
			expect(app.mode).toBe('reader');
			expect(host.querySelector('.cm-editor')).toBeNull();
			expect(field()).toBeNull();
		}
	);
});

describe('a shared note’s title', () => {
	const SHARED: Note = { ...NOTE, title: 'Journal', private: true, shared: true };
	const DIARY: Note = { ...NOTE, id: 'n2', title: 'Diary', private: true };
	const field = () => host.querySelector<HTMLInputElement>('header input.title');
	const line = () => host.querySelector('.taken-row');
	const act = (label: string) =>
		[...line()!.querySelectorAll('button')].find((b) => b.textContent === label)!;

	function rename(note: Note) {
		open(note);
		notes.all = [note, DIARY];
		titles.here = true;
		app.retitle(pane(), note);
		flushSync();
		field()!.select();
	}

	it('stays in its open field, with the line, while her other private note has it', async () => {
		rename(SHARED);
		await userEvent.keyboard('diary{Enter}');
		flushSync();
		expect(titles.committed).toEqual([]);
		expect(titles.typing).toBe('diary');
		expect(field()!.value).toBe('diary');
		expect(line()!.textContent).toContain('Diary is already your page.');

		field()!.focus();
		await userEvent.keyboard(' two');
		flushSync();
		expect(line()).toBeNull();
		await userEvent.keyboard('{Enter}');
		flushSync();
		expect(titles.committed).toEqual(['diary two']);
		expect(field()).toBeNull();
	});

	it('selects the kept title on "choose another title"', async () => {
		rename(SHARED);
		await userEvent.keyboard('diary{Enter}');
		flushSync();
		act('choose another title').click();
		flushSync();
		const f = field()!;
		expect(document.activeElement).toBe(f);
		expect([f.value, f.selectionStart, f.selectionEnd]).toEqual(['diary', 0, 5]);
		f.blur();
		flushSync();
		expect(titles.committed).toEqual([]);
		expect(field()).not.toBeNull();
		expect(line()).not.toBeNull();
	});

	it('commits with no key press once her other note gives the title up', async () => {
		rename(SHARED);
		await userEvent.keyboard('diary{Enter}');
		flushSync();
		expect(titles.committed).toEqual([]);
		notes.patchMeta(DIARY.id, { title: 'Daybook' }, 'copy');
		flushSync();
		expect(titles.committed).toEqual(['diary']);
		expect(field()).toBeNull();
		expect(line()).toBeNull();
	});

	it('keeps the note when its pane closes with the title still typed', async () => {
		const discard = vi.spyOn(notes, 'discard');
		rename(SHARED);
		await userEvent.keyboard('diary{Enter}');
		flushSync();
		titles.barred = true;
		app.closePaneOf(pane());
		expect(titles.committed).toEqual([]);
		expect(discard).not.toHaveBeenCalled();
		discard.mockRestore();
	});

	it('closes its field once the title is linked instead', async () => {
		rename(SHARED);
		await userEvent.keyboard('diary{Enter}');
		flushSync();
		act('link to it').click();
		flushSync();
		expect(field()).toBeNull();
		expect(line()).toBeNull();
		expect(titles.committed).toEqual([]);
	});

	it('commits in a private note that is not shared, where the server answers', async () => {
		rename({ ...SHARED, shared: false });
		await userEvent.keyboard('diary{Enter}');
		flushSync();
		expect(titles.committed).toEqual(['diary']);
		expect(field()).toBeNull();
	});

	it('leaves a draft whose untouched label her other private note has', () => {
		rename({ ...SHARED, title: 'Diary', titled: false });
		titles.here = false;
		field()!.blur();
		flushSync();
		expect(field()).toBeNull();
		expect(line()).toBeNull();
	});
});

describe('a new note', () => {
	function fresh(): HTMLInputElement {
		if (comp) void unmount(comp);
		notes.all = [];
		app.panes = [];
		app.newNote();
		comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
		flushSync();
		return host.querySelector<HTMLInputElement>('header input.title')!;
	}

	it('is a focused title field reading only "title", over a body with no hint', () => {
		const field = fresh();
		expect(field.value).toBe('');
		expect(field.placeholder).toBe('title');
		expect(document.activeElement).toBe(field);
		expect(host.querySelector('header [aria-haspopup]')).toBeNull();
		expect(host.querySelector('.body .blank')).toBeNull();
	});

	it('writes the title typed, and Enter opens the editor in the body', async () => {
		fresh();
		await userEvent.keyboard('moss');
		expect(titles.typing).toBe('moss');
		expect(titles.committed).toEqual([]);
		await userEvent.keyboard('{Enter}');
		expect(titles.committed).toEqual(['moss']);
		await settled();
		expect(app.mode).toBe('insert');
		expect(editorEl()).not.toBeNull();
	});

	it('leaves nothing behind when closed unwritten', async () => {
		fresh();
		// what the doc's first sync derives for a titleless, empty body
		notes.patchMeta(pane().id, { title: 'untitled' }, 'edit');
		const id = pane().id;
		markUnsynced(id);
		app.closePaneOf(pane());
		expect(notes.all).toEqual([]);
		await vi.waitFor(() => expect(unsyncedIds()).not.toContain(id));
	});

	it('gives the header back to the menu trigger once written and left', async () => {
		fresh();
		await userEvent.keyboard('moss');
		flushSync();
		expect(host.querySelector('header input.title')).not.toBeNull();
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(host.querySelector('header input.title')).toBeNull();
		expect(host.querySelector('header [aria-haspopup]')).not.toBeNull();
	});

	it('shows a draft’s label as soon as its body is written, editor still open', async () => {
		fresh();
		await userEvent.keyboard('{Enter}');
		await settled();
		expect(app.mode).toBe('insert');
		app.applyDocBody(pane().id, 'heron at dawn', 'edit');
		notes.patchMeta(pane().id, { title: 'heron at dawn', titled: false }, 'edit');
		flushSync();
		expect(host.querySelector('header input.title')).toBeNull();
		const label = host.querySelector('header span.title[role=button]')!;
		expect(label.textContent).toBe('heron at dawn');
		expect(label.classList.contains('draft-label')).toBe(true);
		expect(editorEl()).not.toBeNull();
	});

	it('opens the title field on one click from the body editor', async () => {
		fresh();
		await userEvent.keyboard('{Enter}');
		await settled();
		app.applyDocBody(pane().id, 'heron at dawn', 'edit');
		notes.patchMeta(pane().id, { title: 'heron at dawn', titled: false }, 'edit');
		flushSync();
		const label = host.querySelector<HTMLElement>('header span.title[role=button]')!;
		label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		key('Escape');
		flushSync();
		expect(app.mode).toBe('reader');
		label.click();
		flushSync();
		const field = host.querySelector<HTMLInputElement>('header input.title')!;
		expect(document.activeElement).toBe(field);
		expect(field.value).toBe('heron at dawn');
	});

	it('takes the keyboard on a rename while its field is already open', () => {
		const field = fresh();
		field.blur();
		flushSync();
		app.retitle(pane(), notes.byId(pane().id)!);
		flushSync();
		expect(document.activeElement).toBe(field);
		expect(pane().focusTitle).toBeUndefined();
	});

	it('keeps a skeleton that was given a title', async () => {
		const discard = vi.spyOn(notes, 'discard');
		fresh();
		await userEvent.keyboard('moss');
		app.closePaneOf(pane());
		expect(titles.committed).toEqual(['moss']);
		expect(discard).not.toHaveBeenCalled();
		discard.mockRestore();
	});

	it('commits the title when the field is left', async () => {
		fresh();
		await userEvent.keyboard('moss{Escape}');
		expect(titles.committed).toEqual(['moss']);
	});

	it('commits the title on pagehide', async () => {
		fresh();
		await userEvent.keyboard('moss');
		window.dispatchEvent(new PageTransitionEvent('pagehide'));
		expect(titles.committed).toEqual(['moss']);
	});

	it('reopens the field on a title the page died typing', async () => {
		titles.syncs = true;
		titles.here = true;
		titles.typing = 'Tidep';
		open(NOTE);
		const field = await vi.waitUntil(() =>
			host.querySelector<HTMLInputElement>('header input.title')
		);
		expect(field.value).toBe('Tidep');
		await vi.waitFor(() => expect(document.activeElement).toBe(field));
		expect(titles.committed).toEqual([]);
		await userEvent.keyboard('ools{Enter}');
		expect(titles.committed).toEqual(['Tidepools']);
	});

	it("leaves another device's half-typed title alone", async () => {
		titles.syncs = true;
		titles.typing = 'Tidep';
		open(NOTE);
		await settled();
		expect(host.querySelector('header input.title')).toBeNull();
		app.closePaneOf(pane());
		expect(titles.committed).toEqual([]);
		expect(titles.typing).toBe('Tidep');
	});

	it('does not take the keyboard from a pane in use by the time the doc syncs', async () => {
		let sync!: () => void;
		titles.gate = new Promise((resolve) => (sync = resolve));
		titles.syncs = true;
		titles.here = true;
		titles.typing = 'Tidep';
		open(NOTE);
		pane().cur = 1;
		sync();
		await settled();
		expect(host.querySelector('header input.title')).toBeNull();
		expect(titles.committed).toEqual([]);
	});
});

describe('nested lists', () => {
	it('render unfolded, and so does one typed after the pane opened', () => {
		expect(host.querySelectorAll('.body li').length).toBe(3);
		expect(host.querySelector('.body li.closed')).toBeNull();
		app.applyDocBody('n1', `${NOTE.body}\n  - b1`, 'edit');
		flushSync();
		expect(host.querySelectorAll('.body li').length).toBe(4);
		expect(host.querySelector('.body li.closed')).toBeNull();
	});
});

describe('a paragraph under the justify pref', () => {
	beforeEach(() => {
		prefs.set('justify', 'kp');
		open(NOTE);
	});
	afterEach(() => prefs.set('justify', 'off'));

	it('edits in KP lines at the paragraph’s width, and commits on Escape', async () => {
		const p = paragraphs()[0]!;
		expect(p.hasAttribute('data-kp')).toBe(true);
		const width = Math.round(p.getBoundingClientRect().width);
		app.editBlock(pane(), 0, 5);
		await settled();
		const blk = host.querySelector<HTMLElement>('.body > .blk')!;
		expect(blk.querySelector('.cm-editor')).toBeNull();
		expect(blk.isContentEditable).toBe(true);
		expect(Math.round(blk.getBoundingClientRect().width)).toBe(width);
		const lines = [...blk.querySelectorAll<HTMLElement>('.kp-line')];
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.map((l) => l.textContent).join(' ')).toBe(PARA);
		for (const l of lines) expect(l.getBoundingClientRect().width).toBeLessThanOrEqual(width);
		blk.dispatchEvent(
			new InputEvent('beforeinput', {
				inputType: 'insertText',
				data: 'X',
				bubbles: true,
				cancelable: true
			})
		);
		expect(app.insert?.buffer?.()).toBe(PARA.slice(0, 5) + 'X' + NOTE.body.slice(5));
		blk.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
		);
		flushSync();
		expect(app.mode).toBe('reader');
		expect(body()).toBe(PARA.slice(0, 5) + 'X' + NOTE.body.slice(5));
		expect(paragraphs()[0]!.hasAttribute('data-kp')).toBe(true);
	});

	it('still gives an item CodeMirror', async () => {
		app.editBlock(pane(), 2, 14);
		await settled();
		expect(host.querySelector('.body li .blk .cm-editor')).not.toBeNull();
	});

	it('keeps the first glyph where the rendered paragraph drew it', async () => {
		const before = glyphLeft(paragraphs()[0]!.querySelector('.kp-line')!);
		app.editBlock(pane(), 0, 5);
		await settled();
		expect(glyphLeft(host.querySelector('.blk .kp-line')!)).toBeCloseTo(before, 1);
	});
});

/** The x of an element's first visible character. */
function glyphLeft(el: Element): number {
	const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
		const i = t.data.search(/\S/);
		if (i < 0) continue;
		const r = document.createRange();
		r.setStart(t, i);
		r.setEnd(t, i + 1);
		return r.getBoundingClientRect().left;
	}
	throw new Error('no text');
}

describe('the block editor keeps the first glyph where the rendered paragraph drew it', () => {
	it('on a pane wider than the measure, every block shares one left edge', () => {
		open({ ...NOTE, body: `${PARA}\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---\n\n- a` }, [], 800);
		const blocks = [...host.querySelectorAll<HTMLElement>('.body > :not(.kp-probe)')];
		expect(blocks.map((b) => b.tagName)).toEqual(['DIV', 'P', 'DIV', 'HR', 'UL']);
		const lefts = new Set(blocks.map((b) => Math.round(b.getBoundingClientRect().left)));
		expect(lefts.size).toBe(1);
	});

	it('with justify off, on a pane wider than the measure', async () => {
		open(NOTE, [], 800);
		const before = glyphLeft(paragraphs()[0]!);
		app.editBlock(pane(), 0, 5);
		await settled();
		expect(glyphLeft(host.querySelector('.blk .cm-line')!)).toBeCloseTo(before, 1);
	});
});

const LIST = 'para\n\n- parent\n  - c1\n  - sub\n    - hidden\n  - c2';
const LAST = LIST.split('\n').length - 1;

async function endOfNote() {
	app.editBlock(pane(), LAST, LIST.length);
	await settled();
	key('Enter');
	await settled();
	expect(body()).toBe(LIST + '\n  - ');
	expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(LAST + 1);
	type('test item');
	key('Tab');
	await settled();
	expect(body().split('\n')[LAST + 1]).toBe('    - test item');
	key('Tab', { shiftKey: true });
	await settled();
	expect(body().split('\n')[LAST + 1]).toBe('  - test item');
	key('End');
	for (let i = 0; i < 9; i++) key('Backspace');
	expect(view().state.doc.toString().split('\n')[LAST + 1]).toBe('  - ');
	key('Backspace');
	await settled();
	expect(body()).toBe(LIST + '\n- ');
	key('Backspace');
	await settled();
	expect(body()).toBe(LIST);
	expect(host.querySelector('.body > .blk .cm-editor')).not.toBeNull();
	key('Backspace');
	await settled();
	expect(body()).toBe(LIST);
	expect(app.mode).toBe('insert');
	expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(LAST);
	expect(app.insert?.caret).toBe(LIST.length);
	expect(host.querySelector('.body li .blk .cm-editor')).not.toBeNull();
}

describe('a new item at the end of the note, through the keys', () => {
	it('on the plain arm', async () => {
		open({ ...NOTE, body: LIST }, [4]);
		await endOfNote();
	});
});

describe('on a synced doc', () => {
	let ydoc: Y.Doc;
	let lag = false;

	beforeEach(() => {
		ydoc = new Y.Doc();
		const text = ydoc.getText('content');
		text.insert(0, LIST);
		synced.doc = { ydoc, text, awareness: new Awareness(ydoc) };
		synced.history = new NoteHistory(text);
		// stands in for the doc layer's observer, without the coalesce; every
		// update except an undo walk's reaches the store at once, and the walk's
		// only reaches it at a flush, as in the app
		lag = false;
		ydoc.on('update', (_u: Uint8Array, origin: unknown) => {
			if (!lag && origin !== synced.history?.um) app.applyDocBody('n1', text.toString(), 'edit');
		});
		synced.flush = () => app.applyDocBody('n1', text.toString(), 'edit');
		open({ ...NOTE, body: LIST }, [4]);
	});

	it('keeps a peer’s text the store has not caught up with through an undo at rest', async () => {
		app.editBlock(pane(), 0, 4);
		await settled();
		type(' more');
		key('Escape');
		flushSync();
		lag = true;
		synced.doc!.text.insert(LIST.length + 5, '\n\npeer');
		app.undoAtCursor();
		expect(synced.doc!.text.toString()).toBe(LIST + '\n\npeer');
	});

	it('renumbers a split item once, with the split itself written once', async () => {
		const ordered = '1. one\n2. two';
		synced.doc!.text.delete(0, LIST.length);
		synced.doc!.text.insert(0, ordered);
		app.editBlock(pane(), 0, 6);
		await settled();
		const s = app.insert!;
		app.blockIntent(s, { kind: 'enter', at: 1 }, view().state.doc.toString());
		expect(synced.doc!.text.toString()).toBe('1. o\n2. ne\n3. two');
	});

	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		synced.doc = null;
		synced.history = null;
		synced.flush = null;
		ydoc.destroy();
	});

	const doc = () => synced.doc!.text.toString();
	const peer = (at: number, text: string) =>
		synced.doc!.ydoc.transact(() => synced.doc!.text.insert(at, text), 'peer');
	const h2 = async () => {
		app.editBlock(pane(), 0, 2);
		await settled();
		app.blockIntent(app.insert!, { kind: 'block', to: 'h2', at: 2 }, view().state.doc.toString());
		await settled();
	};

	it('keeps a shut fold shut through an undo that renumbers it', () => {
		const body = '1. a\n2. x\n3. b\n   - child\n4. c';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [2];
		pane().cur = 1;
		app.operate('d', 'line', null);
		expect(doc()).toBe('1. a\n2. b\n   - child\n3. c');
		expect(pane().closed).toEqual([1]);
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect(pane().closed).toEqual([2]);
	});

	it('keeps the fold on its own item when a cut above leaves its marker behind', () => {
		const body = '- a\n- b\n  - c';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [1];
		pane().cur = 0;
		app.operate('d', 'line', null);
		expect(doc()).toBe('- b\n  - c');
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect(pane().closed).toEqual([1]);
	});

	it('reopens on the item an undone cut puts back, not the renumbered end', async () => {
		const body = '1. a\n2. b\n3. c\n4. d\n5. e';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().cur = 1;
		app.operate('d', 'line', null);
		app.editBlock(pane(), 0, 0);
		await settled();
		key('z', { metaKey: true });
		await settled();
		expect(doc()).toBe(body);
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(1);
	});

	it('never replays a step from before the doc went live over a peer’s line', () => {
		const d = synced.doc!;
		const live = synced.history;
		synced.doc = null;
		synced.history = null;
		pane().cur = 0;
		app.operate('d', 'line', null);
		const cut = body();
		d.ydoc.transact(() => {
			d.text.delete(0, d.text.length);
			d.text.insert(0, cut);
		}, 'remote');
		synced.doc = d;
		synced.history = live;
		peer(0, 'peer\n\n');
		const after = doc();
		app.undoAtCursor();
		expect(doc()).toBe(after);
	});

	it('brings a renumbered cut back with its fold, the cursor on it', () => {
		const body = '1. z\n2. a\n   - x\n3. a\n   - y';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [1];
		pane().cur = 1;
		app.operate('d', 'line', null);
		// the renumbered item reads like the cut one
		expect(doc()).toBe('1. z\n2. a\n   - y');
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect(pane().closed).toEqual([1]);
		expect(app.targetAt(pane())?.line).toBe(1);
	});

	it('keeps a fold on its item when an undone cut above it reads the same', () => {
		const body = '1. z\n2. a\n   - x\n3. a\n   - y';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [3];
		pane().cur = 1;
		app.operate('d', 'line', 2);
		expect(doc()).toBe('1. z\n2. a\n   - y');
		expect(pane().closed).toEqual([1]);
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect(pane().closed).toEqual([3]);
		app.redoAtCursor();
		expect(pane().closed).toEqual([1]);
	});

	it('brings back the cut item folded when a peer edited its renumbered twin meanwhile', () => {
		const body = '1. z\n   - w\n2. a\n   - x\n3. a\n   - x\n   - y';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [2];
		pane().cur = 2;
		app.operate('d', 'line', null);
		expect(doc()).toBe('1. z\n   - w\n2. a\n   - x\n   - y');
		peer(16, 'b');
		app.undoAtCursor();
		expect(doc()).toBe('1. z\n   - w\n2. a\n   - x\n3. ab\n   - x\n   - y');
		expect(pane().closed).toEqual([2]);
		expect(app.targetAt(pane())?.line).toBe(2);
	});

	it('keeps every fold of a long list through an undo of a cut that renumbers it', () => {
		const body = Array.from({ length: 300 }, (_, i) => `${i + 1}. item\n   - kid`).join('\n');
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [0, 2, 400, 598];
		pane().cur = 0;
		app.operate('d', 'line', null);
		expect(pane().closed).toEqual([0, 398, 596]);
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect([...pane().closed].sort((a, b) => a - b)).toEqual([0, 2, 400, 598]);
	});

	it('keeps another pane’s cursor through a counted undo that passes a shorter body', () => {
		const body = Array.from({ length: 30 }, (_, i) => `- l${i}`).join('\n');
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().cur = 0;
		app.operate('d', 'line', 25);
		pane().cur = 0;
		app.pasteLines(false, 1);
		const other = { ...pane(), closed: [], cur: 0 };
		app.panes.push(other);
		const b = app.panes[1] as NotePaneState;
		b.cur = 20;
		app.undoAtCursor(2);
		expect(doc()).toBe(body);
		expect(b.cur).toBe(20);
	});

	it('drops a fold with the line a redo cuts, never moving it to the next', () => {
		const body = '- a\n  - a1\n- b\n  - b1';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [0];
		pane().cur = 0;
		app.operate('d', 'line', null);
		app.undoAtCursor();
		expect(pane().closed).toEqual([0]);
		app.redoAtCursor();
		expect(doc()).toBe('- b\n  - b1');
		expect(pane().closed).toEqual([]);
	});

	const cmdZ = async () => {
		key('z', { metaKey: true });
		await settled();
	};

	it('stays open below the last block through ⌘Z of its typing', async () => {
		clickBelow();
		await settled();
		type('more');
		await cmdZ();
		expect(doc()).toBe(LIST);
		below();
		type('x');
		key('Escape');
		flushSync();
		expect(body()).toBe(LIST + '\n\nx');
	});

	it('stays open below the last block through ⌘Z of a kind given there', async () => {
		clickBelow();
		await settled();
		key('*', { metaKey: true, shiftKey: true, code: 'Digit8' });
		await settled();
		expect(doc()).toBe(LIST + '\n\n- ');
		await cmdZ();
		expect(doc()).toBe(LIST);
		below();
	});

	it('stays open below the last block when its paragraph took two undos', async () => {
		clickBelow();
		await settled();
		type('mo');
		synced.history!.um.stopCapturing();
		type('re');
		await cmdZ();
		expect(doc()).toBe(LIST + '\n\nmo');
		await cmdZ();
		expect(doc()).toBe(LIST);
		below();
	});

	it('stays open below the last block when the note ended in a blank line', async () => {
		synced.doc!.text.insert(LIST.length, '\n\n');
		clickBelow();
		await settled();
		type('more');
		await cmdZ();
		expect(doc()).toBe(LIST + '\n\n');
		below();
	});

	it('opens one editor on a note an undo left blank', async () => {
		synced.doc!.text.delete(0, LIST.length);
		app.editBlock(pane(), 0, 0);
		await settled();
		type('foo');
		key('Escape');
		flushSync();
		clickBelow();
		await settled();
		await cmdZ();
		expect(doc()).toBe('');
		expect(app.mode).toBe('insert');
		expect(host.querySelectorAll('.cm-editor').length).toBe(1);
	});

	it('reopens the last paragraph after an undo of a line typed at its end', async () => {
		synced.doc!.text.delete(0, LIST.length);
		synced.doc!.text.insert(0, 'a\n\nb');
		app.editBlock(pane(), 2, 4);
		await settled();
		type('\nc');
		await cmdZ();
		expect(doc()).toBe('a\n\nb');
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(2);
		expect(apart()).toBeFalsy();
	});

	it('stays open below the last block through ⌘Z of a space typed there', async () => {
		clickBelow();
		await settled();
		type(' ');
		await cmdZ();
		expect(doc()).toBe(LIST);
		below();
	});

	it('reopens the last paragraph after an undo of a paragraph typed in its editor', async () => {
		synced.doc!.text.delete(0, LIST.length);
		synced.doc!.text.insert(0, 'a\n\nb');
		app.editBlock(pane(), 2, 4);
		await settled();
		type('\n\nc');
		await cmdZ();
		expect(doc()).toBe('a\n\nb');
		expect(apart()).toBeFalsy();
	});

	it('reopens an open code block after an undo of lines typed in it', async () => {
		synced.doc!.text.delete(0, LIST.length);
		synced.doc!.text.insert(0, 'p\n\n```\nx');
		app.editBlock(pane(), 2, 8);
		await settled();
		type('\n\ny');
		await cmdZ();
		expect(doc()).toBe('p\n\n```\nx');
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(2);
		expect(apart()).toBeFalsy();
	});

	it('stays open below the last block when a peer’s spaces follow the paragraph an undo took', async () => {
		clickBelow();
		await settled();
		type('more');
		peer(doc().length, '   ');
		await cmdZ();
		expect(doc()).toBe(LIST + '   ');
		below();
	});

	it('stays open below the last block when an undo finds nothing to take back', async () => {
		clickBelow();
		await settled();
		type('more');
		key('Escape');
		flushSync();
		synced.doc!.ydoc.transact(
			() => synced.doc!.text.delete(LIST.length, '\n\nmore'.length),
			'peer'
		);
		clickBelow();
		await settled();
		await cmdZ();
		expect(doc()).toBe(LIST);
		below();
	});

	it('does not open below a peer’s paragraph after the one an undo took', async () => {
		clickBelow();
		await settled();
		type('more');
		peer(doc().length, '\n\npeer');
		await cmdZ();
		expect(doc()).toBe(LIST + '\n\npeer');
		expect(apart()).toBeFalsy();
	});

	it('opens the block of the step an undo took when a peer emptied the paragraph after it', async () => {
		app.editBlock(pane(), LAST, LIST.length);
		await settled();
		type('!');
		key('Escape');
		flushSync();
		clickBelow();
		await settled();
		type('more');
		key('Escape');
		flushSync();
		synced.doc!.ydoc.transact(
			() => synced.doc!.text.delete(LIST.length + 1, '\n\nmore'.length),
			'peer'
		);
		app.editBlock(pane(), 0, 0);
		await settled();
		await cmdZ();
		expect(doc()).toBe(LIST);
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(LAST);
	});

	it('opens the block an earlier step changed, from an empty editor below the last block', async () => {
		app.editBlock(pane(), LAST, LIST.length);
		await settled();
		type('!');
		key('Escape');
		flushSync();
		clickBelow();
		await settled();
		await cmdZ();
		expect(doc()).toBe(LIST);
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(LAST);
		expect(apart()).toBeFalsy();
	});

	it('keeps a fold shut when an undo takes back text at its line’s end', async () => {
		const body = '- p\n  - c';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [0];
		app.editBlock(pane(), 0, 3);
		await settled();
		type(' x');
		key('Escape');
		flushSync();
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect(pane().closed).toEqual([0]);
	});

	it('puts the caret back past the box of a to-do a Backspace cut', async () => {
		const body = '- a\n- [ ] \n- c';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		app.editBlock(pane(), 1, 10);
		await settled();
		app.blockIntent(app.insert!, { kind: 'backspace' }, view().state.doc.toString());
		await settled();
		key('z', { metaKey: true });
		await settled();
		expect(doc()).toBe(body);
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(1);
		expect(view().state.selection.main.head).toBe(10);
	});

	it('brings back shut a fold the undone step took', () => {
		const body = 'top\n\n- p\n  - c';
		synced.doc!.text.delete(0, synced.doc!.text.length);
		synced.doc!.text.insert(0, body);
		pane().closed = [2];
		pane().cur = 1;
		app.operate('d', 'line', null);
		expect(doc()).toBe('top');
		app.undoAtCursor();
		expect(doc()).toBe(body);
		expect(pane().closed).toEqual([2]);
		expect(app.targetAt(pane())?.line).toBe(2);
	});

	it('takes back a kind change at rest under a peer’s new line, which it keeps', async () => {
		await h2();
		key('Escape');
		flushSync();
		peer(0, 'peer\n\n');
		app.undoAtCursor();
		expect(doc()).toBe('peer\n\n' + LIST);
	});

	it('only takes back its own typing at rest, not a peer’s made meanwhile', async () => {
		app.editBlock(pane(), 0, 4);
		await settled();
		type(' more');
		peer(doc().length, '\n\npeer');
		key('Escape');
		flushSync();
		app.undoAtCursor();
		expect(doc()).toBe(LIST + '\n\npeer');
	});

	it('walks typing, then the kind change, from the editor, and redoes both', async () => {
		await h2();
		type('X');
		const typed = doc();
		key('z', { metaKey: true });
		await settled();
		expect(doc()).toBe('## ' + LIST);
		expect(app.mode).toBe('insert');
		key('z', { metaKey: true });
		await settled();
		expect(doc()).toBe(LIST);
		expect(view().state.selection.main.head).toBe(2);
		key('z', { metaKey: true, shiftKey: true });
		await settled();
		expect(doc()).toBe('## ' + LIST);
		key('z', { metaKey: true, shiftKey: true });
		await settled();
		expect(doc()).toBe(typed);
	});

	it('keeps the block open when ⌘Z only finds a step that changed nothing', async () => {
		app.editBlock(pane(), 0, 4);
		await settled();
		type('x');
		view().dispatch({ changes: { from: 4, to: 5 }, userEvent: 'delete.backward' });
		key('z', { metaKey: true });
		await settled();
		expect(app.mode).toBe('insert');
		expect(doc()).toBe(LIST);
		expect(view().state.selection.main.head).toBe(4);
	});

	it('leaves a peer’s line alone when the editor walks back past it', async () => {
		await h2();
		peer(0, 'peer\n\n');
		await settled();
		key('z', { metaKey: true });
		await settled();
		expect(doc()).toBe('peer\n\n' + LIST);
		expect(app.insert?.on === 'note' && app.insert.block?.line).toBe(2);
	});

	describe('with a save the doc lacks', () => {
		const OWED = 'para owed' + LIST.slice(4);

		beforeEach(() => {
			storeSave('owed', { note: 'n1', seq: 0, base: LIST, updates: [], sent: null, body: OWED });
			app.applyDocBody('n1', OWED, 'edit');
		});

		it('opens a clicked block unbound, on the body the store shows', async () => {
			app.editBlock(pane(), 0, 9);
			await settled();
			expect(app.mode).toBe('insert');
			expect(view().state.doc.toString()).toBe(OWED);
			expect(app.insert?.on === 'note' && app.insert.bound).toBeFalsy();
		});

		it('walks the line tree on u, and leaves the doc alone', async () => {
			app.editBlock(pane(), 0, 9);
			await settled();
			type(' more');
			key('Escape');
			flushSync();
			expect(body()).toBe('para owed more' + LIST.slice(4));
			app.undoAtCursor();
			expect(body()).toBe(OWED);
			expect(doc()).toBe(LIST);
		});

		it('undoes a bound session’s edit in the doc once the save has landed', async () => {
			// the queue applies the save, then deletes it
			peer(4, ' owed');
			storeSave('owed', null);
			app.editBlock(pane(), 0, 9);
			await settled();
			expect(app.insert?.on === 'note' && app.insert.bound).toBe(true);
			type(' more');
			key('Escape');
			flushSync();
			app.undoAtCursor();
			expect(doc()).toBe(OWED);
		});
	});

	it('the same item, typed into the doc', async () => {
		await endOfNote();
		expect(synced.doc!.text.toString()).toBe(LIST);
	});

	it('sends nothing for a paragraph opened below the last block and left empty', async () => {
		let updates = 0;
		ydoc.on('update', () => updates++);
		clickBelow();
		await settled();
		expect(app.mode).toBe('insert');
		key('Escape');
		flushSync();
		expect(updates).toBe(0);
		expect(body()).toBe(LIST);
		clickBelow();
		await settled();
		type('more');
		key('Escape');
		flushSync();
		expect(synced.doc!.text.toString()).toBe(LIST + '\n\nmore');
		expect(body()).toBe(LIST + '\n\nmore');
	});

	it('keeps the rendered neighbors still while typing, then shows the edit', async () => {
		app.editBlock(pane(), 0, 4);
		await settled();
		type(' more');
		expect(synced.doc!.text.toString()).toBe('para more' + LIST.slice(4));
		expect(body()).toBe('para more' + LIST.slice(4));
		expect(host.querySelectorAll('.body li').length).toBe(4);
		key('Escape');
		flushSync();
		expect(paragraphs()[0]!.textContent).toBe('para more');
	});
});

describe('formatting the open block', () => {
	const rightClick = (el: Element, shiftKey = false) =>
		el.dispatchEvent(
			new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, shiftKey })
		);

	it('lends the session the editor, which ⌘B formats through', async () => {
		app.editBlock(pane(), 0, 5);
		await settled();
		const s = app.insert;
		const editor = s?.on === 'note' ? s.editor : undefined;
		expect(editor?.formats().kind).toBe('p');
		view().dispatch({ selection: { anchor: 0, head: 5 } });
		key('b', { metaKey: true });
		expect(shown().startsWith('**Notes**')).toBe(true);
		expect(editor?.formats().marks).toEqual(['strong']);
	});

	it('takes a kind change back with ⌘Z in the reopened block, which stays open', async () => {
		app.editBlock(pane(), 0, 5);
		await settled();
		const before = body();
		key('2', { metaKey: true, altKey: true, code: 'Digit2' });
		await settled();
		expect(body()).toBe('## ' + before);
		key('z', { metaKey: true });
		await settled();
		expect(body()).toBe(before);
		expect(app.mode).toBe('insert');
		expect(view().state.selection.main.head).toBe(5);
		key('z', { metaKey: true, shiftKey: true });
		await settled();
		expect(body()).toBe('## ' + before);
		expect(view().state.selection.main.head).toBe(8);
	});

	it('opens the format menu on a right-click in the block, and the browser’s with ⇧', async () => {
		app.editBlock(pane(), 0, 5);
		await settled();
		const blk = host.querySelector('.body > .blk')!;
		expect(rightClick(blk, true)).toBe(true);
		expect(app.formatMenu).toBeNull();
		expect(rightClick(blk)).toBe(false);
		expect(app.formatMenu).not.toBeNull();
		app.formatMenu = null;
	});
});

describe('a note deleted on another device while its editor has the keyboard', () => {
	let errors: unknown[];
	const caught = (e: ErrorEvent) => {
		errors.push(e.error ?? e.message);
		e.preventDefault();
	};

	beforeEach(() => {
		errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args));
		window.addEventListener('error', caught);
	});
	afterEach(() => {
		window.removeEventListener('error', caught);
		vi.restoreAllMocks();
		prefs.set('justify', 'off');
	});

	/** What the store does with a tombstone from the feed. A blur only ends a session in a
	    document that has the focus. */
	function deleteElsewhere() {
		expect(document.hasFocus()).toBe(true);
		notes.all = notes.all.filter((n) => n.id !== 'n1');
		flushSync();
	}

	function ended() {
		expect(errors).toEqual([]);
		expect(app.mode).toBe('reader');
		expect(app.insert).toBeNull();
	}

	it('ends the session of an item’s editor', async () => {
		app.editBlock(pane(), 2, 3);
		await settled();
		expect(document.activeElement?.closest('.blk .cm-editor')).not.toBeNull();
		deleteElsewhere();
		ended();
	});

	it('ends the session of a justified paragraph’s editor', async () => {
		prefs.set('justify', 'kp');
		open(NOTE);
		app.editBlock(pane(), 0, 5);
		await settled();
		expect(document.activeElement?.closest('.blk.kp')).not.toBeNull();
		deleteElsewhere();
		ended();
	});

	it('ends the session before the editor has loaded', () => {
		app.editBlock(pane(), 0, 5);
		flushSync();
		expect(document.activeElement?.tagName).toBe('TEXTAREA');
		deleteElsewhere();
		ended();
	});

	it('ends the session of the editor that has the whole note, under vim', async () => {
		prefs.set('vim', 'on');
		open(NOTE);
		await loadEditor();
		app.enterInsert('i');
		flushSync();
		await vi.waitUntil(() => host.querySelector('.raw .cm-content'));
		flushSync();
		expect(document.activeElement?.closest('.raw')).not.toBeNull();
		deleteElsewhere();
		ended();
		expect(host.querySelector('.raw')).toBeNull();
	});

	it('writes nothing into the doc from a new block that was emptied', async () => {
		const ydoc = new Y.Doc();
		const text = ydoc.getText('content');
		text.insert(0, 'para');
		synced.doc = { ydoc, text, awareness: new Awareness(ydoc) };
		synced.history = new NoteHistory(text);
		try {
			open({ ...NOTE, body: 'para' });
			clickBelow();
			await settled();
			type('x');
			const head = view().state.selection.main.head;
			view().dispatch({ changes: { from: head - 1, to: head }, userEvent: 'delete.backward' });
			// the lead that the first key wrote is still in the doc
			expect(text.toString()).toBe('para\n\n');
			deleteElsewhere();
			ended();
			expect(text.toString()).toBe('para\n\n');
		} finally {
			synced.doc = null;
			synced.history = null;
		}
	});
});
