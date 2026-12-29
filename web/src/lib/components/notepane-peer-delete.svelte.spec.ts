import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebsocketProvider } from 'y-websocket';

import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';

import {
	coalesce,
	host,
	key,
	open,
	pane,
	peer,
	settled,
	text,
	type,
	useDocHarness,
	view
} from './notepane-doc-harness';

const made = vi.hoisted(() => ({ providers: [] as WebsocketProvider[] }));

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	class Kept extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			super(...args);
			made.providers.push(this);
		}
	}
	return { ...m, WebsocketProvider: Kept };
});

useDocHarness(made);

beforeEach(() => prefs.set('vim', 'off'));
afterEach(() => prefs.set('justify', 'kp'));

const cm = () => host.querySelector('.blk .cm-editor');

const input = (inputType: string, data?: string) =>
	host
		.querySelector('.blk')!
		.dispatchEvent(
			new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true })
		);

const put = (s: string) => (cm() ? type(s) : input('insertText', s));

function back() {
	if (key('Backspace') && !cm()) input('deleteContentBackward');
}

const undo = () =>
	(host.querySelector('.cm-content') ?? host.querySelector('.blk'))!.dispatchEvent(
		new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
	);

function editorText(): string {
	const lines = cm()
		? host.querySelectorAll('.blk .cm-line')
		: host.querySelectorAll('.blk .kp-line');
	return [...lines]
		.map((l) => l.textContent ?? '')
		.join('\n')
		.replaceAll('​', '');
}

const shown = () => host.querySelector('.body')!.textContent ?? '';

const count = (s: string, of: string) => s.split(of).length - 1;

function session() {
	const s = app.insert;
	if (s?.on !== 'note' || !s.block) throw new Error('no block session');
	return s;
}

async function mounted() {
	await settled();
	await vi.waitFor(() => expect(host.querySelector('.blk .cm-editor, .blk.kp')).toBeTruthy());
}

function focused() {
	expect(app.mode).toBe('insert');
	expect(host.querySelector('.blk')!.contains(document.activeElement)).toBe(true);
}

/** The next task after a peer's frame, where the user's next key is handled. */
const nextTask = () => new Promise((r) => setTimeout(r, 0));

const after = (s: string, word: string) => s.indexOf(word) + word.length;

const editors = [
	{ name: 'paragraph editor', justify: 'kp' as const, sel: '.blk.kp' },
	{ name: 'block editor', justify: 'off' as const, sel: '.blk .cm-editor' }
];

