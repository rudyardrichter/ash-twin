// Paragraphs here are laid out by layoutParagraph and rendered with the DOM
// structure that NotePane emits (p[data-kp] > span.kp-line).

import '$lib/styles/kp.css';

import { afterEach, describe, expect, it } from 'vitest';

import { makeHyphenator, type Hyphenator } from '$lib/kp/hyphen';
import { canvasMeasurer } from '$lib/kp/measure';
import { EN_US } from '$lib/kp/patterns-en';

import { installKpCopy, kpSelection } from './kp-copy';
import { layoutParagraph, type MeasureCtx } from './kp-layout';
import { parseInline, type Inline } from './md';

const base = canvasMeasurer('400 14.5px serif');
const m: MeasureCtx = {
	leaf: (_leaf, s) => base(s),
	space: () => base(' '),
	spaceStretch: base(' ') / 2,
	spaceShrink: base(' ') / 3
};

function renderToks(toks: Inline[], into: HTMLElement) {
	for (const t of toks) {
		if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del') {
			const el = document.createElement(t.kind === 'strong' ? 'strong' : t.kind);
			renderToks(t.children, el);
			into.appendChild(el);
		} else if (t.kind === 'code') {
			const el = document.createElement('code');
			el.textContent = t.text;
			into.appendChild(el);
		} else if (t.kind === 'fnref') {
			const sup = document.createElement('sup');
			const btn = document.createElement('button');
			btn.textContent = t.label;
			sup.appendChild(btn);
			into.appendChild(sup);
		} else if (t.kind === 'link') {
			const a = document.createElement('a');
			a.className = 'wikilink';
			a.href = `#${t.title}`;
			a.textContent = t.text ?? t.title;
			into.appendChild(a);
		} else if (t.kind === 'extlink') {
			const a = document.createElement('a');
			a.className = 'extlink';
			a.href = t.href;
			a.textContent = t.text;
			into.appendChild(a);
		} else {
			into.appendChild(document.createTextNode(t.text));
		}
	}
}

function addParagraph(
	body: HTMLElement,
	md: string,
	width = 160,
	hyphenate: Hyphenator | null = null
): HTMLElement {
	const lines = layoutParagraph(parseInline(md), width, m, { hyphenate })!;
	expect(lines.length).toBeGreaterThan(1);
	const p = document.createElement('p');
	p.setAttribute('data-kp', '');
	for (const line of lines) {
		const span = document.createElement('span');
		span.className = 'kp-line';
		if (line.hyphen) span.dataset.hyphen = line.hyphen;
		renderToks(line.toks, span);
		p.appendChild(span);
	}
	body.appendChild(p);
	return p;
}

function makeBody(): HTMLElement {
	const body = document.createElement('div');
	body.className = 'body';
	document.body.appendChild(body);
	return body;
}

/** Selects from character `a` to character `b` of the root's text, not
    counting the text of buttons. */
function selectChars(root: HTMLElement, a: number, b: number) {
	const texts: Text[] = [];
	const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
		if (!t.parentElement?.closest('button')) texts.push(t);
	}
	const locate = (n: number): [Text, number] => {
		let acc = 0;
		for (const t of texts) {
			if (n <= acc + t.data.length) return [t, n - acc];
			acc += t.data.length;
		}
		const last = texts.at(-1)!;
		return [last, last.data.length];
	};
	const range = document.createRange();
	range.setStart(...locate(a));
	range.setEnd(...locate(b));
	const sel = document.getSelection()!;
	sel.removeAllRanges();
	sel.addRange(range);
	return sel;
}

function fullText(root: HTMLElement): string {
	let s = '';
	const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
		if (!t.parentElement?.closest('button')) s += t.data;
	}
	return s;
}

afterEach(() => {
	document.getSelection()?.removeAllRanges();
	document.body.textContent = '';
});

