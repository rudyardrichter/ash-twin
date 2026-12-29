import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/kp.css';

import { Breaker } from '$lib/kp/breaker';
import { installKpCopy } from '$lib/notes/kp-copy';
import type { Note } from '$lib/notes/types';

import type { BlockEditorHandle, BlockIntent } from './block-editor';
import type { CollabTarget } from './editor-core';
import { layoutText, mountParaEditor, type ParaEditorOpts } from './para-editor';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));

/** Ten px a character, so a 400px host takes forty characters a line. */
const mono = (s: string) => s.length * 10;

const TEXT =
	'the quick brown fox jumps over the lazy dog and keeps on running until the sun goes down';
const DOC = `${TEXT}\n\n- a\n- b\n\ntail para`;
const WRAPPED = TEXT.split(' ')
	.reduce<string[][]>((rows, w, i) => {
		if (i % 3 === 0) rows.push([]);
		rows[rows.length - 1]!.push(w);
		return rows;
	}, [])
	.map((r) => r.join(' '))
	.join('\n');
const PARA = { from: 0, to: TEXT.length };
const TAIL = { from: DOC.length - 9, to: DOC.length };
const tail = (n: number) => ({ ...TAIL, caret: TAIL.from + n });

const setWidth = (text: string, spacing: number) =>
	text.length * 10 + (text.split(' ').length - 1) * spacing;

const cut = (w: string) => (w.length > 30 ? [w.slice(0, 30), w.slice(30)] : [w]);

let host: HTMLElement | null = null;
let editor: BlockEditorHandle | null = null;

// the card's footprint, as the pane styles it
document.head.append(
	Object.assign(document.createElement('style'), {
		textContent: '.link-complete { position: absolute; min-width: 220px; }'
	})
);

function joined(el: HTMLElement): string {
	const lines = [...el.querySelectorAll<HTMLElement>('.kp-line')];
	return lines
		.map((l, i) => {
			if (i === lines.length - 1) return l.textContent;
			const gap = l.dataset.nl !== undefined ? '\n' : l.dataset.hyphen !== undefined ? '' : ' ';
			return l.textContent + gap;
		})
		.join('');
}

/** A boundary offset is the end of the earlier line, as the editor places it. */
function pointAt(el: HTMLElement, offset: number): { node: Node; off: number } {
	const lines = [...el.querySelectorAll<HTMLElement>('.kp-line')];
	let acc = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const len = line.textContent?.length ?? 0;
		if (offset <= acc + len || i === lines.length - 1) {
			let left = Math.min(offset - acc, len);
			for (const tn of textNodes(line)) {
				if (left <= tn.length) return { node: tn, off: left };
				left -= tn.length;
			}
			return { node: line, off: 0 };
		}
		acc += len + 1;
	}
	return { node: el, off: 0 };
}

function textNodes(root: Node): Text[] {
	const out: Text[] = [];
	const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n; n = walk.nextNode()) out.push(n as Text);
	return out;
}

function offsetOf(el: HTMLElement, node: Node, off: number): number {
	const lines = [...el.querySelectorAll<HTMLElement>('.kp-line')];
	let acc = 0;
	for (const line of lines) {
		if (line.contains(node)) {
			const r = document.createRange();
			r.setStart(line, 0);
			r.setEnd(node, off);
			return acc + r.toString().length;
		}
		acc += (line.textContent?.length ?? 0) + 1;
	}
	return -1;
}

interface Harness {
	el: HTMLElement;
	intents: BlockIntent[];
	exits: string[];
	ranges: [number, number][];
	lines(): string[];
	shown(): string;
	caret(): number;
	buffer(): string;
	select(a: number, b?: number): void;
	key(name: string, init?: KeyboardEventInit): KeyboardEvent;
	input(type: string, data?: string): InputEvent;
	type(text: string): void;
}

function mount(opts: Partial<ParaEditorOpts> & Pick<ParaEditorOpts, 'from' | 'to'>): Harness {
	host = document.createElement('div');
	host.style.cssText = 'width: 400px; font: 16px monospace';
	document.body.append(host);
	const el = host;
	const intents: BlockIntent[] = [];
	const exits: string[] = [];
	const ranges: [number, number][] = [];
	editor = mountParaEditor(el, {
		doc: DOC,
		paste: { note: () => 'spec-note' },
		caret: 0,
		measure: mono,
		onExit: (b) => exits.push(b),
		onRange: (l, e) => ranges.push([l, e]),
		onIntent: (i) => intents.push(i),
		...opts
	});
	const input = (type: string, data?: string) => {
		const ev = new InputEvent('beforeinput', {
			inputType: type,
			data,
			bubbles: true,
			cancelable: true
		});
		el.dispatchEvent(ev);
		return ev;
	};
	return {
		el,
		intents,
		exits,
		ranges,
		lines: () => [...el.querySelectorAll('.kp-line')].map((l) => l.textContent ?? ''),
		shown: () => joined(el),
		caret: () => {
			const sel = document.getSelection();
			return sel?.focusNode ? offsetOf(el, sel.focusNode, sel.focusOffset) : -1;
		},
		buffer: () => editor!.buffer(),
		select: (a, b = a) => {
			const p = pointAt(el, a);
			const q = pointAt(el, b);
			document.getSelection()?.setBaseAndExtent(p.node, p.off, q.node, q.off);
		},
		key: (name, init = {}) => {
			const ev = new KeyboardEvent('keydown', {
				key: name,
				bubbles: true,
				cancelable: true,
				...init
			});
			el.dispatchEvent(ev);
			return ev;
		},
		input,
		type: (text) => {
			for (const ch of text) input('insertText', ch);
		}
	};
}