describe.each(editors)('with the $name open', (c) => {
	async function editAt(start: string, line: number, caret: number) {
		prefs.set('justify', c.justify);
		await open(start);
		app.editBlock(pane(), line, caret);
		await mounted();
		expect(host.querySelector(c.sel)).toBeTruthy();
	}

	const start = 'Top.\n\nPara.\n\nNext block';
	const cut = () => peer.cut(start.indexOf('Para.'), 'Para.\n\n'.length);

	it('1. opens the next block with the key typed while a peer deletes the open block', async () => {
		await editAt(start, 2, after(start, 'Para.'));
		const old = app.insert;
		const tick = nextTask();
		const sent = peer.cut(start.indexOf('Para.'), 'Para.\n\n'.length, () => put('!'));
		await tick;
		expect(app.insert).not.toBe(old);
		expect(host.querySelector(c.sel)).toBeTruthy();
		focused();
		await sent;
		expect(text()).toBe('Top.\n\n!Next block');
		await mounted();
		focused();
		expect(session().block!.line).toBe(2);
		expect(editorText()).toBe('!Next block');
		expect(count(shown(), 'Next block')).toBe(1);
		back();
		expect(text()).toBe('Top.\n\nNext block');
		put('Z');
		expect(text()).toBe('Top.\n\nZNext block');
	});

	it('2. opens the next block at its start when a peer deletes the open block', async () => {
		await editAt(start, 2, after(start, 'Pa'));
		await cut();
		await mounted();
		focused();
		expect(text()).toBe('Top.\n\nNext block');
		expect(editorText()).toBe('Next block');
		expect(count(shown(), 'Next block')).toBe(1);
		put('Z');
		expect(text()).toBe('Top.\n\nZNext block');
	});

	it('2. lets Backspace at the next block’s start join it as at any block', async () => {
		await editAt(start, 2, after(start, 'Pa'));
		await cut();
		await mounted();
		back();
		await mounted();
		expect(text()).toBe('Top. Next block');
		focused();
	});

	it('3. keeps the editor on the place where a peer deleted the open block’s text', async () => {
		await editAt(start, 2, after(start, 'Pa'));
		const blk = host.querySelector('.blk');
		const old = app.insert;
		await peer.cut(start.indexOf('Para.'), 'Para.'.length);
		await peer.type(0, 'A ');
		await mounted();
		expect(app.insert).toBe(old);
		expect(host.querySelector('.blk')).toBe(blk);
		focused();
		expect(text()).toBe('A Top.\n\n\n\nNext block');
		expect(editorText()).toBe('');
		put('x');
		expect(text()).toBe('A Top.\n\nx\n\nNext block');
		expect(count(shown(), 'Next block')).toBe(1);
	});

	it('3. leaves the place as it is when the editor closes empty', async () => {
		await editAt(start, 2, after(start, 'Pa'));
		await peer.cut(start.indexOf('Para.'), 'Para.'.length);
		key('Escape');
		await settled();
		expect(app.mode).toBe('reader');
		expect(text()).toBe('Top.\n\n\n\nNext block');
	});

	it('3. takes Backspace on the empty place to the end of the block above', async () => {
		await editAt(start, 2, after(start, 'Pa'));
		await peer.cut(start.indexOf('Para.'), 'Para.'.length);
		back();
		await mounted();
		focused();
		expect(session().block!.line).toBe(0);
		put('Z');
		expect(text()).toBe('Top.Z\n\n\n\nNext block');
	});

	it('3. keeps the editor on a paragraph that the user emptied', async () => {
		await editAt(start, 2, after(start, 'Para.'));
		const old = app.insert;
		for (let i = 0; i < 'Para.'.length; i++) back();
		await coalesce();
		await mounted();
		expect(app.insert).toBe(old);
		focused();
		put('x');
		expect(text()).toBe('Top.\n\nx\n\nNext block');
	});

	it('3. takes Backspace in a paragraph that the user emptied to the block above', async () => {
		await editAt(start, 2, after(start, 'Para.'));
		for (let i = 0; i < 'Para.'.length; i++) back();
		await coalesce();
		back();
		await mounted();
		focused();
		expect(session().block!.line).toBe(0);
		put('Z');
		expect(text()).toBe('Top.Z\n\n\n\nNext block');
	});

	it('4. opens the block above when a peer deletes the last block and its blank line', async () => {
		const last = 'Top.\n\nPara.';
		await editAt(last, 2, after(last, 'Pa'));
		await peer.cut(after(last, 'Top.'), '\n\nPara.'.length);
		await mounted();
		focused();
		expect(text()).toBe('Top.');
		expect(editorText()).toBe('Top.');
		put('Z');
		expect(text()).toBe('Top.Z');
	});

	it('4. keeps the editor at the end when a peer deletes the last block’s text', async () => {
		const last = 'Top.\n\nPara.';
		await editAt(last, 2, after(last, 'Pa'));
		const old = app.insert;
		await peer.cut(last.indexOf('Para.'), 'Para.'.length);
		await mounted();
		expect(app.insert).toBe(old);
		focused();
		expect(editorText()).toBe('');
		put('x');
		expect(text()).toBe('Top.\n\nx');
	});

	it('5. opens the joined block at the same character', async () => {
		const two = 'Alpha beta.\n\nGamma delta.\n\nEnd.';
		await editAt(two, 2, after(two, 'Gamma del'));
		await peer.cut(after(two, 'Alpha '), after(two, 'Gamma ') - after(two, 'Alpha '));
		await mounted();
		focused();
		expect(text()).toBe('Alpha delta.\n\nEnd.');
		expect(session().block!.line).toBe(0);
		expect(editorText()).toBe('Alpha delta.');
		put('Z');
		expect(text()).toBe('Alpha delZta.\n\nEnd.');
	});

	it('6. opens a list item below as a click does, past its marker', async () => {
		const list = 'Top.\n\nPara.\n\n- item\n- two';
		await editAt(list, 2, after(list, 'Pa'));
		await peer.cut(list.indexOf('Para.'), 'Para.\n\n'.length);
		await mounted();
		focused();
		expect(cm()).toBeTruthy();
		expect(host.querySelector('.blk')!.closest('li')).toBeTruthy();
		expect(editorText()).toBe('item');
		put('Z');
		expect(text()).toBe('Top.\n\n- Zitem\n- two');
	});

	it('6. opens a heading below in the block editor', async () => {
		const head = 'Top.\n\nPara.\n\n# Head';
		await editAt(head, 2, after(head, 'Pa'));
		await peer.cut(head.indexOf('Para.'), 'Para.\n\n'.length);
		await mounted();
		focused();
		expect(cm()).toBeTruthy();
		expect(editorText()).toBe('# Head');
		expect(view().state.selection.main.head).toBe('Top.\n\n'.length);
		expect(count(shown(), 'Head')).toBe(1);
	});

	it('7. keeps three keys typed around the peer’s delete, in order', async () => {
		await editAt(start, 2, after(start, 'Para.'));
		const tick = nextTask();
		const sent = peer.cut(start.indexOf('Para.'), 'Para.\n\n'.length, () => put('a'));
		await tick;
		put('b');
		await sent;
		put('c');
		expect(text()).toBe('Top.\n\nabcNext block');
		expect(editorText()).toBe('abcNext block');
	});

	it('8. undoes the key typed while the peer deleted the block with Cmd+Z', async () => {
		await editAt(start, 2, after(start, 'Para.'));
		await peer.cut(start.indexOf('Para.'), 'Para.\n\n'.length, () => put('!'));
		await mounted();
		undo();
		await mounted();
		expect(text()).toBe('Top.\n\nNext block');
		focused();
		put('Z');
		expect(text()).toBe('Top.\n\nZNext block');
	});

	it('8. undoes the typing after the editor moved with Cmd+Z', async () => {
		await editAt(start, 2, after(start, 'Para.'));
		await peer.cut(start.indexOf('Para.'), 'Para.\n\n'.length, () => put('!'));
		await mounted();
		put('Z');
		undo();
		expect(text()).toBe('Top.\n\n!Next block');
		focused();
	});
});

