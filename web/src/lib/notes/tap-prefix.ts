// Shared by the phone's read view and the desktop's reader, whose block DOM
// only differs in what is chrome.

import { drawnOffset, lineSpan, segments, segmentsText, sourceEnd, sourceStart } from './segments';

/** Standard and WebKit spellings; null where neither exists (jsdom). */
export function caretAt(x: number, y: number): { node: Node; offset: number } | null {
	const doc = document as Document & {
		caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
		caretRangeFromPoint?: (x: number, y: number) => Range | null;
	};
	if (doc.caretPositionFromPoint) {
		const p = doc.caretPositionFromPoint(x, y);
		return p ? { node: p.offsetNode, offset: p.offset } : null;
	}
	const r = doc.caretRangeFromPoint?.(x, y);
	return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

type Chrome = (n: HTMLElement) => boolean;

/** Whitespace-only nodes under an li, ul or div (the row and fndef divs)
    are template indentation, not drawn text. */
const structural = (t: Text) =>
	!t.data.trim() && ['LI', 'UL', 'DIV'].includes(t.parentElement?.tagName ?? '');

/** A null node is the space a KP line break consumed, or the newline a `<br>`
    stands for, which the DOM doesn't have as text. */
function* rendered(
	el: HTMLElement,
	chrome: Chrome
): Generator<{ node: Text | null; text: string }> {
	let any = false;
	function* walk(parent: HTMLElement): Generator<{ node: Text | null; text: string }> {
		for (const n of parent.childNodes) {
			if (n instanceof Text) {
				const text = structural(n) ? '' : n.data;
				any ||= text !== '';
				yield { node: n, text };
			} else if (n instanceof HTMLBRElement) {
				yield { node: null, text: ' ' };
			} else if (n instanceof HTMLElement && !chrome(n)) {
				// A word the breaker hyphenated continues on the next line, and the
				// source has no character between the two halves.
				if (
					n.classList.contains('kp-line') &&
					any &&
					!n.previousElementSibling?.hasAttribute('data-hyphen')
				)
					yield { node: null, text: ' ' };
				yield* walk(n);
			}
		}
	}
	yield* walk(el);
}

export function renderedPrefix(
	el: HTMLElement,
	target: Node,
	offset: number,
	chrome: Chrome
): string | undefined {
	let out = '';
	for (const { node, text } of rendered(el, chrome)) {
		if (node === target) return out + text.slice(0, offset);
		out += text;
	}
	return undefined;
}

/** All the text that `renderedPrefix` counts in the stop. */
export function drawnText(el: HTMLElement, chrome: Chrome): string {
	let out = '';
	for (const { text } of rendered(el, chrome)) out += text;
	return out;
}

/** Whether the justifier set the stop's text, which draws each run of
    spaces as one. */
export function isJustified(el: HTMLElement, chrome: Chrome): boolean {
	for (const n of el.children)
		if (
			n instanceof HTMLElement &&
			!chrome(n) &&
			(n.classList.contains('kp-line') || isJustified(n, chrome))
		)
			return true;
	return false;
}

/** The DOM point after drawn character `k - 1`. At a line break it's the
    end of the line that the break ends. */
function pointAt(
	el: HTMLElement,
	k: number,
	chrome: Chrome
): { node: Text; offset: number } | null {
	let o = 0;
	let last: { node: Text; offset: number } | null = null;
	for (const { node, text } of rendered(el, chrome)) {
		if (!node) {
			if (k <= o) return last;
		} else if (k < o + text.length) return { node, offset: k - o };
		else if (text) last = { node, offset: text.length };
		o += text.length;
	}
	return last;
}

/** The DOM point of body offset `pos` in the stop that draws the source
    lines at `span` (`lineSpan`), or null when `pos` is outside them or on
    a code block's opening fence. */
export function renderedPoint(
	el: HTMLElement,
	body: string,
	span: readonly [number, number],
	pos: number,
	chrome: Chrome
): { node: Text; offset: number } | null {
	const fence = body.startsWith('```', span[0]) ? body.indexOf('\n', span[0]) : -1;
	const start = fence === -1 || fence > span[1] ? span[0] : fence + 1;
	if (pos < start || pos > span[1]) return null;
	const segs = segments(body, span, isJustified(el, chrome));
	return pointAt(el, drawnOffset(segs, pos), chrome);
}

export interface DrawnStop {
	el: HTMLElement;
	line: number;
	lend: number;
}

export type StopOf = (node: Node) => DrawnStop | null;

/** `exact` is false when the stop doesn't draw what its segments say,
    so the map is wrong for this stop. */
export function stopMap(stop: DrawnStop, body: string, chrome: Chrome) {
	const segs = segments(body, lineSpan(body, stop.line, stop.lend), isJustified(stop.el, chrome));
	const drawn = drawnText(stop.el, chrome).replace(/[^\S\u00a0]/g, ' ');
	return { segs, exact: drawn === segmentsText(body, segs) };
}

function draws(el: HTMLElement, chrome: Chrome): boolean {
	for (const { text } of rendered(el, chrome)) if (text) return true;
	return false;
}

function drawnIn(t: Text, stop: DrawnStop, chrome: Chrome): boolean {
	if (!t.data || structural(t)) return false;
	for (let e = t.parentElement; e !== stop.el; e = e.parentElement)
		if (!(e instanceof HTMLElement) || chrome(e)) return false;
	return true;
}

function contains(range: Range, el: Element): boolean {
	const r = document.createRange();
	r.selectNode(el);
	return (
		range.compareBoundaryPoints(Range.START_TO_START, r) <= 0 &&
		range.compareBoundaryPoints(Range.END_TO_END, r) >= 0
	);
}

function deepestLast(n: Node): Node {
	while (n.lastChild) n = n.lastChild;
	return n;
}

/** Walks from one end of `range` toward the other to the first drawn
    character inside it, and returns the point before it (forward) or after it
    (backward). Each stop on the way that the range contains whole and that
    draws nothing goes to `textless`. */
function walkToText(
	range: Range,
	forward: boolean,
	stopOf: StopOf,
	chrome: Chrome,
	textless: DrawnStop[]
): { node: Text; offset: number } | null {
	const root = range.commonAncestorContainer;
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
	const [c, o] = forward
		? [range.startContainer, range.startOffset]
		: [range.endContainer, range.endOffset];
	let n: Node | null;
	if (c instanceof CharacterData) n = c;
	else if (forward && o < c.childNodes.length) n = c.childNodes[o]!;
	else if (!forward && o > 0) n = deepestLast(c.childNodes[o - 1]!);
	else {
		walker.currentNode = forward ? deepestLast(c) : c;
		n = forward ? walker.nextNode() : walker.previousNode();
	}
	if (n) walker.currentNode = n;
	for (; n; n = forward ? walker.nextNode() : walker.previousNode()) {
		const stop = stopOf(n);
		if (n instanceof Text) {
			const at = n === c ? o : forward ? 0 : n.length;
			const char = forward ? at < n.length : at > 0;
			// the far end of the range can be inside this node
			const past = range.comparePoint(n, char ? at + (forward ? 1 : -1) : at) !== 0;
			if (past) return null;
			if (char && stop && drawnIn(n, stop, chrome)) return { node: n, offset: at };
		} else if (
			n instanceof HTMLElement &&
			stop?.el === n &&
			contains(range, n) &&
			!draws(n, chrome)
		)
			textless.push(stop);
	}
	return null;
}

/** Moves each end of `range` in to the nearest drawn text. `range` is null
    when it doesn't draw any text. `textless` lists the stops that draw
    nothing (an image, a rule) that the range contains whole and that are
    outside the moved range. */
export function textRange(
	range: Range,
	stopOf: StopOf,
	chrome: Chrome
): { range: Range | null; textless: DrawnStop[] } {
	const before: DrawnStop[] = [];
	const start = walkToText(range, true, stopOf, chrome, before);
	const after: DrawnStop[] = [];
	const end = start && walkToText(range, false, stopOf, chrome, after);
	if (!start || !end) return { range: null, textless: before };
	const r = document.createRange();
	r.setStart(start.node, start.offset);
	r.setEnd(end.node, end.offset);
	return { range: r, textless: [...before, ...after.reverse()] };
}

/** `from` and `to` are tight around the drawn text: no delimiter at an
    edge, and a footnote reference with an end inside is whole. */
export interface SelectedText {
	from: number;
	to: number;
	first: DrawnStop;
	last: DrawnStop;
	/** Both end stops draw what their segments say. */
	exact: boolean;
}

/** The body offsets around a selection's drawn text in one note, read from
    the two end stops' segments, and the textless stops that `textRange`
    reports. `body` is the body that the pane drew. `text` is null when the
    range doesn't draw any text. */
export function selectionSource(
	range: Range,
	body: string,
	stopOf: StopOf,
	chrome: Chrome
): { text: SelectedText | null; textless: DrawnStop[] } {
	const { range: r, textless } = textRange(range, stopOf, chrome);
	const first = r && stopOf(r.startContainer);
	const last = r && stopOf(r.endContainer);
	if (!r || !first || !last) return { text: null, textless };
	const at = (stop: DrawnStop, node: Node, offset: number) =>
		renderedPrefix(stop.el, node, offset, chrome)?.length ?? 0;
	const head = stopMap(first, body, chrome);
	const tail = last.el === first.el ? head : stopMap(last, body, chrome);
	const from = sourceStart(head.segs, at(first, r.startContainer, r.startOffset));
	const to = sourceEnd(tail.segs, at(last, r.endContainer, r.endOffset));
	if (from === null || to === null) return { text: null, textless };
	return { text: { from, to, first, last, exact: head.exact && tail.exact }, textless };
}