afterEach(() => {
	editor?.destroy();
	editor = null;
	host?.remove();
	host = null;
});

describe('layoutText', () => {
	const breaker = new Breaker();

	it('keeps every line within the measure and every character in a line', () => {
		const lines = layoutText(TEXT, 400, mono, breaker);
		expect(lines.length).toBeGreaterThan(1);
		for (const l of lines) expect(setWidth(l.text, l.spacing)).toBeLessThanOrEqual(400.001);
		expect(lines.map((l) => l.text).join(' ')).toBe(TEXT);
		expect(lines.every((l) => !l.nl)).toBe(true);
	});

	it('spreads the slack over a line’s own spaces, none on the last', () => {
		const lines = layoutText(TEXT, 400, mono, breaker);
		const first = lines[0]!;
		const spaces = first.text.split(' ').length - 1;
		expect(first.spacing).toBeCloseTo((400 - first.text.length * 10) / spaces, 6);
		expect(lines.at(-1)!.spacing).toBe(0);
	});

	it('ends a line at every newline, and a blank line is an empty line', () => {
		expect(layoutText('one\ntwo three', 400, mono, breaker)).toEqual([
			{ text: 'one', spacing: 0, hidden: 1, nl: true, hyphen: false },
			{ text: 'two three', spacing: 0, hidden: 0, nl: false, hyphen: false }
		]);
		expect(layoutText('a\n\nb', 400, mono, breaker).map((l) => [l.text, l.nl])).toEqual([
			['a', true],
			['', true],
			['b', false]
		]);
		expect(layoutText('', 400, mono, breaker)).toEqual([
			{ text: '', spacing: 0, hidden: 0, nl: false, hyphen: false }
		]);
	});

	it('sets each source line ragged, a newline hidden at its end', () => {
		const lines = layoutText(WRAPPED, 400, mono, breaker);
		expect(lines.map((l) => l.text)).toEqual(WRAPPED.split('\n'));
		for (const l of lines) expect(l.spacing).toBe(0);
		expect(lines.slice(0, -1).every((l) => l.nl && l.hidden === 1)).toBe(true);
		const long = layoutText('x '.repeat(30) + 'end\nnext', 400, mono, breaker);
		expect(long.map((l) => l.nl)).toEqual([false, true, false]);
		expect(setWidth(long[0]!.text, long[0]!.spacing)).toBeCloseTo(400, 6);
		expect(long[1]!.spacing).toBe(0);
		const trailing = layoutText('x'.repeat(40) + ' \nyyyyy', 400, mono, breaker);
		expect(trailing.map((l) => [l.text, l.nl, l.hidden])).toEqual([
			['x'.repeat(40) + ' ', true, 1],
			['yyyyy', false, 0]
		]);
		expect(layoutText('a\n   \nb', 400, mono, breaker).map((l) => l.text)).toEqual([
			'a',
			'   ',
			'b'
		]);
	});

	it('with line breaks off, sets a hard-wrapped paragraph as one, a blank line as a break', () => {
		const soft = (text: string) => layoutText(text, 400, mono, breaker, null, false);
		expect(soft('one\ntwo three')).toEqual([
			{ text: 'one\ntwo three', spacing: 0, hidden: 0, nl: false, hyphen: false }
		]);
		expect(soft('a\n\nb').map((l) => [l.text, l.nl])).toEqual([
			['a', true],
			['', true],
			['b', false]
		]);
		const lines = soft(WRAPPED);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.length).toBeLessThan(WRAPPED.split('\n').length);
		const back = lines
			.map((l, i) => (i < lines.length - 1 ? l.text + (l.nl ? '\n' : l.hyphen ? '' : ' ') : l.text))
			.join('');
		expect(back).toBe(WRAPPED);
		for (const l of lines.slice(0, -1))
			expect(setWidth(l.text.replace(/\n/g, ' '), l.spacing)).toBeCloseTo(400, 6);
		expect(soft('x'.repeat(38) + '\nyyyyy').map((l) => [l.text, l.nl, l.hidden])).toEqual([
			['x'.repeat(38), true, 1],
			['yyyyy', false, 0]
		]);
		expect(soft('x'.repeat(38) + ' \nyyyyy').map((l) => [l.text, l.nl, l.hidden])).toEqual([
			['x'.repeat(38), false, 1],
			['\nyyyyy', false, 0]
		]);
	});

	it('with line breaks off, ends a unit where the reader ends the paragraph', () => {
		const soft = (text: string) =>
			layoutText(text, 400, mono, breaker, null, false).map((l) => [l.text, l.nl]);
		expect(soft('Shopping:\n- milk\n- eggs\nmore\nstuff')).toEqual([
			['Shopping:', true],
			['- milk', true],
			['- eggs', true],
			['more\nstuff', false]
		]);
		expect(soft('alpha\n   \nbeta')).toEqual([
			['alpha', true],
			['   ', true],
			['beta', false]
		]);
		expect(soft('red  \nblue\ngreen')).toEqual([
			['red  ', true],
			['blue\ngreen', false]
		]);
	});

	it('leaves the extras of a broken run of spaces at the head of the next line', () => {
		const text = 'x'.repeat(38) + '   ' + 'yyyyy';
		const lines = layoutText(text, 400, mono, breaker);
		expect(lines.map((l) => l.text)).toEqual(['x'.repeat(38), '  yyyyy']);
	});

	it('breaks inside a word on a drawn hyphen that hides nothing', () => {
		const lines = layoutText('x'.repeat(50), 400, mono, breaker, cut);
		expect(lines.map((l) => [l.text, l.hyphen, l.hidden])).toEqual([
			['x'.repeat(30), true, 0],
			['x'.repeat(20), false, 0]
		]);
		expect(layoutText('a ' + 'x'.repeat(40), 400, mono, breaker, cut)[0]!.hyphen).toBe(false);
	});

	it('sets the line before an overlong word ragged, not stretched across the measure', () => {
		const url = 'recipe](https://example.com/' + 'x'.repeat(20) + ')';
		const lines = layoutText(`[Wave 185 ${url} and a few more words`, 400, mono, breaker);
		expect(lines.map((l) => [l.text, l.spacing])).toEqual([
			['[Wave 185', 0],
			[url, 0],
			['and a few more words', 0]
		]);
		// the space a broken run leaves at a line's start is a gap the breaker discarded
		const run = 'x'.repeat(38) + '  ' + 'y'.repeat(30) + ' ' + 'z'.repeat(35);
		expect(layoutText(run, 400, mono, breaker).map((l) => [l.text, l.spacing])).toEqual([
			['x'.repeat(38), 0],
			[' ' + 'y'.repeat(30), 0],
			['z'.repeat(35), 0]
		]);
	});
});

