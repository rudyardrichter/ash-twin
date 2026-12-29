import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/kp.css';

import { Breaker } from '$lib/kp/breaker';
import { measurerOf } from '$lib/notes/kp.svelte';

import type { Ink } from './author-links';
import type { BlockEditorHandle } from './block-editor';
import { layoutText, mountParaEditor } from './para-editor';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));

const LONG =
	'typography is the art of arranging letters beautifully and legibly on a page ' +
	'that is narrow enough for the eye to travel back without losing its place in the text';

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
});

function mount(doc: string, caret = 0, ink?: Ink) {
	host = document.createElement('div');
	host.style.cssText = 'width: 360px; font: 16px serif; line-height: 1.6';
	document.body.append(host);
	const el = host;
	editor = mountParaEditor(el, {
		doc,
		from: 0,
		to: doc.length,
		caret,
		measure: measurerOf(el),
		ink,
		paste: { note: () => 'spec-note' },
		onExit: () => {},
		onRange: () => {},
		onIntent: () => {}
	});
	const type = (s: string) => {
		for (const ch of s)
			el.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertText',
					data: ch,
					bubbles: true,
					cancelable: true
				})
			);
	};
	return { el, type };
}

const lines = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('.kp-line')];

/** A line's span is a block as wide as the host, so measure its text. */
function inkWidth(line: Element): number {
	const r = document.createRange();
	r.selectNodeContents(line);
	return r.getBoundingClientRect().width;
}

function expectFlush(el: HTMLElement) {
	const ls = lines(el);
	expect(ls.length).toBeGreaterThan(2);
	for (const [i, line] of ls.entries()) {
		const short = el.clientWidth - inkWidth(line);
		expect(short).toBeGreaterThan(-1);
		if (i < ls.length - 1) expect(short).toBeLessThan(1.5);
	}
}

describe('marks in the paragraph editor', () => {
	it('draws a bold run in the bold face with its delimiters dimmed', () => {
		const { el } = mount('a **bold** word and *slant* and ~~gone~~ and `code` here');
		const strong = el.querySelector('strong')!;
		expect(strong.textContent).toBe('**bold**');
		expect(Number(getComputedStyle(strong).fontWeight)).toBeGreaterThanOrEqual(600);
		const delims = [...strong.querySelectorAll('.kp-delim')].map((d) => d.textContent);
		expect(delims).toEqual(['**', '**']);
		expect(el.querySelector('em')!.textContent).toBe('*slant*');
		expect(getComputedStyle(el.querySelector('em')!).fontStyle).toBe('italic');
		expect(el.querySelector('del')!.textContent).toBe('~~gone~~');
		const code = el.querySelector('code')!;
		expect(code.textContent).toBe('`code`');
		expect(getComputedStyle(code).fontFamily).not.toBe(getComputedStyle(el).fontFamily);
		expect(el.querySelectorAll('.kp-delim').length).toBe(8);
	});

	it('nests marks, and draws a link as the block editor does', () => {
		const { el } = mount('**so _both_** and [[A note]] and [site](https://example.com) end');
		expect(el.querySelector('strong em')?.textContent).toBe('_both_');
		expect(getComputedStyle(el.querySelector('strong em')!).fontStyle).toBe('italic');
		const links = [...el.querySelectorAll('.kp-link')].map((l) => l.textContent);
		expect(links).toEqual(['[A note]', '[site](https://example.com)']);
		expect(el.querySelector('.kp-url')?.textContent).toBe('https://example.com');
	});

	it('inks a friend’s link inside a bold run', () => {
		const ink: Ink = (title) => (title === 'Theirs' ? '#aa3300' : null);
		const { el } = mount('see **all of [[Theirs]] now** ok', 0, ink);
		const anchor = el.querySelector('strong .kp-link .author-ink.anchor');
		expect(anchor?.textContent).toBe('Theirs');
		expect(el.textContent).toBe('see **all of [[Theirs]] now** ok');
	});

	it('maps a click inside a bold word to its source offset', async () => {
		const doc = 'start **boldword** end';
		const { el, type } = mount(doc, doc.length);
		const text = el.querySelector('strong')!.childNodes[1]!;
		const r = document.createRange();
		r.setStart(text, 3);
		r.setEnd(text, 4);
		const at = r.getBoundingClientRect();
		const box = el.getBoundingClientRect();
		await userEvent.click(el, {
			position: { x: at.left + at.width / 2 - box.left, y: at.top + at.height / 2 - box.top }
		});
		type('X');
		expect(editor!.buffer()).toBe('start **bolXdword** end');
	});

	it('sets a paragraph with a bold word flush on every full line', () => {
		const words = LONG.split(' ');
		words[5] = '**arranging**';
		words[14] = '**narrow**';
		const { el } = mount(words.join(' '));
		expect(el.querySelectorAll('strong').length).toBe(2);
		expectFlush(el);
	});

	it('measures each word in the face it is drawn in', () => {
		const text = 'aa **bb** cc';
		const plain = (s: string) => s.length * 10;
		const bold = (s: string) => s.length * 20;
		const faces = {
			at: new Uint8Array([0, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0]),
			measures: [plain, bold]
		};
		const breaker = new Breaker();
		expect(layoutText(text, 150, plain, breaker).length).toBe(1);
		expect(layoutText(text, 150, plain, breaker, null, true, faces).length).toBe(2);
		expect(layoutText(text, 180, plain, breaker, null, true, faces).length).toBe(1);
	});

	it('hyphenates no word that has a character in another face', () => {
		const text = 'bbbbbbbbbbbbbb';
		const mono = (s: string) => s.length * 10;
		const halves = (w: string) => [w.slice(0, w.length / 2), w.slice(w.length / 2)];
		const at = new Uint8Array(text.length);
		at[0] = 1;
		const faces = { at, measures: [mono, mono] };
		const hyphens = (f: typeof faces | null) =>
			layoutText(text, 100, mono, new Breaker(), halves, true, f).filter((l) => l.hyphen).length;
		expect(hyphens(null)).toBe(1);
		expect(hyphens(faces)).toBe(0);
	});

	it('changes the face as the closing delimiter is typed', () => {
		const doc = 'a **word';
		const { el, type } = mount(doc, doc.length);
		expect(el.querySelector('strong')).toBeNull();
		type('*');
		expect(el.querySelector('strong')).toBeNull();
		type('*');
		expect(el.querySelector('strong')?.textContent).toBe('**word**');
		expect(editor!.buffer()).toBe('a **word**');
	});

	it('keeps a paragraph flush while a closing delimiter turns a run bold', () => {
		const words = LONG.split(' ');
		words[5] = '**arranging';
		words[6] = 'letters';
		const doc = words.join(' ');
		const { el, type } = mount(doc, doc.indexOf('letters') + 'letters'.length);
		type('**');
		expect(el.querySelector('strong')?.textContent).toBe('**arranging letters**');
		expectFlush(el);
	});
});
