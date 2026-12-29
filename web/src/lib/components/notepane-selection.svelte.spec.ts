import { EditorView } from '@codemirror/view';
import { flushSync, tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { applyEdits, editsOnto } from '$lib/notes/diff';
import { EDIT, NoteHistory } from '$lib/notes/history';

import {
	MOD,
	MOD_KEY,
	body,
	editorEl,
	host,
	open as openNote,
	pointOf,
	press,
	select,
	selected,
	settled,
	useSelectionHarness
} from './notepane-selection-harness';

const synced = vi.hoisted(() => ({
	doc: null as null | { ydoc: Y.Doc; text: Y.Text; awareness: Awareness },
	history: null as null | NoteHistory,
	flush: null as null | (() => void)
}));

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({
		get live() {
			const d = synced.doc;
			const history = synced.history ?? undefined;
			return d
				? { content: d.text, awareness: d.awareness, ready: true, writable: true, history }
				: null;
		},
		whenReady: new Promise<never>(() => {}),
		release: () => {}
	}),
	docSynced: () => synced.doc !== null,
	docEmpty: () => true,
	typingHere: () => null,
	writeTyping: () => true,
	commitTitle: () => true,
	noteHistory: () => synced.history,
	flushStore: () => synced.flush?.(),
	spliceBody: (_id: string, body: string, from?: string, tracked = false) => {
		const d = synced.doc;
		if (!d) return false;
		const cur = d.text.toString();
		if (cur === body) return true;
		d.ydoc.transact(() => applyEdits(d.text, editsOnto(cur, body, from)), tracked ? EDIT : 'local');
		return true;
	}
}));

const view = () => EditorView.findFromDOM(host)!;
const caret = () => app.insert?.caret;
/** The tag makes each test also check that the tag row stays out of the selection. */
const open = (text: string, closed: number[] = []) => openNote(text, { closed, tags: ['kept'] });

useSelectionHarness();