describe('the shown paragraph', () => {
	it('is the source in KP lines, the doc around it untouched', () => {
		const h = mount({ ...PARA, caret: 5 });
		expect(h.el.isContentEditable).toBe(true);
		expect(h.lines().length).toBeGreaterThan(1);
		expect(h.shown()).toBe(TEXT);
		expect(h.buffer()).toBe(DOC);
		expect(h.caret()).toBe(5);
		expect(document.activeElement).toBe(h.el);
	});

	it('spellchecks unless the option is false', () => {
		expect(mount(PARA).el.getAttribute('spellcheck')).toBe('true');
		editor?.destroy();
		host?.remove();
		expect(mount({ ...PARA, spellcheck: false }).el.getAttribute('spellcheck')).toBe('false');
	});

	it('clamps the caret into the paragraph', () => {
		expect(mount({ ...TAIL, caret: 0 }).caret()).toBe(0);
		expect(mount(tail(4)).caret()).toBe(4);
		expect(mount({ ...TAIL, caret: 999 }).caret()).toBe(9);
	});

	it('lands by pointer x on the first or last row', () => {
		const h = mount({ ...PARA, caret: 0 });
		const r = h.el.getBoundingClientRect();
		editor?.destroy();
		host?.remove();
		expect(mount({ ...PARA, caret: { x: r.left + 1, edge: 'top' } }).caret()).toBe(0);
		editor?.destroy();
		host?.remove();
		const last = mount({ ...PARA, caret: { x: r.right - 1, edge: 'bottom' } });
		const lastStart = TEXT.length - last.lines().at(-1)!.length;
		expect(last.caret()).toBeGreaterThanOrEqual(lastStart);
	});
});