describe('kpSelection', () => {
	it('joins lines with a space, not a newline', () => {
		const body = makeBody();
		const p = addParagraph(body, 'the quick brown fox jumps over the lazy dog again and again');
		const whole = fullText(p);
		const sel = selectChars(p, 0, whole.length);
		const text = kpSelection(body, sel)?.text;
		expect(text).toBe('the quick brown fox jumps over the lazy dog again and again');
		// the DOM has no spaces at line boundaries; kpSelection adds them
		expect(whole).not.toBe(text);
	});

	it('slices partial selections across a line boundary', () => {
		const body = makeBody();
		const p = addParagraph(body, 'alpha beta gamma delta epsilon zeta eta theta iota kappa');
		const firstLineLen = (p.querySelector('.kp-line') as HTMLElement).textContent!.length;
		const sel = selectChars(p, 6, firstLineLen + 4);
		const text = kpSelection(body, sel)!.text;
		expect(text).toBe(
			'alpha beta gamma delta epsilon zeta eta theta iota kappa'.slice(6, firstLineLen + 5)
		);
		expect(text).not.toContain('\n');
	});

	it('keeps real paragraph breaks between paragraphs', () => {
		const body = makeBody();
		addParagraph(body, 'first paragraph with several words to wrap around lines');
		addParagraph(body, 'second paragraph also has enough words to wrap');
		const sel = selectChars(body, 0, fullText(body).length);
		const text = kpSelection(body, sel)!.text;
		expect(text).toBe(
			'first paragraph with several words to wrap around lines\n\nsecond paragraph also has enough words to wrap'
		);
	});

	it('handles mixed selections: heading intact, paragraph lines still re-joined', () => {
		const body = makeBody();
		const h = document.createElement('h3');
		h.textContent = 'a heading';
		body.appendChild(h);
		addParagraph(body, 'a paragraph with plenty of words to wrap across lines');
		const sel = selectChars(body, 0, fullText(body).length);
		const text = kpSelection(body, sel)!.text;
		expect(text).toMatch(/^a heading\n+a paragraph with plenty of words to wrap across lines$/);
	});

	it('keeps the newline an edited paragraph marks, and drops the editor’s chrome', () => {
		const body = makeBody();
		addParagraph(body, 'a rendered paragraph with plenty of words to wrap across lines');
		const blk = document.createElement('div');
		blk.setAttribute('data-kp', '');
		for (const [text, nl] of [
			['first source line', true],
			['second source', false],
			['line wrapped', false]
		] as const) {
			const span = document.createElement('span');
			span.className = 'kp-line';
			if (nl) span.dataset.nl = '';
			span.textContent = text;
			blk.appendChild(span);
		}
		const card = document.createElement('div');
		card.className = 'link-complete';
		card.textContent = 'a title in the card';
		blk.appendChild(card);
		body.appendChild(blk);
		const sel = selectChars(body, 0, fullText(body).length);
		const text = kpSelection(body, sel)!.text;
		expect(text.endsWith('\n\nfirst source line\nsecond source line wrapped')).toBe(true);
		expect(text).not.toContain('card');
	});

	it('takes a selection that touches no KP paragraph, and marks its HTML', () => {
		const body = makeBody();
		const h = document.createElement('h3');
		h.textContent = 'heading only';
		body.appendChild(h);
		addParagraph(body, 'an untouched paragraph with plenty of words to wrap across lines');
		const range = document.createRange();
		range.selectNodeContents(h);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		expect(kpSelection(body, sel)).toEqual({
			text: 'heading only',
			html: '<div data-ashtwin>heading only</div>'
		});
	});

	it('keeps the line breaks and the indent of a part of one code block', () => {
		const body = makeBody();
		const pre = document.createElement('pre');
		const code = pre.appendChild(document.createElement('code'));
		code.textContent = 'if (x) {\n  return y;\n}';
		body.append(pre);
		const sel = document.getSelection()!;
		sel.setBaseAndExtent(code.firstChild!, 4, code.firstChild!, 19);
		expect(kpSelection(body, sel)).toEqual({
			text: 'x) {\n  return y',
			html: '<div data-ashtwin><pre>x) {\n  return y</pre></div>'
		});
	});

	it('returns null for a collapsed selection or one reaching outside the root', () => {
		const body = makeBody();
		const p = addParagraph(body, 'a paragraph with plenty of words to wrap across lines');
		const outside = document.createElement('p');
		outside.textContent = 'outside';
		document.body.append(outside);
		const sel = document.getSelection()!;
		sel.collapse(p.querySelector('.kp-line')!.firstChild, 1);
		expect(kpSelection(body, sel)).toBeNull();
		sel.setBaseAndExtent(p.querySelector('.kp-line')!.firstChild!, 0, outside.firstChild!, 3);
		expect(kpSelection(body, sel)).toBeNull();
	});

	it('keeps NBSP groups unbroken and intact through copy', () => {
		const body = makeBody();
		const p = addParagraph(body, 'the mass of the payload is 10\u00a0kg among other words here');
		for (const line of p.querySelectorAll('.kp-line')) {
			const t = line.textContent!;
			// the NBSP pair never straddles a line break
			expect(t.includes('10') === t.includes('\u00a0kg')).toBe(true);
		}
		const sel = selectChars(p, 0, fullText(p).length);
		expect(kpSelection(body, sel)!.text).toContain('10\u00a0kg');
	});

	it('rejoins a hyphenated word without a space and without the hyphen', () => {
		const body = makeBody();
		const src = 'typography is the art of arranging letters beautifully and legibly on a page';
		const p = addParagraph(body, src, 160, makeHyphenator(EN_US));
		expect(p.querySelectorAll("[data-hyphen='soft']").length).toBeGreaterThan(0);
		const sel = selectChars(p, 0, fullText(p).length);
		expect(kpSelection(body, sel)!.text).toBe(src);
	});

	it('reflects styled spans and links but not footnote buttons', () => {
		const body = makeBody();
		const p = addParagraph(
			body,
			'see [[A Note Worth Reading]] for **bold words** here[^1] and more text to wrap'
		);
		const sel = selectChars(p, 0, fullText(p).length);
		const { text, html } = kpSelection(body, sel)!;
		expect(text).toBe('see A Note Worth Reading for bold words here and more text to wrap');
		expect(html).toContain('<strong>');
		expect(html).not.toContain('<button');
		expect(html).not.toContain('kp-line');
	});

	it('copies a wikilink as a span and keeps a web link', () => {
		const body = makeBody();
		const p = addParagraph(
			body,
			'see [[A Note Worth Reading]] and [the docs](https://ex.com/a) for more text to wrap'
		);
		const sel = selectChars(p, 0, fullText(p).length);
		const doc = new DOMParser().parseFromString(kpSelection(body, sel)!.html, 'text/html');
		const anchors = [...doc.querySelectorAll('a')];
		expect(anchors.map((a) => a.getAttribute('href'))).toEqual(
			anchors.map(() => 'https://ex.com/a')
		);
		expect(anchors.map((a) => a.textContent).join(' ')).toBe('the docs');
		expect(doc.body.textContent).toContain('Reading');
		expect(body.querySelector('a.wikilink')!.getAttribute('href')).toBe('#A Note Worth Reading');
	});
});