describe('remove', () => {
	for (const justify of ['kp', 'off'] as const)
		it(`takes text out of one block and opens the editor there, with justify ${justify}`, async () => {
			prefs.set('justify', justify);
			open('the **north shelf** at low tide\n\nnext');
			select(' shelf');
			const e = press('Backspace');
			expect(e.defaultPrevented).toBe(true);
			expect(body()).toBe('the **north** at low tide\n\nnext');
			expect(app.mode).toBe('insert');
			expect(caret()).toBe('the **north'.length);
			await settled();
			expect(editorEl()).not.toBeNull();
		});

	it('joins the text after the selection to the first block, with Delete', () => {
		open('alpha beta\n\nmiddle\n\ngamma delta');
		select('beta', 'gam');
		press('Delete');
		expect(body()).toBe('alpha ma delta');
		expect(caret()).toBe('alpha '.length);
	});

	it('makes the rest of a paragraph text of the item that the selection starts in', () => {
		open('- item one\n\npara two');
		select('one', 'para');
		press('Backspace');
		expect(body()).toBe('- item  two');
		expect(caret()).toBe('- item '.length);
	});

	it('keeps the last block when the selection has the first block whole', () => {
		open('- item one\n\npara two');
		select('item one', 'para');
		press('Backspace');
		expect(body()).toBe('two');
	});

	it('leaves one bold run for a selection between two', () => {
		open('a **bold one** and **bold two** z');
		select('one', 'bold', 1);
		press('Backspace');
		expect(body()).toBe('a **bold  two** z');
	});

	it('keeps the target of a link whose text is cut, and takes a whole one', () => {
		open('at [[Old pier]] now\n\nand [[Gone]] too');
		select(' pier');
		press('Backspace');
		expect(body()).toBe('at [[Old pier|Old]] now\n\nand [[Gone]] too');
		app.exitEditor(null);
		select('and ', 'Gone');
		press('Backspace');
		expect(body().endsWith('\n\n too')).toBe(true);
	});

	it('takes a footnote reference whole when the selection covers its number', () => {
		open('text[^n] after\n\n[^n]: the note');
		select('ext', ' af');
		press('Backspace');
		expect(body()).toBe('tter\n\n[^n]: the note');
	});

	it('opens an empty paragraph for whole paragraphs, which goes when left empty', async () => {
		open('one\n\ntwo\n\nthree');
		select('two');
		press('Backspace');
		expect(body()).toBe('one\n\nthree');
		expect(app.mode).toBe('insert');
		expect(app.insert?.on === 'note' && app.insert.block?.apart).toBe(true);
		await settled();
		app.commitEditor();
		flushSync();
		expect(body()).toBe('one\n\nthree');
	});

	it('writes a paragraph typed into the place of removed blocks', async () => {
		open('one\n\ntwo\n\nthree');
		select('two');
		press('x');
		expect(body()).toBe('one\n\nx\n\nthree');
		expect(caret()).toBe('one\n\nx'.length);
		await settled();
		expect(editorEl()).not.toBeNull();
	});

	it('opens an empty heading for a whole heading', () => {
		open('## Head\n\nbody');
		select('Head');
		press('Backspace');
		expect(body()).toBe('## \n\nbody');
		expect(caret()).toBe(3);
	});

	it('empties the note for Cmd+A and Backspace', async () => {
		host.className = 'pane focused';
		open('one\n\n---\n\n- two\n  - three');
		press('a', MOD);
		expect(selected()).toContain('three');
		press('Backspace');
		expect(body()).toBe('');
		expect(app.mode).toBe('insert');
		await settled();
		expect(editorEl()).not.toBeNull();
	});

	it('takes a rule and an image that the selection starts or ends on', () => {
		open(`one\n\n---\n\ntwo three\n\n![pic](${'a'.repeat(32)}-64x20.png)`);
		const hr = host.querySelector('hr')!;
		const [t, to] = pointOf('two', true);
		document
			.getSelection()!
			.setBaseAndExtent(hr.parentNode!, [...hr.parentNode!.childNodes].indexOf(hr), t, to);
		press('Backspace');
		expect(body().startsWith('one\n\nthree')).toBe(true);
		app.exitEditor(null);
		flushSync();
		const stop = host.querySelector<HTMLElement>('[data-md]')!.closest<HTMLElement>('[data-stop]')!;
		const [s, so] = pointOf('three', false);
		document
			.getSelection()!
			.setBaseAndExtent(
				s,
				so,
				stop.parentNode!,
				[...stop.parentNode!.childNodes].indexOf(stop) + 1
			);
		press('Backspace');
		expect(body()).not.toContain('pic');
		expect(body()).not.toContain('three');
	});

	it('keeps the fences of a code block that the selection covers partway', () => {
		open('lead text\n\n```\ncode one\ncode two\n```\n\nafter');
		select('text', 'one');
		press('Backspace');
		expect(body()).toBe('lead\n\n```\ncode two\n```\n\nafter');
		expect(caret()).toBe('lead'.length);
	});

	it('moves the children of a removed item up a level', () => {
		open('para\n\n- a\n  - child\n- b');
		select('ra', 'a', 1);
		press('Backspace');
		expect(body()).toContain('- child');
		expect(body()).not.toContain('  - child');
	});

	it('keeps the hidden children of a folded item, one level up and shown', () => {
		open('- a\n  - hidden\n- b\n\nend', [0]);
		expect(host.textContent).not.toContain('hidden');
		select('a', 'en');
		press('Backspace');
		expect(body()).toContain('- hidden');
		expect(body()).not.toMatch(/^ {2}- hidden/m);
		flushSync();
		app.exitEditor(null);
		flushSync();
		expect(host.querySelector('.body')!.textContent).toContain('hidden');
	});

	it('removes nothing where the result would change a bare URL, and opens at the start', () => {
		const text = 'see https://example.com/abc now';
		open(text);
		select('example');
		press('Backspace');
		expect(body()).toBe(text);
		expect(app.mode).toBe('insert');
		expect(caret()).toBe(text.indexOf('example'));
	});

	it('puts a typed character at the start when nothing can be removed', () => {
		open('see https://example.com/abc now');
		select('example');
		press('x');
		expect(body()).toBe('see https://xexample.com/abc now');
		expect(caret()).toBe('see https://x'.length);
	});

	it('does nothing with an end inside a table, and takes a table that it covers', () => {
		const table = '| a | b |\n| - | - |\n| cc | dd |';
		open(`para\n\n${table}\n\nend`);
		select('ra', 'cc');
		expect(press('Backspace').defaultPrevented).toBe(false);
		expect(body()).toBe(`para\n\n${table}\n\nend`);
		expect(app.mode).toBe('reader');
		select('ra', 'en');
		press('Backspace');
		expect(body()).toBe('pad');
	});
});