describe('edits', () => {
	it('type into the text and re-set the lines', () => {
		const h = mount({ ...PARA, caret: 3 });
		h.type('XY');
		expect(h.shown()).toBe('theXY' + TEXT.slice(3));
		expect(h.buffer()).toBe('theXY' + DOC.slice(3));
		expect(h.caret()).toBe(5);
		for (const l of h.el.querySelectorAll<HTMLElement>('.kp-line'))
			expect(setWidth(l.textContent ?? '', parseFloat(l.style.wordSpacing))).toBeLessThanOrEqual(
				400.001
			);
	});

	it('replace a selection', () => {
		const h = mount({ ...PARA, caret: 0 });
		h.select(4, 9);
		h.input('insertText', 'slow');
		expect(h.shown()).toBe('the slow brown' + TEXT.slice(15));
		expect(h.caret()).toBe(8);
	});

	it('delete backward and forward, a hidden space at a boundary included', () => {
		const h = mount({ ...PARA, caret: 0 });
		const second = h.lines()[0]!.length + 1;
		h.select(second);
		h.input('deleteContentBackward');
		expect(h.shown()).toBe(TEXT.slice(0, second - 1) + TEXT.slice(second));
		h.select(0);
		h.input('deleteContentForward');
		expect(h.shown().startsWith('he')).toBe(true);
	});

	it('Shift+Enter is a newline the source keeps and that ends the line, twice a blank line', () => {
		const h = mount({ ...PARA, caret: 9 });
		h.key('Enter', { shiftKey: true });
		h.input('insertLineBreak');
		expect(h.buffer()).toBe(TEXT.slice(0, 9) + '\n' + TEXT.slice(9) + DOC.slice(TEXT.length));
		expect(h.shown()).toBe(TEXT.slice(0, 9) + '\n' + TEXT.slice(9));
		expect(h.lines()[0]).toBe(TEXT.slice(0, 9));
		expect(h.ranges.at(-1)).toEqual([0, 1]);
		expect(h.caret()).toBe(10);
		h.key('Enter', { shiftKey: true });
		h.input('insertLineBreak');
		expect(h.lines()[1]).toBe('');
		expect(h.shown()).toBe(TEXT.slice(0, 9) + '\n\n' + TEXT.slice(9));
		h.input('deleteContentBackward');
		h.input('deleteContentBackward');
		expect(h.buffer()).toBe(DOC);
		expect(h.ranges.at(-1)).toEqual([0, 0]);
	});

	it('with line breaks off, Shift+Enter is a newline the lines set as a space', () => {
		const h = mount({ ...PARA, caret: 9, breaks: false });
		h.key('Enter', { shiftKey: true });
		h.input('insertLineBreak');
		expect(h.buffer()).toBe(TEXT.slice(0, 9) + '\n' + TEXT.slice(9) + DOC.slice(TEXT.length));
		expect(h.shown()).toBe(TEXT.slice(0, 9) + ' ' + TEXT.slice(9));
		expect(h.caret()).toBe(10);
		h.type('X');
		expect(h.buffer()).toBe(TEXT.slice(0, 9) + '\nX' + TEXT.slice(9) + DOC.slice(TEXT.length));
	});

	it('with line breaks off, wraps a selection across a newline drawn as a space', () => {
		const h = mount({ doc: 'one two\nthree', from: 0, to: 13, caret: 0, breaks: false });
		h.select(4, 13);
		h.type('*');
		expect(h.buffer()).toBe('one *two\nthree*');
	});

	it('edit a hard-wrapped paragraph one source line per line', () => {
		const h = mount({ doc: WRAPPED, from: 0, to: WRAPPED.length, caret: 4 });
		for (const l of h.lines()) expect(l).not.toContain('\n');
		expect(h.lines().length).toBe(WRAPPED.split('\n').length);
		expect(h.buffer()).toBe(WRAPPED);
		h.type('X');
		expect(h.buffer()).toBe('the Xquick' + WRAPPED.slice(9));
		h.key('Escape');
		expect(h.exits).toEqual(['the Xquick' + WRAPPED.slice(9)]);
	});

	it('delete by word and by line when the event names no range', () => {
		const h = mount({ ...PARA, caret: 9 });
		h.input('deleteWordBackward');
		expect(h.shown()).toBe('the ' + TEXT.slice(9));
		h.select(4);
		h.input('deleteWordForward');
		expect(h.shown()).toBe('the ' + TEXT.slice(15));
		h.select(4);
		h.input('deleteSoftLineBackward');
		expect(h.shown()).toBe(TEXT.slice(15));
	});

	it('take one character across a hyphen’s boundary, where the browser names an empty range', () => {
		const long = 'x'.repeat(50);
		const h = mount({ doc: long, from: 0, to: 50, caret: 30, hyphenate: cut });
		expect(h.el.querySelector('.kp-line[data-hyphen]')).not.toBeNull();
		expect(h.shown()).toBe(long);
		h.input('deleteContentBackward');
		expect(h.shown()).toBe('x'.repeat(49));
		expect(h.caret()).toBe(29);
	});

	it('scroll the caret’s row into view', () => {
		const h = mount({ ...PARA, caret: 0 });
		const scroller = document.createElement('div');
		scroller.style.cssText = 'height: 40px; overflow: auto; width: 400px';
		document.body.append(scroller);
		scroller.append(h.el);
		expect(scroller.scrollTop).toBe(0);
		h.select(TEXT.length);
		h.type('!');
		expect(scroller.scrollTop).toBeGreaterThan(0);
		scroller.remove();
	});

	it('read the DOM back after a change the browser made itself', () => {
		const h = mount({ ...PARA, caret: 0 });
		const tn = h.el.querySelector('.kp-line')!.firstChild as Text;
		tn.insertData(0, 'Z');
		h.el.dispatchEvent(new Event('input', { bubbles: true }));
		expect(h.shown()).toBe('Z' + TEXT);
		expect(h.buffer()).toBe('Z' + DOC);
	});

	it('copy the exact slice, edge newline and spaces included, under the pane’s copy handler', () => {
		const h = mount(tail(9));
		const wrap = document.createElement('div');
		document.body.append(wrap);
		wrap.append(h.el);
		const uninstall = installKpCopy(wrap);
		// moving the host cleared the selection
		h.select(9);
		h.type('\n\ntwo  spaces');
		const copied = (a: number, b: number) => {
			h.select(a, b);
			const out = new DataTransfer();
			h.el.dispatchEvent(new ClipboardEvent('copy', { clipboardData: out, bubbles: true }));
			return out.getData('text/plain');
		};
		expect(copied(9, 13)).toBe('\n\ntw');
		expect(copied(11, 22)).toBe('two  spaces');
		uninstall();
		wrap.remove();
	});

	it('paste plain text with its newlines normalized, and copy the selection', () => {
		const h = mount(tail(4));
		const dt = new DataTransfer();
		dt.setData('text/plain', 'a\r\nb');
		h.el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
		expect(h.buffer().endsWith('taila\nb para')).toBe(true);
		expect(h.shown()).toBe('taila\nb para');
		h.select(0, 6);
		const out = new DataTransfer();
		h.el.dispatchEvent(new ClipboardEvent('copy', { clipboardData: out, bubbles: true }));
		expect(out.getData('text/plain')).toBe('taila\n');
	});
});