/** The wrapper that ImageBlock renders, with no text of its own and its
    source line on `data-md`. */
function addImage(body: HTMLElement, md: string): HTMLElement {
	const div = document.createElement('div');
	div.dataset.md = md;
	div.appendChild(document.createElement('img'));
	body.appendChild(div);
	return div;
}

describe('images in a selection', () => {
	const REF = '![sweep](aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-642x402.png)';
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	it('degrades an image to its reference instead of dropping it', () => {
		const body = makeBody();
		const above = 'text above the image with enough words to wrap around';
		const below = 'text below the image with enough words to wrap around';
		addParagraph(body, above);
		addImage(body, REF);
		addParagraph(body, below);
		const range = document.createRange();
		range.selectNodeContents(body);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		const { text, html } = kpSelection(body, sel)!;
		expect(text).toMatch(new RegExp(`^${esc(above)}\\n+${esc(REF)}\\n+${esc(below)}$`));
		expect(html).not.toContain('<img');
	});

	// With justification off, no [data-kp] exists.
	it('takes over a selection holding no KP paragraph at all', () => {
		const body = makeBody();
		const p = document.createElement('p');
		p.textContent = 'plain unjustified prose';
		body.appendChild(p);
		addImage(body, REF);
		const range = document.createRange();
		range.selectNodeContents(body);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		expect(kpSelection(body, sel)!.text).toContain(REF);
	});

	// A run of pastes puts references on consecutive lines; joined on one line,
	// they parse as neither image.
	it('keeps two adjacent images on two lines', () => {
		const body = makeBody();
		const second = '![b](bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-100x100.png)';
		addImage(body, REF);
		addImage(body, second);
		const range = document.createRange();
		range.selectNodeContents(body);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		expect(kpSelection(body, sel)!.text).toBe(`${REF}\n${second}`);
	});

	// The phone draws a wikilink as a button, and stripButtons would take its
	// words with it.
	it('keeps a wikilink the phone drew as a button', () => {
		const body = makeBody();
		const p = document.createElement('p');
		p.append('See ');
		const link = document.createElement('button');
		link.className = 'link';
		link.textContent = 'Design Notes';
		p.append(link, ' for context.');
		body.appendChild(p);
		addImage(body, REF);
		const range = document.createRange();
		range.selectNodeContents(body);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		const { text, html } = kpSelection(body, sel)!;
		expect(text).toContain('See Design Notes for context.');
		expect(html).not.toContain('<button');
	});

	it('takes a selection touching neither', () => {
		const body = makeBody();
		const p = document.createElement('p');
		p.textContent = 'plain unjustified prose';
		body.appendChild(p);
		addImage(body, REF);
		const range = document.createRange();
		range.selectNodeContents(p);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		expect(kpSelection(body, sel)!.text).toBe('plain unjustified prose');
	});
});