describe('with the paragraph editor composing', () => {
	it('only moves the editor after the composition ends', async () => {
		const start = 'Top.\n\nPara.\n\nNext block';
		prefs.set('justify', 'kp');
		await open(start);
		app.editBlock(pane(), 2, after(start, 'Para.'));
		await mounted();
		const old = app.insert;
		const blk = host.querySelector('.blk')!;
		blk.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		await peer.cut(start.indexOf('Para.'), 'Para.\n\n'.length);
		await peer.type(0, 'A');
		await coalesce();
		expect(text()).toBe('ATop.\n\nNext block');
		expect(app.insert).toBe(old);
		expect(host.querySelector('.blk')).toBe(blk);
		blk.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		put('a');
		await coalesce();
		await mounted();
		expect(app.insert).not.toBe(old);
		focused();
		expect(editorText()).toBe('aNext block');
		put('b');
		expect(text()).toBe('ATop.\n\nabNext block');
	});
});

describe('with a heading whose line joins the paragraph around it', () => {
	const start = 'intro\n# Head\nmore';

	async function unheaded() {
		prefs.set('justify', 'off');
		await open(start);
		app.editBlock(pane(), 1, after(start, '# Head'));
		await mounted();
		const from = start.indexOf('# ');
		view().dispatch({ changes: { from, to: from + 2 }, userEvent: 'delete' });
		expect(text()).toBe('intro\nHead\nmore');
		return app.insert;
	}

	const caretAt = (at: number) => view().dispatch({ selection: { anchor: at } });

	it.each(['ArrowDown', 'ArrowRight'])('keeps the editor for %s at the end', async (k) => {
		const s = await unheaded();
		caretAt(after('intro\nHead', 'Head'));
		key(k);
		await settled();
		expect(app.insert).toBe(s);
		expect(view().state.selection.main.head).toBe('intro\nHead'.length);
	});

	it.each(['ArrowUp', 'ArrowLeft'])('keeps the editor for %s at the start', async (k) => {
		const s = await unheaded();
		caretAt('intro\n'.length);
		key(k);
		await settled();
		expect(app.insert).toBe(s);
		expect(view().state.selection.main.head).toBe('intro\n'.length);
	});

	it('changes nothing for a block kind chosen there', async () => {
		const s = await unheaded();
		caretAt('intro\n'.length);
		session().editor!.format('ul');
		await settled();
		expect(app.insert).toBe(s);
		expect(text()).toBe('intro\nHead\nmore');
	});
});