describe('a link to someone else’s page', () => {
	/** A break falls on the space inside the friend's title. */
	const LINKED = 'aaaa bbbb cccc dddd eeee ffff [[Tide pools]] gggg [[Own]] hhhh';
	const ink = (t: string) => (t.toLowerCase() === 'tide pools' ? '#ac3973' : null);
	const linked = (o: Partial<ParaEditorOpts>) =>
		mount({ doc: LINKED, from: 0, to: LINKED.length, ...o });

	/** Each DOM point in the lines, as `line:index into it`, to the offset
	    the editor's selection mapping reads there. */
	function points(h: Harness): Map<string, number> {
		const out = new Map<string, number>();
		const lines = [...h.el.querySelectorAll<HTMLElement>('.kp-line')];
		const end = textNodes(h.el).at(-1)!;
		lines.forEach((line, li) => {
			let before = 0;
			for (const tn of textNodes(line)) {
				for (let off = 0; off <= tn.length; off++) {
					document.getSelection()?.setBaseAndExtent(tn, off, end, end.length);
					const dt = new DataTransfer();
					h.el.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true }));
					const at = LINKED.length - dt.getData('text/plain').length;
					const key = `${li}:${before + off}`;
					expect(out.get(key) ?? at).toBe(at);
					out.set(key, at);
				}
				before += tn.length;
			}
		});
		return out;
	}

	it('marks the title on each line it spans, and nothing else', () => {
		const h = linked({ caret: 0, ink });
		const marks = [...h.el.querySelectorAll<HTMLElement>('.author-ink.anchor')];
		expect(marks.map((m) => m.textContent)).toEqual(['Tide', 'pools']);
		expect(marks[0]!.closest('.kp-line')).not.toBe(marks[1]!.closest('.kp-line'));
		expect(marks.every((m) => m.style.getPropertyValue('--author') === '#ac3973')).toBe(true);
		expect(h.shown()).toBe(LINKED);
	});

	it('maps every DOM point to the text offset it maps to unmarked, and back', () => {
		const plain = linked({ caret: 0 });
		const want = points(plain);
		editor?.destroy();
		host?.remove();
		const h = linked({ caret: 0, ink });
		expect(h.el.querySelectorAll('.anchor').length).toBe(2);
		expect(points(h)).toEqual(want);
		for (let p = 0; p <= LINKED.length; p++) {
			editor?.destroy();
			host?.remove();
			expect(linked({ caret: p, ink }).caret()).toBe(p);
		}
	});

	it('types through a mark into the source, and repaints when the ink changes, the selection kept', async () => {
		let color: string | null = null;
		const live = $state({ v: 0 });
		const h = linked({
			caret: LINKED.indexOf('Own') + 1,
			ink: (t) => {
				void live.v;
				return t === 'Own' ? color : null;
			}
		});
		expect(h.el.querySelector('.anchor')).toBeNull();
		color = '#3999ac';
		live.v++;
		await vi.waitFor(() => expect(h.el.querySelector('.anchor')?.textContent).toBe('Own'));
		expect(h.caret()).toBe(LINKED.indexOf('Own') + 1);
		h.select(2, 40);
		color = '#ac3939';
		live.v++;
		await vi.waitFor(() =>
			expect(h.el.querySelector<HTMLElement>('.anchor')?.style.getPropertyValue('--author')).toBe(
				'#ac3939'
			)
		);
		const sel = document.getSelection()!;
		expect([h.caret(), sel.toString().length]).toEqual([40, 38]);
		h.select(LINKED.indexOf('Own') + 1);
		h.type('w');
		expect(h.buffer()).toBe(LINKED.replace('Own', 'Owwn'));
		expect(h.el.querySelector('.anchor')).toBeNull();
	});
});

describe('undo', () => {
	it('walks the session’s own steps, typing grouped', () => {
		const h = mount(tail(4));
		h.type('abc');
		expect(h.shown()).toBe('tailabc para');
		h.key('z', { metaKey: true });
		expect(h.shown()).toBe('tail para');
		expect(h.caret()).toBe(4);
		h.key('z', { metaKey: true, shiftKey: true });
		expect(h.shown()).toBe('tailabc para');
		expect(h.caret()).toBe(7);
		h.input('historyUndo');
		expect(h.shown()).toBe('tail para');
	});

	it('keeps ⌘Z while typing it undid waits for its redo', () => {
		const h = mount(tail(4));
		h.type('abc');
		h.key('z', { metaKey: true });
		h.key('z', { metaKey: true });
		expect(h.shown()).toBe('tail para');
		expect(h.intents).toEqual([]);
	});

	it('keeps ⌘⇧Z after new typing, and Ctrl-Z to itself', () => {
		const h = mount(tail(4));
		h.type('abc');
		h.key('z', { metaKey: true, shiftKey: true });
		h.key('z', { ctrlKey: true });
		h.key('z', { ctrlKey: true });
		expect(h.shown()).toBe('tail para');
		expect(h.intents).toEqual([]);
	});

	it('hands ⌘⇧Z and the Edit menu on with nothing to walk', () => {
		const h = mount(tail(4));
		h.key('z', { metaKey: true, shiftKey: true });
		h.input('historyUndo');
		expect(h.intents).toMatchObject([
			{ kind: 'history', dir: 'redo' },
			{ kind: 'history', dir: 'undo' }
		]);
	});
});

describe('formatting', () => {
	const meta = { metaKey: true };

	it('⌘B wraps the selection and keeps it selected, and undo takes it back', () => {
		const h = mount({ ...PARA, caret: 0 });
		h.select(4, 9);
		expect(h.key('b', meta).defaultPrevented).toBe(true);
		expect(h.buffer().slice(0, 19)).toBe('the **quick** brown');
		expect(document.getSelection()?.toString()).toBe('quick');
		expect(editor!.formats()).toEqual({ marks: ['strong'], kind: 'p' });
		h.key('z', meta);
		expect(h.buffer()).toBe(DOC);
	});

	it('a delimiter typed over a selection wraps it, twice for strong', () => {
		const h = mount({ ...PARA, caret: 0 });
		h.select(4, 9);
		h.type('*');
		h.type('*');
		expect(h.buffer().slice(0, 19)).toBe('the **quick** brown');
		expect(document.getSelection()?.toString()).toBe('quick');
	});

	it('⌘I starts italics in a paragraph just emptied', () => {
		const h = mount(tail(0));
		h.select(0, 9);
		h.input('deleteContentBackward');
		h.key('i', meta);
		h.type('fast');
		h.key('i', meta);
		h.type(' now');
		expect(h.buffer().endsWith('\n\n_fast_ now')).toBe(true);
	});

	it('a block kind is an intent', () => {
		const h = mount({ ...PARA, caret: 4 });
		h.key('8', { ...meta, shiftKey: true, code: 'Digit8' });
		expect(h.intents).toEqual([{ kind: 'block', to: 'ul', at: 4 }]);
	});
});

