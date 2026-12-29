import { recordError } from '$lib/report/errors';
import { tick } from 'svelte';

import { lineCol, lineEnd, lineStart } from '$lib/notes/edit';
import { lineSpan } from '$lib/notes/segments';
import { renderedPoint, selectionSource, type DrawnStop, type StopOf } from '$lib/notes/tap-prefix';

import type { NotePaneState } from './state.svelte';

/** Descendants of a stop that don't draw any source. */
export const chrome = (n: HTMLElement) =>
	n.classList.contains('cb') || n.classList.contains('fnlabel');

export interface DrawnNote {
	host: HTMLElement;
	body: () => string;
	stopOf: StopOf;
	stopAt: (line: number) => DrawnStop | null;
}

const drawn = new WeakMap<NotePaneState, DrawnNote>();

export function drawNote(pane: NotePaneState, view: DrawnNote): () => void {
	drawn.set(pane, view);
	return () => {
		if (drawn.get(pane) === view) drawn.delete(pane);
	};
}

/** `from` and `to` are tight source offsets into `body`, the body that the
    pane drew. */
export interface EditableSelection {
	pane: NotePaneState;
	body: string;
	from: number;
	to: number;
	/** Whether both end stops' source maps match the text they draw. */
	exact: boolean;
}

const inBody = (host: HTMLElement, n: Node) => {
	const el = n instanceof Element ? n : n.parentElement;
	return !!el && host.contains(el) && !el.closest('.tagrow, .backlinks, .colophon, .kp-probe');
};

const inTable = (s: DrawnStop) => s.el.classList.contains('tablewrap');

/** The browser's selection when both of its ends are in `pane`'s drawn body
    and neither is in a table, else null. */
export function editableSelection(pane: NotePaneState): EditableSelection | null {
	const sel = document.getSelection();
	const view = drawn.get(pane);
	if (!sel || sel.isCollapsed || !sel.rangeCount || !view) return null;
	const range = sel.getRangeAt(0);
	if (!inBody(view.host, range.startContainer) || !inBody(view.host, range.endContainer))
		return null;
	const body = view.body();
	const { text, textless } = selectionSource(range, body, view.stopOf, chrome);
	if (text && (inTable(text.first) || inTable(text.last))) return null;
	let from = text?.from ?? Infinity;
	let to = text?.to ?? -1;
	for (const s of textless) {
		if (!text || s.line < text.first.line) from = Math.min(from, lineStart(body, s.line));
		if (!text || s.line > text.last.lend) to = Math.max(to, lineEnd(body, s.lend));
	}
	if (to < from) return null;
	return { pane, body, from, to, exact: text?.exact ?? true };
}

export function exactOrLog(sel: EditableSelection): boolean {
	if (!sel.exact) recordError('the drawn text of a selection end differs from its source map');
	return sel.exact;
}

/** Selects source offsets `anchor` to `focus` of the body that `pane` draws
    after the next render. */
export function selectSource(pane: NotePaneState, anchor: number, focus: number): Promise<void> {
	return tick().then(() => {
		const view = drawn.get(pane);
		if (!view) return;
		const body = view.body();
		const point = (pos: number, start: boolean) => {
			const stop = view.stopAt(lineCol(body, pos)[0]);
			if (!stop) return null;
			const lines = lineSpan(body, stop.line, stop.lend);
			const at = renderedPoint(stop.el, body, lines, pos, chrome);
			if (at) return at;
			const parent = stop.el.parentNode;
			if (!parent) return null;
			const i = Array.prototype.indexOf.call(parent.childNodes, stop.el) as number;
			return { node: parent, offset: start ? i : i + 1 };
		};
		const back = focus < anchor;
		const a = point(anchor, !back);
		const f = point(focus, back);
		if (a && f) document.getSelection()?.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
	});
}

export function selectNote(pane: NotePaneState): boolean {
	const stops = drawn.get(pane)?.host.querySelectorAll('[data-stop]') ?? [];
	const first = stops[0];
	const last = stops[stops.length - 1];
	if (!first || !last) return false;
	const r = document.createRange();
	r.setStart(first, 0);
	r.setEnd(last, last.childNodes.length);
	document.getSelection()?.removeAllRanges();
	document.getSelection()?.addRange(r);
	return true;
}