describe('the other keys', () => {
	it('puts a typed character in the marks open before the selection', () => {
		open('the **north shelf** at');
		select('shelf');
		press('x');
		expect(body()).toBe('the **north x** at');
		expect(caret()).toBe('the **north x'.length);
	});

	it('types a question mark over a selection, and opens help without one', () => {
		open('alpha beta');
		select('beta');
		press('?');
		expect(body()).toBe('alpha ?');
		expect(app.overlay).toBeNull();
		app.exitEditor(null);
		document.getSelection()!.removeAllRanges();
		press('?');
		expect(app.overlay).toBe('help');
		app.overlay = null;
	});

	it('leaves Space to the page', () => {
		open('alpha beta');
		select('beta');
		expect(press(' ').defaultPrevented).toBe(false);
		expect(body()).toBe('alpha beta');
		expect(app.mode).toBe('reader');
	});

	it('does nothing for a dead key or an input-method key', () => {
		open('alpha beta');
		select('beta');
		press('Dead');
		press('Process');
		press('a', { isComposing: true });
		expect(body()).toBe('alpha beta');
		expect(app.mode).toBe('reader');
	});

	it('copies the selection for Ctrl+X, as a copy does, and takes it', async () => {
		open('alpha **beta** gamma');
		const copied: string[] = [];
		const onCopy = (e: ClipboardEvent) => copied.push(e.clipboardData?.getData('text/plain') ?? '');
		document.addEventListener('copy', onCopy);
		window.addEventListener('keydown', handleKeydown);
		try {
			select('beta', 'gam');
			await userEvent.keyboard(`{${MOD_KEY}>}x{/${MOD_KEY}}`);
			flushSync();
		} finally {
			window.removeEventListener('keydown', handleKeydown);
			document.removeEventListener('copy', onCopy);
		}
		expect(copied).toEqual(['beta gam']);
		expect(body()).toBe('alpha ma');
	});

	it('grows and shrinks the selection with Shift and an arrow', () => {
		open('alpha beta gamma\n\nsecond line');
		select('beta');
		press('ArrowRight', { shiftKey: true });
		expect(selected()).toBe('beta ');
		press('ArrowLeft', { shiftKey: true });
		press('ArrowLeft', { shiftKey: true });
		expect(selected()).toBe('bet');
		press('ArrowRight', { shiftKey: true, ctrlKey: true });
		expect(selected()).toBe('beta');
		press('ArrowDown', { shiftKey: true });
		expect(selected()).toContain('second');
		expect(body()).toBe('alpha beta gamma\n\nsecond line');
	});

	it('keeps copy-only a selection with an end in the tags or outside the pane', () => {
		open('alpha beta');
		const chip = [...host.querySelectorAll('.tagrow *')].find((el) => el.textContent === 'kept')!;
		const [t, to] = pointOf('beta', true);
		document.getSelection()!.setBaseAndExtent(chip.firstChild!, 0, t, to);
		press('Backspace');
		expect(body()).toBe('alpha beta');
		const out = document.createElement('p');
		out.textContent = 'elsewhere';
		document.body.append(out);
		try {
			const [s, so] = pointOf('alpha', false);
			document.getSelection()!.setBaseAndExtent(s, so, out.firstChild!, 4);
			press('x');
			expect(body()).toBe('alpha beta');
		} finally {
			out.remove();
		}
		expect(app.mode).toBe('reader');
	});

	it('changes nothing with Vim keys on', () => {
		prefs.set('vim', 'on');
		open('alpha beta');
		select('beta');
		press('Backspace');
		press('z');
		expect(body()).toBe('alpha beta');
		expect(app.mode).toBe('reader');
	});
});