describe('the web link command', () => {
	const linked = () => {
		const h = mount({ ...PARA, caret: 0 });
		h.select(4, 9);
		editor!.format('extlink');
		return h;
	};

	it('links the selection, and Enter leaves the link without splitting the block', () => {
		const h = linked();
		expect(h.buffer().startsWith('the [quick](https://) brown')).toBe(true);
		h.type('ex.com');
		h.key('Enter');
		h.type('!');
		expect(h.buffer().startsWith('the [quick](https://ex.com)! brown')).toBe(true);
		expect(h.intents).toEqual([]);
	});

	it('leaves the link on the line break of a soft keyboard too', () => {
		const h = linked();
		h.type('ex.com');
		h.key('Unidentified', { keyCode: 229 });
		h.input('insertLineBreak');
		h.type('!');
		expect(h.buffer().startsWith('the [quick](https://ex.com)! brown')).toBe(true);
		expect(h.intents).toEqual([]);
	});

	it('steps over the closing bracket typed by hand', () => {
		const h = linked();
		h.type('ex.com)!');
		expect(h.buffer().startsWith('the [quick](https://ex.com)! brown')).toBe(true);
	});

	it('fills the address from a pasted URL', () => {
		const h = linked();
		const data = new DataTransfer();
		data.setData('text/plain', 'https://ex.com/a');
		h.el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }));
		expect(h.buffer().startsWith('the [quick](https://ex.com/a) brown')).toBe(true);
	});

	it('knows the link after typing before it', () => {
		const h = linked();
		h.type('ex.com');
		h.select(0, 0);
		h.type('see ');
		const end = 'see the [quick](https://ex.com'.length;
		h.select(end, end);
		h.key('Enter');
		h.type('!');
		expect(h.buffer().startsWith('see the [quick](https://ex.com)! brown')).toBe(true);
		expect(h.intents).toEqual([]);
	});

	it('knows the link again after undo and redo', () => {
		const h = linked();
		h.key('z', { metaKey: true });
		expect(h.buffer()).not.toContain('](');
		h.key('z', { metaKey: true, shiftKey: true });
		expect(h.buffer()).toContain('](https://)');
		h.key('Escape');
		expect(h.buffer()).toBe(DOC);
		expect(h.exits).toEqual([]);
	});

	it('forgets the link that Esc took back', () => {
		const h = mount({ doc: '(see )', from: 0, to: 6, caret: 5 });
		editor!.format('extlink');
		expect(h.buffer()).toBe('(see [](https://))');
		h.key('Escape');
		h.type('[x](https://a.b)');
		expect(h.buffer()).toBe('(see [x](https://a.b))');
	});

	it('Esc takes an empty link back, and the next Esc ends the session', () => {
		const h = linked();
		h.key('Escape');
		expect(h.buffer()).toBe(DOC);
		expect(h.exits).toEqual([]);
		h.key('Escape');
		expect(h.exits).toEqual([DOC]);
	});
});

describe('intents', () => {
	it("Enter is an intent at the caret and doesn't write a newline", () => {
		const h = mount({ ...PARA, caret: 9 });
		h.input('insertParagraph');
		expect(h.intents).toEqual([{ kind: 'enter', at: 9 }]);
		expect(h.buffer()).toBe(DOC);
	});

	it('a pressed Enter is the intent, and a pressed Shift+Enter the newline', async () => {
		const h = mount({ ...PARA, caret: 9 });
		await userEvent.keyboard('{Enter}');
		expect(h.intents).toEqual([{ kind: 'enter', at: 9 }]);
		expect(h.buffer()).toBe(DOC);
		await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
		expect(h.intents).toHaveLength(1);
		expect(h.buffer()).toBe(TEXT.slice(0, 9) + '\n' + DOC.slice(9));
	});

	it('a line break with no Shift+Enter before it is the intent, as a soft keyboard sends it', () => {
		const h = mount({ ...PARA, caret: 9 });
		h.key('Unidentified', { keyCode: 229 });
		h.input('insertLineBreak');
		expect(h.intents).toEqual([{ kind: 'enter', at: 9 }]);
		expect(h.buffer()).toBe(DOC);
	});

	it('Enter in a quote typed as source is a newline', () => {
		const doc = '> one two';
		const h = mount({ doc, from: 0, to: doc.length, caret: 5 });
		expect(h.key('Enter').defaultPrevented).toBe(false);
		h.input('insertParagraph');
		expect(h.intents).toEqual([]);
		expect(h.buffer()).toBe('> one\n two');
	});

	it('Enter over a selection deletes it first', () => {
		const h = mount({ ...PARA, caret: 0 });
		h.select(4, 9);
		h.input('insertParagraph');
		expect(h.intents).toEqual([{ kind: 'enter', at: 4 }]);
		expect(h.buffer()).toBe(TEXT.slice(0, 4) + TEXT.slice(9) + DOC.slice(TEXT.length));
	});

	it('Backspace at the start, and the arrows at the edges', () => {
		const h = mount({ ...PARA, caret: 0 });
		expect(h.key('Backspace').defaultPrevented).toBe(true);
		expect(h.intents.at(-1)).toEqual({ kind: 'backspace' });
		expect(h.key('ArrowLeft').defaultPrevented).toBe(true);
		expect(h.intents.at(-1)?.kind).toBe('leave');
		expect(h.key('ArrowUp').defaultPrevented).toBe(true);
		expect(h.intents.at(-1)).toMatchObject({ kind: 'leave', dir: 'up' });
		expect(h.key('ArrowDown').defaultPrevented).toBe(false);
		h.select(TEXT.length);
		expect(h.key('ArrowRight').defaultPrevented).toBe(true);
		expect(h.intents.at(-1)).toMatchObject({ kind: 'leave', dir: 'right' });
		expect(h.key('ArrowDown').defaultPrevented).toBe(true);
		expect(h.intents.at(-1)).toMatchObject({ kind: 'leave', dir: 'down' });
		expect(h.key('ArrowUp').defaultPrevented).toBe(false);
		expect(h.key('Backspace').defaultPrevented).toBe(false);
		expect(h.intents.length).toBe(5);
	});

	it('Home and End go to the row’s ends, and Shift extends the selection to them', () => {
		const h = mount({ ...PARA, caret: 5 });
		const first = h.lines()[0]!.length;
		const second = h.lines()[1]!.length;
		expect(h.key('End').defaultPrevented).toBe(true);
		expect(h.caret()).toBe(first);
		h.key('Home');
		expect(h.caret()).toBe(0);
		h.select(first + 3);
		h.key('Home');
		expect(h.caret()).toBe(first + 1);
		h.key('End', { shiftKey: true });
		expect(document.getSelection()?.isCollapsed).toBe(false);
		h.input('insertText', 'Q');
		expect(h.shown()).toBe(TEXT.slice(0, first + 1) + 'Q' + TEXT.slice(first + 1 + second));
		expect(h.intents.length).toBe(0);
	});

	it('carry the body as typed, and Esc exits with it', () => {
		const h = mount(tail(9));
		h.type('!');
		h.key('ArrowRight');
		expect(h.intents[0]).toMatchObject({ kind: 'leave', dir: 'right' });
		h.key('Escape');
		expect(h.exits).toEqual([DOC + '!']);
	});
});

