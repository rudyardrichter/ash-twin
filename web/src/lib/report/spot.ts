// Only `wordsOf` and `labelOf` return text of a note. The user chooses whether
// to send the words, and the label is only drawn.

import { caretAt } from '$lib/notes/tap-prefix';

import { clip } from './clip';

const LINE = '.cm-line, [data-line], [contenteditable]';
const TEXT = 'p, h1, h2, h3, h4, h5, h6, li, td, th, pre, blockquote';
const UNITS = [
	'a, button, input, textarea, select, label, img, .cb',
	LINE,
	TEXT,
	'[role="button"], [role="menuitem"], [role="option"]'
].join(', ');
const EDITOR = '.cm-content, [contenteditable]';
/** A part that can show a recovery code. */
const SECRET = '[data-private]';

const PATH_STEPS = 10;
const WORDS_MAX = 500;
const LABEL_MAX = 32;

export interface TextSpot {
	noteLine: number | null;
	/** Among the lines that an open editor draws. */
	editorLine: number | null;
	column: number;
	length: number;
}

export interface Spot {
	path: string;
	box: [x: number, y: number, width: number, height: number];
	pointer: [x: number, y: number] | null;
	text: TextSpot | null;
}

export interface Point {
	x: number;
	y: number;
}

export function unitAt({ x, y }: Point): Element | null {
	const el = document.elementFromPoint(x, y);
	if (!el || el.contains(document.body)) return null;
	return el.closest(UNITS) ?? el.closest('svg') ?? el;
}

export const sameRect = (a: DOMRect | null, b: DOMRect | null) =>
	a?.x === b?.x && a?.y === b?.y && a?.width === b?.width && a?.height === b?.height;

const sameBox = (a: Element, b: Element) =>
	sameRect(a.getBoundingClientRect(), b.getBoundingClientRect());

export function wider(el: Element): Element | null {
	let up = el.parentElement;
	while (up && up !== document.body && (sameBox(up, el) || up.getClientRects().length === 0))
		up = up.parentElement;
	return up === document.body ? null : up;
}

function stepOf(el: Element): string {
	const id = /^[a-z][a-z-]*$/.test(el.id) ? `#${el.id}` : '';
	const classes = [...el.classList].filter((c) => !c.startsWith('svelte-')).map((c) => `.${c}`);
	const marks = ['role', 'type', 'data-line', 'data-note', 'data-tour'].flatMap((name) => {
		const value = el.getAttribute(name);
		return value === null ? [] : [`[${name}="${value}"]`];
	});
	const alike = [...(el.parentElement?.children ?? [])].filter((c) => c.tagName === el.tagName);
	const nth = alike.length > 1 ? `:nth-of-type(${alike.indexOf(el) + 1})` : '';
	return `${el.tagName.toLowerCase()}${id}${classes.join('')}${marks.join('')}${nth}`;
}

/** Leaves out each attribute that can contain a note's text, such as aria-label. */
export function pathOf(el: Element): string {
	const steps: string[] = [];
	for (let at: Element | null = el; at && at !== document.body; at = at.parentElement)
		if (steps.push(stepOf(at)) === PATH_STEPS) break;
	return steps.reverse().join(' > ');
}

type Caret = NonNullable<ReturnType<typeof caretAt>>;

const lineOf = (node: Node): Element | null =>
	(node instanceof Element ? node : node.parentElement)?.closest(LINE) ?? null;

export function textSpot({ node, offset }: Caret): TextSpot | null {
	if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
		return { noteLine: null, editorLine: null, column: offset, length: node.value.length };
	const line = lineOf(node);
	if (!line) return null;
	const before = document.createRange();
	before.setStart(line, 0);
	before.setEnd(node, offset);
	const block = line.closest('[data-line], [data-edit-line]');
	const source = block?.getAttribute('data-line') ?? block?.getAttribute('data-edit-line');
	return {
		noteLine: source == null ? null : Number(source),
		editorLine: line.matches('.cm-line')
			? [...(line.parentElement?.children ?? [])].indexOf(line)
			: null,
		column: before.toString().length,
		length: line.textContent?.length ?? 0
	};
}

export function wordAt(point: Point): DOMRect | null {
	const at = caretAt(point.x, point.y);
	if (!at || !(at.node instanceof Text) || !lineOf(at.node)) return null;
	const { data } = at.node;
	let from = at.offset;
	let to = at.offset;
	while (from > 0 && /\S/.test(data[from - 1]!)) from--;
	while (to < data.length && /\S/.test(data[to]!)) to++;
	const word = document.createRange();
	word.setStart(at.node, from);
	word.setEnd(at.node, to);
	const { x, y } = point;
	const under = (r: DOMRect) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
	return [...word.getClientRects()].find(under) ?? null;
}

/** `point` is null for a spot that the keyboard chose. */
export function spotOf(el: Element, point: Point | null): Spot {
	const r = el.getBoundingClientRect();
	const caret = point && caretAt(point.x, point.y);
	const inside = caret && el.contains(caret.node);
	return {
		path: pathOf(el),
		box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
		pointer: point && [Math.round(point.x), Math.round(point.y)],
		text: inside ? textSpot(caret) : null
	};
}

export interface EditorState {
	path: string;
	from: TextSpot | null;
	to: TextSpot | null;
}

export function editorState(): EditorState | null {
	const field = document.activeElement;
	if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
		const at = (offset: number | null) =>
			offset === null ? null : textSpot({ node: field, offset });
		return {
			path: pathOf(field),
			from: at(field.selectionStart),
			to: at(field.selectionEnd)
		};
	}
	if (!field?.matches(EDITOR)) return null;
	const sel = document.getSelection();
	const at = (node: Node | null | undefined, offset: number | undefined) =>
		node && offset !== undefined ? textSpot({ node, offset }) : null;
	return {
		path: pathOf(field),
		from: at(sel?.anchorNode, sel?.anchorOffset),
		to: at(sel?.focusNode, sel?.focusOffset)
	};
}

/** Leaves out hidden text, such as the probe that measures a paragraph. */
const drawnText = (el: Element) => (el instanceof HTMLElement ? el.innerText : '');

const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

/** An input's value can be a recovery code. */
export function wordsOf(el: Element): string | null {
	const secret = el.closest(`${SECRET}, input`) ?? el.querySelector(SECRET);
	if (secret) return null;
	const text = el instanceof HTMLTextAreaElement ? el.value : drawnText(el);
	return clip(clean(text || el.getAttribute('aria-label') || ''), WORDS_MAX) || null;
}

function kindOf(el: Element): string {
	if (el.matches('button, [role="button"], [role="menuitem"]')) return 'button';
	if (el.matches('a')) return 'link';
	if (el.matches('img')) return 'picture';
	if (el.matches('.cm-line, [data-line]')) return 'line';
	if (el.matches(`${EDITOR}, ${TEXT}`)) return 'text';
	if (el.matches('input, textarea')) return 'field';
	return 'area';
}

export function labelOf(el: Element): string {
	const said = el.matches(EDITOR) ? null : el.getAttribute('aria-label');
	const name = clean((said ?? drawnText(el)).slice(0, 200));
	const short = name.length > LABEL_MAX ? `${name.slice(0, LABEL_MAX - 1).trimEnd()}…` : name;
	return short ? `${kindOf(el)} “${short}”` : kindOf(el);
}