describe('installKpCopy', () => {
	it('rewrites the clipboard and prevents the default copy', () => {
		const body = makeBody();
		const p = addParagraph(body, 'words that wrap onto multiple lines for the clipboard test');
		installKpCopy(body);
		selectChars(p, 0, fullText(p).length);
		const e = new ClipboardEvent('copy', {
			clipboardData: new DataTransfer(),
			cancelable: true,
			bubbles: true
		});
		p.dispatchEvent(e);
		expect(e.defaultPrevented).toBe(true);
		expect(e.clipboardData!.getData('text/plain')).toBe(
			'words that wrap onto multiple lines for the clipboard test'
		);
		const html = e.clipboardData!.getData('text/html');
		expect(html).toContain('words that wrap onto multiple lines');
		expect(html).not.toContain('kp-line');
	});

	it('rewrites a selection touching no KP paragraph too, with the mark', () => {
		const body = makeBody();
		const h = document.createElement('h3');
		h.textContent = 'heading text only';
		body.appendChild(h);
		addParagraph(body, 'a paragraph with plenty of words to wrap across lines');
		installKpCopy(body);
		const range = document.createRange();
		range.selectNodeContents(h);
		const sel = document.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		expect(sel.isCollapsed).toBe(false);
		const e = new ClipboardEvent('copy', {
			clipboardData: new DataTransfer(),
			cancelable: true,
			bubbles: true
		});
		h.dispatchEvent(e);
		expect(e.defaultPrevented).toBe(true);
		expect(e.clipboardData!.getData('text/plain')).toBe('heading text only');
		expect(e.clipboardData!.getData('text/html')).toBe('<div data-ashtwin>heading text only</div>');
	});
});

interface Item {
	text: string;
	/** The reader's label of an ordered item, as `1.` or `b.`. */
	label?: string;
	todo?: boolean;
	kids?: Item[];
}

/** A list as NotePane draws it, or as the phone's Md.svelte does. Both put
    whitespace between the number and the text. */
function addList(into: HTMLElement, items: Item[], phone = false): HTMLElement {
	const ul = document.createElement('ul');
	for (const it of items) {
		const li = document.createElement('li');
		li.classList.toggle('ord', it.label !== undefined);
		li.classList.toggle('todo', it.todo !== undefined);
		if (it.label !== undefined) {
			const mark = document.createElement('span');
			mark.className = 'ordmark';
			mark.textContent = it.label;
			li.append(mark, ' ');
		}
		const row = document.createElement(phone ? 'div' : 'span');
		row.className = phone ? 'row' : 'lt';
		if (it.todo !== undefined) {
			const box = document.createElement(phone ? 'button' : 'span');
			box.className = 'cb';
			box.classList.toggle('checked', it.todo);
			row.append(box);
		}
		const text = document.createElement('span');
		text.className = phone ? 'text' : 'ltx';
		text.textContent = it.text;
		row.append(text);
		li.append(row);
		if (it.kids) addList(li, it.kids, phone);
		ul.append(li);
	}
	into.append(ul);
	return ul;
}