describe('the title popup', () => {
	const note = (title: string): Note => ({
		id: title,
		title,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	});
	const NOTES = [note('another quick one'), note('quick note')];
	const card = (h: Harness) => h.el.querySelector<HTMLElement>('.link-complete');
	const selected = (h: Harness) => card(h)?.querySelector('[aria-selected]')?.textContent;

	it('opens on [[ and a letter, walks with the arrows, and Enter closes the pair', () => {
		const h = mount({ ...tail(9), completions: { notes: () => NOTES, self: '' } });
		h.type(' [[');
		expect(card(h)).toBeNull();
		h.type('qu');
		expect(card(h)).not.toBeNull();
		expect(card(h)!.contentEditable).toBe('false');
		expect(selected(h)).toContain('quick note');
		expect(h.key('ArrowDown').defaultPrevented).toBe(true);
		expect(selected(h)).toContain('another quick one');
		h.key('k', { ctrlKey: true });
		expect(selected(h)).toContain('quick note');
		expect(h.key('Enter').defaultPrevented).toBe(true);
		expect(h.shown()).toBe('tail para [[quick note]]');
		expect(card(h)).toBeNull();
		expect(h.caret()).toBe('tail para [[quick note]]'.length);
		expect(h.intents.length).toBe(0);
	});

	it('completes the title half of an aliased link, and Esc closes the card before the session', () => {
		const h = mount({ ...tail(9), completions: { notes: () => NOTES, self: '' } });
		h.type(' [[q|alias]]');
		h.select(13);
		h.type('u');
		expect(card(h)).not.toBeNull();
		expect(h.key('Escape').defaultPrevented).toBe(true);
		expect(card(h)).toBeNull();
		expect(h.exits.length).toBe(0);
		h.type('i');
		expect(card(h)).not.toBeNull();
		h.key('Tab');
		expect(h.shown()).toBe('tail para [[quick note|alias]]');
		h.key('Escape');
		expect(h.exits.length).toBe(1);
	});

	it('opens nothing inside a code span, and stays inside the host’s width', () => {
		const h = mount({ ...tail(9), completions: { notes: () => NOTES, self: '' } });
		h.type(' `code [[qu`');
		h.select('tail para `code [[qu'.length);
		h.type('i');
		expect(card(h)).toBeNull();
		h.select(h.shown().length);
		h.input('deleteContentBackward');
		h.type(' [[qu');
		const c = card(h)!;
		expect(c).not.toBeNull();
		expect(parseFloat(c.style.left) + c.offsetWidth).toBeLessThanOrEqual(h.el.clientWidth + 1);
	});

	it('only offers the typed title when it matches no note, and never for an item with no corpus', () => {
		const h = mount({ ...tail(9), completions: { notes: () => NOTES, self: '' } });
		h.type(' [[qu');
		expect(card(h)).not.toBeNull();
		h.type('zz');
		expect(card(h)!.querySelectorAll('[role="option"]').length).toBe(1);
		expect(selected(h)).toBe('quzznew');
		const bare = mount(tail(9));
		bare.type(' [[qu');
		expect(card(bare)).toBeNull();
	});
});

