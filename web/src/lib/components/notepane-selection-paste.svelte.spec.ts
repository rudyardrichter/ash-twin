import { EditorView } from '@codemirror/view';
import { flushSync, tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

import { loadBlockEditor, loadParaEditor } from '$lib/app/editor-chunk';
import { handleKeydown, handlePaste } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';

import {
	MOD,
	body,
	host,
	open,
	pointOf,
	press,
	select,
	useSelectionHarness
} from './notepane-selection-harness';

const chunk = vi.hoisted(() => {
	const c = {
		held: null as null | Promise<void>,
		land: () => {},
		fail: () => {},
		hold() {
			c.held = new Promise<void>((resolve, reject) => {
				c.land = () => {
					c.held = null;
					resolve();
				};
				c.fail = () => {
					c.held = null;
					reject(new Error('chunk gone'));
				};
			});
		}
	};
	return c;
});

vi.mock('$lib/app/editor-chunk', async (importOriginal) => {
	const real = await importOriginal<typeof import('$lib/app/editor-chunk')>();
	return {
		...real,
		loadBlockEditor: () =>
			chunk.held ? chunk.held.then(() => real.loadBlockEditor()) : real.loadBlockEditor(),
		loadParaEditor: () =>
			chunk.held ? chunk.held.then(() => real.loadParaEditor()) : real.loadParaEditor()
	};
});

const failing = vi.hoisted(() => ({ on: false }));

vi.mock('$lib/notes/remove', async (importOriginal) => {
	const real = await importOriginal<typeof import('$lib/notes/remove')>();
	return {
		...real,
		removeRange: (...args: Parameters<typeof real.removeRange>) =>
			failing.on ? null : real.removeRange(...args)
	};
});

const buffer = () => app.insert?.buffer?.();
let pasted: string[] = [];
const onPaste = (e: Event) => {
	const t = e.target as Element;
	pasted.push(
		t.tagName === 'TEXTAREA' ? 'early' : t.closest('.cm-content, .kp') ? 'editor' : 'other'
	);
};

useSelectionHarness();

async function settled() {
	flushSync();
	await vi.waitUntil(() => host.querySelector('.blk .cm-content, .blk.kp'));
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

async function clip(text: string) {
	const field = document.body.appendChild(document.createElement('textarea'));
	field.value = text;
	field.select();
	await userEvent.copy();
	field.remove();
}

async function pasteKey() {
	await userEvent.paste();
	flushSync();
}

/** Ctrl+V as a synthetic key, which the browser doesn't paste. */
const keyOnly = () => press('v', MOD);

function editorSelected(): string {
	const cm = host.querySelector('.cm-content');
	if (!cm) return document.getSelection()?.toString() ?? '';
	const v = EditorView.findFromDOM(host)!;
	const s = v.state.selection.main;
	return v.state.sliceDoc(s.from, s.to);
}

beforeEach(() => {
	window.addEventListener('keydown', handleKeydown);
	window.addEventListener('paste', handlePaste);
	pasted = [];
	document.addEventListener('paste', onPaste, true);
});

afterEach(() => {
	window.removeEventListener('keydown', handleKeydown);
	window.removeEventListener('paste', handlePaste);
	document.removeEventListener('paste', onPaste, true);
	chunk.land();
	failing.on = false;
});

function cases(editor: 'paragraph' | 'block', loaded: boolean) {
	const justify = editor === 'paragraph' ? 'kp' : 'off';
	const before = async () => {
		prefs.set('justify', justify);
		if (loaded) await Promise.all([loadBlockEditor(), loadParaEditor()]);
		else chunk.hold();
	};
	const land = async () => {
		chunk.land();
		await settled();
		expect(host.querySelector(editor === 'paragraph' ? '.blk.kp' : '.blk .cm-content')).not.toBe(
			null
		);
	};

	it('replaces a selection across blocks with the clipboard', async () => {
		await before();
		open('alpha beta gamma\n\nnext line');
		await clip('PASTED');
		select('beta', 'nex');
		await pasteKey();
		expect(body()).toBe('alpha t line');
		await land();
		expect(buffer()).toBe('alpha PASTEDt line');
		// while the editor loads, the early field takes the paste and the editor gets it again at mount
		expect(pasted).toEqual(loaded ? ['editor'] : ['early', 'editor']);
	});

	it('takes two undo steps: the pasted text, then the removed text', async () => {
		await before();
		open('alpha beta gamma\n\nnext line');
		await clip('PASTED');
		select('beta', 'nex');
		await pasteKey();
		await land();
		app.commitEditor();
		flushSync();
		expect(body()).toBe('alpha PASTEDt line');
		press('z', { metaKey: true });
		expect(body()).toBe('alpha t line');
		press('z', { metaKey: true });
		expect(body()).toBe('alpha beta gamma\n\nnext line');
		await tick();
		expect(document.getSelection()?.toString()).toMatch(/^beta gamma\s+nex$/);
	});

	it('replaces a selection inside one block, with the editor open on the block', async () => {
		await before();
		open('the north shelf at low tide\n\nnext');
		await clip('cliff');
		select('shelf');
		await pasteKey();
		expect(app.mode).toBe('insert');
		await land();
		expect(buffer()).toBe('the north cliff at low tide\n\nnext');
		app.commitEditor();
		flushSync();
		expect(body()).toBe('the north cliff at low tide\n\nnext');
	});

	it('makes a link of a selection inside one block for a pasted URL', async () => {
		await before();
		open('the north shelf at low tide');
		await clip('https://example.com/shelf');
		select('shelf');
		await pasteKey();
		await land();
		expect(buffer()).toBe('the north [shelf](https://example.com/shelf) at low tide');
	});

	it('keeps keys typed after the paste and before the editor loads after the paste', async () => {
		await before();
		open('the north shelf at low tide');
		await clip('cliff');
		select('shelf');
		await pasteKey();
		await userEvent.keyboard('s');
		await land();
		expect(buffer()).toBe('the north cliffs at low tide');
	});
}

describe('Ctrl+V in the paragraph editor, loaded', () => cases('paragraph', true));
describe('Ctrl+V in the paragraph editor, loading', () => cases('paragraph', false));
describe('Ctrl+V in the block editor, loaded', () => cases('block', true));
describe('Ctrl+V in the block editor, loading', () => cases('block', false));

describe('Ctrl+V', () => {
	it('opens the editor with the text selected when the paste brings no text', async () => {
		for (const justify of ['kp', 'off'] as const) {
			prefs.set('justify', justify);
			open('the north shelf at low tide\n\nnext');
			select('shelf');
			const e = keyOnly();
			expect(e.defaultPrevented).toBe(false);
			expect(body()).toBe('the north shelf at low tide\n\nnext');
			await settled();
			expect(editorSelected()).toBe('shelf');
			app.exitEditor(null);
			flushSync();
		}
	});

	it('removes a selection across blocks when the paste brings no text', async () => {
		open('alpha beta gamma\n\nnext line');
		select('beta', 'nex');
		keyOnly();
		expect(body()).toBe('alpha t line');
		expect(app.mode).toBe('insert');
		expect(app.insert?.caret).toBe('alpha '.length);
		app.commitEditor();
		flushSync();
		press('z', { metaKey: true });
		expect(body()).toBe('alpha beta gamma\n\nnext line');
	});

	it('pastes several lines over a selection across blocks', async () => {
		for (const justify of ['kp', 'off'] as const) {
			prefs.set('justify', justify);
			open('alpha beta gamma\n\nnext line');
			await clip('one\ntwo');
			select('beta', 'nex');
			await pasteKey();
			await settled();
			expect(buffer()).toBe('alpha one\ntwot line');
			app.exitEditor(null);
			flushSync();
		}
	});

	it('makes items of pasted lines over a selection that starts in a list item', async () => {
		open('- item one\n\npara two');
		await clip('x\ny');
		select('one', 'para');
		await pasteKey();
		await settled();
		app.commitEditor();
		flushSync();
		expect(body()).toBe('- item x\n- y two');
	});

	it('pastes at the selection’s start when nothing can be removed', async () => {
		failing.on = true;
		const text = 'alpha beta gamma\n\nnext line';
		open(text);
		await clip('PASTED');
		select('beta', 'nex');
		await pasteKey();
		failing.on = false;
		expect(body()).toBe(text);
		await settled();
		expect(buffer()).toBe('alpha PASTEDbeta gamma\n\nnext line');
	});

	it('keeps the pasted text when the editor fails to load', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		chunk.hold();
		open('alpha beta gamma\n\nnext line');
		await clip('PASTED');
		select('beta', 'nex');
		await pasteKey();
		chunk.fail();
		await vi.waitUntil(() => app.mode === 'reader');
		expect(body()).toBe('alpha PASTEDt line');
		vi.restoreAllMocks();
	});

	it('changes nothing with Vim keys on', async () => {
		prefs.set('vim', 'on');
		open('alpha beta gamma\n\nnext line');
		await clip('PASTED');
		select('beta', 'nex');
		await pasteKey();
		expect(body()).toBe('alpha beta gamma\n\nnext line');
		expect(app.mode).toBe('reader');
	});
});

describe('a paste from the browser’s menu', () => {
	const paste = (text: string | null) => {
		const data = new DataTransfer();
		if (text !== null) data.setData('text/plain', text);
		const e = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
		pointOf('a', false)[0].parentElement!.dispatchEvent(e);
		flushSync();
		return e;
	};

	for (const justify of ['kp', 'off'] as const) {
		it(`replaces a selection across blocks, with justify ${justify}`, async () => {
			prefs.set('justify', justify);
			open('alpha beta gamma\n\nnext line');
			select('beta', 'nex');
			expect(paste('PASTED').defaultPrevented).toBe(true);
			expect(body()).toBe('alpha t line');
			await settled();
			expect(buffer()).toBe('alpha PASTEDt line');
		});

		it(`makes a link of a selection inside one block, with justify ${justify}`, async () => {
			prefs.set('justify', justify);
			open('the north shelf at low tide');
			select('shelf');
			paste('https://example.com/shelf');
			await settled();
			expect(buffer()).toBe('the north [shelf](https://example.com/shelf) at low tide');
		});
	}

	it('removes the selection and opens the editor for a clipboard with no text', async () => {
		open('alpha beta gamma\n\nnext line');
		select('beta', 'nex');
		paste(null);
		expect(body()).toBe('alpha t line');
		await settled();
		expect(buffer()).toBe('alpha t line');
	});

	it('leaves a paste with no selection alone', () => {
		open('alpha beta');
		expect(paste('PASTED').defaultPrevented).toBe(false);
		expect(app.mode).toBe('reader');
	});
});