/** Selects from `a` chars into the text of item `from` to `b` chars into the text of item `to`. */
function selectItems(root: HTMLElement, from: number, a: number, to: number, b: number) {
	const texts = [...root.querySelectorAll('.ltx, .text')].map((t) => t.firstChild as Text);
	const sel = document.getSelection()!;
	sel.setBaseAndExtent(texts[from]!, a, texts[to]!, b);
	return sel;
}

describe('list markers in the copied text', () => {
	it('starts each bullet with a dash, and leaves them out of the HTML', () => {
		const body = makeBody();
		addList(body, [{ text: 'one' }, { text: 'two' }]);
		const s = kpSelection(body, selectItems(body, 0, 0, 1, 3))!;
		expect(s.text).toBe('- one\n- two');
		expect(s.html).not.toContain('- ');
	});

	it('indents from the shallowest item in the selection', () => {
		const body = makeBody();
		addList(body, [{ text: 'a', kids: [{ text: 'b', kids: [{ text: 'c' }] }] }]);
		expect(kpSelection(body, selectItems(body, 1, 0, 2, 1))!.text).toBe('- b\n  - c');
	});

	it('marks the item a selection starts in when it reaches into its nested items', () => {
		const body = makeBody();
		addList(body, [{ text: 'ab', kids: [{ text: 'c' }] }]);
		expect(kpSelection(body, selectItems(body, 0, 1, 1, 1))!.text).toBe('- b\n  - c');
	});

	it("doesn't give a marker to an item above the one a selection starts in", () => {
		const body = makeBody();
		addList(body, [{ text: 'a', kids: [{ text: 'b' }] }, { text: 'c' }]);
		expect(kpSelection(body, selectItems(body, 1, 0, 2, 1))!.text).toBe('  - b\n- c');
	});

	it('writes an ordered item’s number once, whether or not the selection has it', () => {
		const body = makeBody();
		addList(body, [
			{ text: 'x', label: '1.' },
			{ text: 'y', label: '2.' }
		]);
		expect(kpSelection(body, selectItems(body, 0, 0, 1, 1))!.text).toBe('1. x\n2. y');
		const sel = document.getSelection()!;
		const label = body.querySelector('.ordmark')!.firstChild!;
		sel.setBaseAndExtent(label, 0, body.querySelectorAll('.ltx')[1]!.firstChild!, 1);
		expect(kpSelection(body, sel)!.text).toBe('1. x\n2. y');
	});

	it('numbers a single item selected from its number', () => {
		const body = makeBody();
		addList(body, [{ text: 'x', label: '3.' }]);
		const sel = document.getSelection()!;
		sel.setBaseAndExtent(
			body.querySelector('.ordmark')!.firstChild!,
			0,
			body.querySelector('.ltx')!.firstChild!,
			1
		);
		expect(kpSelection(body, sel)!.text).toBe('3. x');
	});

	it('writes a to-do’s box with its state', () => {
		const body = makeBody();
		addList(body, [
			{ text: 'done', todo: true },
			{ text: 'open', todo: false }
		]);
		expect(kpSelection(body, selectItems(body, 0, 0, 1, 4))!.text).toBe('- [x] done\n- [ ] open');
	});

	it("doesn't add a marker to a selection inside one item", () => {
		const body = makeBody();
		addList(body, [{ text: 'one' }]);
		expect(kpSelection(body, selectItems(body, 0, 1, 0, 2))!.text).toBe('n');
	});

	it('keeps the blank line between a paragraph and a list', () => {
		const body = makeBody();
		const p = document.createElement('p');
		p.textContent = 'Para.';
		body.append(p);
		addList(body, [{ text: 'item' }]);
		const sel = document.getSelection()!;
		sel.setBaseAndExtent(p.firstChild!, 0, body.querySelector('.ltx')!.firstChild!, 4);
		expect(kpSelection(body, sel)!.text).toBe('Para.\n\n- item');
	});

	it('reads the markers of the phone’s list', () => {
		const body = makeBody();
		addList(
			body,
			[
				{ text: 'x', label: '1.', kids: [{ text: 'y', label: 'a.' }] },
				{ text: 'done', todo: true }
			],
			true
		);
		const s = kpSelection(body, selectItems(body, 0, 0, 2, 4))!;
		expect(s.text).toBe('1. x\n  a. y\n- [x] done');
		expect(s.html).not.toContain('<button');
	});
});