describe('on a synced doc', () => {
	let ydoc: Y.Doc;
	let collab: CollabTarget;

	function synced(opts: Partial<ParaEditorOpts> & Pick<ParaEditorOpts, 'from' | 'to'>) {
		ydoc = new Y.Doc();
		const text = ydoc.getText('content');
		text.insert(0, opts.doc ?? DOC);
		collab = { text, awareness: new Awareness(ydoc) };
		return mount({ collab, ...opts });
	}

	afterEach(() => ydoc?.destroy());

	it('types into the doc, at the paragraph’s place in it', () => {
		const h = synced(tail(4));
		h.type('X');
		expect(collab.text.toString()).toBe(
			DOC.slice(0, TAIL.from + 4) + 'X' + DOC.slice(TAIL.from + 4)
		);
		expect(h.buffer()).toBe(collab.text.toString());
	});

	it('follows a peer’s edit above, and shows one inside', () => {
		const h = synced(tail(4));
		collab.text.insert(0, 'new line\n');
		expect(h.ranges.at(-1)).toEqual([6, 6]);
		expect(h.shown()).toBe('tail para');
		h.type('X');
		expect(collab.text.toString().endsWith('tailX para')).toBe(true);
		collab.text.insert(collab.text.length, '!');
		expect(h.shown()).toBe('tailX para!');
		expect(h.caret()).toBe(5);
	});

	it('knows the link it made after a peer types before it', () => {
		const h = synced(tail(0));
		h.select(0, 4);
		editor!.format('extlink');
		collab.text.insert(TAIL.from, 'a ');
		h.key('Escape');
		expect(h.shown()).toBe('a tail para');
	});

	it('undoes its own typing and not a peer’s', () => {
		const h = synced(tail(4));
		h.type('X');
		collab.text.insert(0, 'Z');
		h.key('z', { metaKey: true });
		expect(collab.text.toString()).toBe('Z' + DOC);
		expect(h.shown()).toBe('tail para');
		expect(h.caret()).toBe(4);
		h.key('z', { metaKey: true, shiftKey: true });
		expect(h.shown()).toBe('tailX para');
	});

	it('hands every ⌘Z on when it types into the note’s history', () => {
		ydoc = new Y.Doc();
		const text = ydoc.getText('content');
		text.insert(0, DOC);
		collab = { text, awareness: new Awareness(ydoc), history: new Y.UndoManager(text) };
		const h = mount({ collab, ...tail(4) });
		const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
		h.type('X');
		h.key('z', { metaKey: true });
		h.key(mac ? 'z' : 'y', mac ? { metaKey: true, shiftKey: true } : { ctrlKey: true });
		expect(text.toString()).toBe(DOC.slice(0, TAIL.from + 4) + 'X' + DOC.slice(TAIL.from + 4));
		expect(h.intents).toMatchObject([
			{ kind: 'history', dir: 'undo' },
			{ kind: 'history', dir: 'redo' }
		]);
	});

	it('places a composition right after a peer moved the paragraph without changing it', () => {
		const h = synced(tail(4));
		collab.text.insert(0, 'NEW ');
		h.el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		const tn = h.el.querySelector('.kp-line')!.firstChild as Text;
		tn.insertData(4, 'あ');
		h.el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		expect(collab.text.toString()).toBe('NEW ' + DOC.slice(0, TAIL.from) + 'tailあ para');
		expect(h.shown()).toBe('tailあ para');
	});

	it('reports the paragraph’s line after a peer’s same-length change above it', () => {
		const h = synced(tail(4));
		collab.text.doc!.transact(() => {
			collab.text.delete(3, 1);
			collab.text.insert(3, '\n');
		});
		expect(h.ranges.at(-1)).toEqual([6, 6]);
	});

	it('reports the lines a peer added during a composition that changed nothing', () => {
		const h = synced(tail(4));
		h.el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		collab.text.insert(TAIL.from + 4, '\n');
		h.el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		expect(h.ranges.at(-1)).toEqual([5, 6]);
		expect(h.buffer().endsWith('tail\n para')).toBe(true);
		expect(h.shown()).toBe('tail\n para');
	});

	it('reads a composition back at the end of a line a newline ends', () => {
		const h = synced({ doc: WRAPPED, from: 0, to: WRAPPED.length, caret: 0 });
		h.el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		const tn = h.el.querySelector('.kp-line')!.firstChild as Text;
		tn.insertData(tn.length, 'あ');
		h.el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		const first = h.lines()[0]!.replace('あ', '');
		expect(collab.text.toString()).toBe(
			WRAPPED.slice(0, first.length) + 'あ' + WRAPPED.slice(first.length)
		);
	});

	it('keeps a peer’s edits made during a composition, and its own', () => {
		const h = synced(tail(4));
		h.el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		collab.text.insert(0, 'NEW ');
		collab.text.insert(TAIL.from + 4, 'Z');
		expect(h.shown()).toBe('tail para');
		const tn = h.el.querySelector('.kp-line')!.firstChild as Text;
		tn.insertData(4, 'あ');
		h.el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		expect(collab.text.toString()).toBe('NEW ' + DOC.slice(0, TAIL.from) + 'Ztailあ para');
		expect(h.shown()).toBe('Ztailあ para');
		expect(h.caret()).toBe(6);
		expect(h.buffer()).toBe(collab.text.toString());
	});

	it('draws a peer’s caret in the paragraph, and publishes its own', async () => {
		const h = synced(tail(4));
		const local = collab.awareness.getLocalState() as { cursor?: unknown } | null;
		expect(local?.cursor).toBeTruthy();
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
		const peer = new Awareness(other);
		const otext = other.getText('content');
		peer.setLocalStateField('user', { id: 'u2', name: 'pal', color: '#ac3973' });
		const at = (i: number) => {
			const rel = Y.createRelativePositionFromTypeIndex(otext, i);
			peer.setLocalStateField('cursor', { anchor: rel, head: rel });
			applyAwarenessUpdate(collab.awareness, encodeAwarenessUpdate(peer, [peer.clientID]), 'test');
		};
		at(TAIL.from + 2);
		const mark = h.el.querySelector<HTMLElement>('.peer-caret');
		expect(mark).not.toBeNull();
		expect(mark!.style.getPropertyValue('--peer')).toBe('#ac3973');
		await vi.waitFor(() =>
			expect(h.el.querySelector<HTMLElement>('.peer-flag')?.dataset.name).toBe('pal')
		);
		expect(h.el.textContent).not.toContain('pal');
		expect(h.el.querySelector('.peer-layer')?.getAttribute('aria-hidden')).toBe('true');
		h.type('X');
		expect(h.el.querySelector('.peer-caret')).not.toBeNull();
		at(0);
		expect(h.el.querySelector('.peer-caret')).toBeNull();
		peer.destroy();
		other.destroy();
	});
});