function undoSpecs() {
	it('restores the text, closes the editor and selects the text again', async () => {
		open('alpha beta gamma\n\nnext');
		select('beta', 'gam');
		press('Backspace');
		expect(body()).toBe('alpha ma\n\nnext');
		await settled();
		editorEl()!
			.querySelector('.cm-content')!
			.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
			);
		flushSync();
		expect(body()).toBe('alpha beta gamma\n\nnext');
		expect(app.mode).toBe('reader');
		await tick();
		expect(selected()).toBe('beta gam');
		press('z', { metaKey: true, shiftKey: true });
		expect(body()).toBe('alpha ma\n\nnext');
	});

	it('makes text typed after a remove a second step', async () => {
		open('alpha beta gamma');
		select('beta');
		press('x');
		await settled();
		view().dispatch(view().state.replaceSelection('yz'), { userEvent: 'input.type' });
		app.commitEditor();
		flushSync();
		expect(body()).toBe('alpha xyz gamma');
		press('z', { metaKey: true });
		expect(body()).toBe('alpha x gamma');
		press('z', { metaKey: true });
		expect(body()).toBe('alpha beta gamma');
		await tick();
		expect(selected()).toBe('beta');
	});
}

describe('undo with no live doc', undoSpecs);

describe('on a live doc', () => {
	let ydoc: Y.Doc;
	let lag = false;

	beforeEach(() => {
		ydoc = new Y.Doc();
		const text = ydoc.getText('content');
		synced.doc = { ydoc, text, awareness: new Awareness(ydoc) };
		synced.history = new NoteHistory(text);
		lag = false;
		ydoc.on('update', (_u: Uint8Array, origin: unknown) => {
			if (!lag && origin !== synced.history?.um) app.applyDocBody('n1', text.toString(), 'edit');
		});
		synced.flush = () => app.applyDocBody('n1', text.toString(), 'edit');
	});

	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		synced.doc = null;
		synced.history = null;
		synced.flush = null;
		ydoc.destroy();
	});

	const seeded = (t: string) => {
		synced.doc!.text.insert(0, t);
		synced.history!.um.clear();
		open(t);
	};
	const doc = () => synced.doc!.text.toString();

	it('keeps the text that a peer added after the pane drew', () => {
		seeded('alpha beta gamma\n\nnext');
		select('beta', 'gam');
		lag = true;
		ydoc.transact(() => synced.doc!.text.insert(0, 'peer '), 'peer');
		expect(body()).toBe('alpha beta gamma\n\nnext');
		press('Backspace');
		lag = false;
		expect(doc()).toBe('peer alpha ma\n\nnext');
	});

	it('restores the text and the selection through the doc history', async () => {
		seeded('alpha beta gamma\n\nnext');
		select('beta', 'gam');
		press('Backspace');
		expect(doc()).toBe('alpha ma\n\nnext');
		await settled();
		editorEl()!
			.querySelector('.cm-content')!
			.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
			);
		flushSync();
		expect(doc()).toBe('alpha beta gamma\n\nnext');
		expect(app.mode).toBe('reader');
		await tick();
		expect(selected()).toBe('beta gam');
		expect(synced.history!.canUndo).toBe(false);
	});

	it('makes text typed after a remove a second step of the doc history', async () => {
		seeded('alpha beta gamma');
		select('beta');
		press('x');
		await settled();
		view().dispatch(view().state.replaceSelection('yz'), { userEvent: 'input.type' });
		app.commitEditor();
		flushSync();
		expect(doc()).toBe('alpha xyz gamma');
		press('z', { metaKey: true });
		expect(doc()).toBe('alpha x gamma');
		press('z', { metaKey: true });
		expect(doc()).toBe('alpha beta gamma');
		await tick();
		expect(selected()).toBe('beta');
	});
});

describe('a selection of a footnote number alone', () => {
	it('removes the whole reference', () => {
		open('text[^n] after\n\n[^n]: the note');
		const [t, to] = pointOf('text', true);
		// the kp probe draws a footnote button too, before every stop
		const sup = host.querySelector('.body [data-stop] sup.fnref')!;
		document.getSelection()!.setBaseAndExtent(t, to, sup, sup.childNodes.length);
		press('Backspace');
		expect(body()).toBe('text after\n\n[^n]: the note');
	});
});
