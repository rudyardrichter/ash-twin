// On every change, the editor breaks the paragraph's source by Knuth-Plass
// and draws it as one block span per line, each with its own word spacing.
//
// Every line is a substring of the text, so a DOM point maps to a text offset
// by the lines before it and the characters each boundary hides. Edits go
// through beforeinput, so the browser never rewrites the lines itself. The
// exception is IME composition, which can't be canceled; the DOM is read
// back once it ends.

import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import {
	dropFiles,
	droppedFiles,
	insertImages,
	pastedImages,
	type PasteSink,
	type PasteTarget
} from '$lib/blobs/paste';
import { isEscChord, isSelectAllChord, undoDir } from '$lib/dom';
import {
	formatsOf,
	isKind,
	isLink,
	markSplice,
	splitsOnEnter,
	wrapTyped,
	type FormatCmd,
	type Splice
} from '$lib/notes/format';
import { Breaker, breakLines, RAGGED_ABOVE } from '$lib/kp/breaker';
import type { Hyphenator } from '$lib/kp/hyphen';
import { GLUE, INFINITE, ItemBuilder, PENALTY } from '$lib/kp/items';
import type { Measure } from '$lib/kp/measure';
import { copySource } from '$lib/notes/copy';
import { addInkSurface } from '$lib/notes/ink';
import { pairBackspace, pairTyped } from '$lib/notes/link-pair';
import {
	enterInLink,
	madeBy,
	type MadeLink,
	movedBy,
	pastedAt,
	takeBack,
	typedInLink,
	unlink
} from '$lib/notes/made-link';
import { measurerOf } from '$lib/notes/kp.svelte';
import { matchAt, startsBlock } from '$lib/notes/md';
import { jumpTo, moveDir } from '$lib/notes/move';
import { pastedText } from '$lib/notes/paste-html';
import { linkPaste, webLinkPaste } from '$lib/notes/paste-lines';
import { caretEl, indexOf, onSelfKnown, peersOf, type Peer } from '$lib/notes/presence';
import { diffSplice } from '$lib/notes/splice';
import { caretAt } from '$lib/notes/tap-prefix';

import { anchors, inked, type Ink } from './author-links';
import type { BlockEditorHandle, BlockIntent, LeaveDir, Opening } from './block-editor';
import type { CollabTarget } from './editor-core';
import { formatChord, isLinkChord } from './format';
import { watchInks } from './ink-watch.svelte';
import type { LinkSource } from './link-complete';
import { linkCompletion } from './para-complete';

export interface ParaEditorOpts extends Opening {
	/** The whole body. Unused on the collab arm, where the doc is the buffer. */
	doc: string;
	collab?: CollabTarget;
	/** `from` marks the paragraph's first line's start; `to` marks its last
	    line's end. */
	from: number;
	to: number;
	caret: number | { x: number; edge: 'top' | 'bottom' };
	/** Width of a string in the paragraph's face. */
	measure: Measure;
	/** Omit to only break at spaces. */
	hyphenate?: Hyphenator | null;
	/** The Line breaks setting; on when omitted. */
	breaks?: boolean;
	/** The Spellcheck setting; on when omitted. */
	spellcheck?: boolean;
	completions?: LinkSource;
	ink?: Ink;
	paste: PasteTarget;
	/** On Esc, or when the editor loses focus, with the whole body and the
	    caret in the paragraph's text. */
	onExit(body: string, at: number): void;
	/** The paragraph's first and last source lines, whenever either changes. */
	onRange(line: number, lend: number): void;
	onIntent(intent: BlockIntent, body: string): void;
}

/** Characters a line boundary hides: the space or newline broken at, or
    none after a hyphen or at the end. */
export type Hidden = 0 | 1;

export interface LineSpec {
	/** The source slice. It only contains a newline with line breaks off; draw
	    that newline as a space. */
	text: string;
	/** Extra px on each space (CSS word-spacing). */
	spacing: number;
	hidden: Hidden;
	/** The hidden character is a newline. */
	nl: boolean;
	hyphen: boolean;
}

/** Edits of one kind this close together are one step. */
const GROUP_MS = 500;
/** Typed characters after which a space ends the step. */
const WORD_STEP = 20;
/** Before a typed space at a paragraph's start: a list marker or a to-do box. */
const MARKER = /^(?:[-*+]|\d{1,9}[.)]|\[ ?\])$/;
/** TeX's \hyphenpenalty, the value the reader's layout uses. */
const HYPHEN_PENALTY = 50;

const isGap = (c: string | undefined) => c === ' ' || c === '\n';

/** Runs of source lines the reader joins. Joined with '\n', the units must
    equal `text`, because layoutText hides one newline between units. */
function softUnits(text: string): string[] {
	const lines = text.split('\n');
	const units: string[] = [];
	let run: string[] = [];
	const flush = () => {
		if (run.length) units.push(run.join('\n'));
		run = [];
	};
	lines.forEach((line, k) => {
		if (!line.trim() || startsBlock(line, lines[k + 1])) {
			flush();
			units.push(line);
			return;
		}
		run.push(line);
		if (line.endsWith('  ')) flush();
	});
	flush();
	return units;
}

/** Each character's face, an index into `measures`. Face 0 is the face of
    the `measure` that layoutText is given. */
export interface Faces {
	at: Uint8Array;
	measures: readonly Measure[];
}

export function layoutText(
	text: string,
	width: number,
	measure: Measure,
	breaker: Breaker,
	hyphenate: Hyphenator | null = null,
	breaks = true,
	faces: Faces | null = null
): LineSpec[] {
	const sp = measure(' ');
	const hyphenW = measure('-');
	/** Width of text[a, b), which has no gap in it. */
	const wide = (a: number, b: number) => {
		if (!faces) return measure(text.slice(a, b));
		let w = 0;
		for (let i = a; i < b;) {
			const f = faces.at[i]!;
			let j = i + 1;
			while (j < b && faces.at[j] === f) j++;
			w += faces.measures[f]!(text.slice(i, j));
			i = j;
		}
		return w;
	};
	const gap = (i: number) => (faces ? faces.measures[faces.at[i]!]!(' ') : sp);
	/** A break draws its hyphen in the base face, so only a word wholly in
	    that face can take one. */
	const plain = (a: number, b: number) => {
		if (faces) for (let i = a; i < b; i++) if (faces.at[i]) return false;
		return true;
	};
	/** Read off the line's text, not the breaker's ratio; a run of spaces
	    broken inside leaves its extras at the head of the next line, and the
	    breaker discards them. */
	const slack = (a: number, b: number, w: number) => {
		let natural = 0;
		let spaces = 0;
		for (let i = a; i < b;) {
			if (isGap(text[i])) {
				natural += gap(i++);
				spaces++;
				continue;
			}
			const st = i;
			while (i < b && !isGap(text[i])) i++;
			natural += wide(st, i);
		}
		return spaces ? (w - natural) / spaces : 0;
	};
	const out: LineSpec[] = [];
	const parts = breaks ? text.split('\n') : softUnits(text);
	let base = 0;
	parts.forEach((part, pi) => {
		const nl = pi < parts.length - 1;
		const o = base;
		base += part.length + 1;
		if (!part) {
			out.push({ text: '', spacing: 0, hidden: nl ? 1 : 0, nl, hyphen: false });
			return;
		}
		const b = new ItemBuilder();
		// Spaces at the unit's end must not be breakpoints, or the breaker
		// sets an empty line before the next one.
		let end = part.length;
		while (end > 0 && isGap(part[end - 1])) end--;
		let i = 0;
		while (i < end) {
			if (isGap(part[i])) {
				b.glue(gap(o + i), sp / 2, sp / 3, 0, i);
				i++;
				continue;
			}
			const st = i;
			while (i < part.length && !isGap(part[i])) i++;
			const word = part.slice(st, i);
			// a cut before a non-breaking space would open the next line with
			// one, which `pre` renders as an indent
			const frags =
				hyphenate && !word.includes(' ') && plain(o + st, o + i) ? hyphenate(word) : [word];
			let at = st;
			frags.forEach((frag, f) => {
				if (f > 0) b.penalty(HYPHEN_PENALTY, hyphenW, true);
				b.box(wide(o + at, o + at + frag.length), 0, at, at + frag.length);
				at += frag.length;
			});
		}
		const items = b.finish().build();
		const lines = breakLines(items, { lineWidth: width, breaker });
		let from = 0;
		lines.forEach((line, li) => {
			const last = li === lines.length - 1;
			const e = line.end;
			let at = part.length;
			let hidden: Hidden = last && nl ? 1 : 0;
			let newline = last && nl;
			let hyphen = false;
			if (items.type[e] === GLUE) {
				at = items.start[e]!;
				hidden = 1;
				newline = part[at] === '\n';
			} else if (!last && items.type[e] === PENALTY && items.penalty[e]! > -INFINITE) {
				at = items.end[e - 1]!;
				hyphen = true;
			}
			const slice = part.slice(from, at);
			const each = last ? 0 : slack(o + from, o + at, width - (hyphen ? hyphenW : 0));
			from = at + (hyphen ? 0 : 1);
			out.push({
				text: slice,
				spacing: each > RAGGED_ABOVE * (sp / 2) ? 0 : each,
				hidden,
				nl: newline,
				hyphen
			});
		});
	});
	return out;
}

export interface Decor {
	from: number;
	to: number;
	tag: 'strong' | 'em' | 'del' | 'code' | 'span';
	cls?: string;
	ink?: string;
}

const BOLD = 1;
const ITALIC = 2;
const CODE = 4;
/** The tags that draw each face, indexed by its `BOLD`, `ITALIC` and `CODE` bits. */
const FACES = [[], ['strong'], ['em'], ['strong', 'em'], ['code']] as const;

/** The marks the reader draws in `text`, outer before inner, each with its
    delimiters, and each character's face. */
export function scanMarks(text: string, base: number, out: Decor[], face: Uint8Array) {
	let i = 0;
	while (i < text.length) {
		const m = matchAt(text, i);
		if (!m) {
			i++;
			continue;
		}
		const k = m.node.kind;
		const from = base + i;
		const to = base + m.end;
		if (k === 'strong' || k === 'em' || k === 'del' || k === 'code') {
			const d = k === 'em' || k === 'code' ? 1 : 2;
			const bit = k === 'strong' ? BOLD : k === 'em' ? ITALIC : k === 'code' ? CODE : 0;
			for (let j = from; bit && j < to; j++) face[j] = bit === CODE ? CODE : face[j]! | bit;
			out.push({ from, to, tag: k }, { from, to: from + d, tag: 'span', cls: 'kp-delim' });
			if (k !== 'code') scanMarks(text.slice(i + d, m.end - d), from + d, out, face);
			out.push({ from: to - d, to, tag: 'span', cls: 'kp-delim' });
		} else if (text[i] === '[') {
			// the block editor's parser reads `[[a]]` as a link `[a]` in brackets
			const inset = k === 'link' ? 1 : 0;
			out.push({ from: from + inset, to: to - inset, tag: 'span', cls: 'kp-link' });
			const url = k === 'extlink' ? text.indexOf('](', i) : -1;
			if (url >= 0 && url < m.end)
				out.push({ from: base + url + 2, to: to - 1, tag: 'span', cls: 'kp-url' });
		}
		i = m.end;
	}
}

/** A range that a break falls inside is drawn on each line it spans; one
    that crosses the end of the range it opened in is cut there. */
function drawLine(s: HTMLElement, line: string, start: number, decor: Decor[]) {
	const open: { node: HTMLElement; to: number }[] = [{ node: s, to: line.length }];
	let at = 0;
	const flush = (to: number) => {
		if (to > at) open.at(-1)!.node.append(line.slice(at, to));
		at = Math.max(at, to);
	};
	const close = () => {
		flush(open.at(-1)!.to);
		open.pop();
	};
	for (const d of decor) {
		const lo = Math.max(d.from - start, 0);
		const hi = Math.min(d.to - start, line.length);
		if (hi <= lo) continue;
		while (open.length > 1 && open.at(-1)!.to <= lo) close();
		flush(lo);
		const m = document.createElement(d.tag);
		if (d.cls) m.className = d.cls;
		if (d.ink) m.style.setProperty('--author', d.ink);
		open.at(-1)!.node.append(m);
		open.push({ node: m, to: Math.min(hi, open.at(-1)!.to) });
	}
	while (open.length > 1) close();
	flush(line.length);
}

const countNewlines = (s: string) => {
	let n = 0;
	for (let i = 0; i < s.length; i++) if (s[i] === '\n') n++;
	return n;
};

/** The character boundary before or after `p`, whole astral characters kept. */
function step(text: string, p: number, dir: -1 | 1): number {
	if (dir < 0) {
		if (p <= 0) return 0;
		const c = text.charCodeAt(p - 1);
		return c >= 0xdc00 && c <= 0xdfff && p >= 2 ? p - 2 : p - 1;
	}
	if (p >= text.length) return text.length;
	const c = text.charCodeAt(p);
	return c >= 0xd800 && c <= 0xdbff && p + 1 < text.length ? p + 2 : p + 1;
}

function wordBack(text: string, p: number): number {
	while (p > 0 && /\s/.test(text[p - 1]!)) p--;
	while (p > 0 && !/\s/.test(text[p - 1]!)) p--;
	return p;
}

function wordForward(text: string, p: number): number {
	while (p < text.length && /\s/.test(text[p]!)) p++;
	while (p < text.length && !/\s/.test(text[p]!)) p++;
	return p;
}

type YDelta = { retain?: number; insert?: string | object; delete?: number }[];

/** With `assoc` -1 the offset stays before an insert at the offset itself,
    and with 1 it moves past it. */
function mapPos(delta: YDelta, p: number, assoc: -1 | 1): number {
	let pos = 0;
	let np = p;
	for (const op of delta) {
		if (op.retain !== undefined) pos += op.retain;
		else if (op.insert !== undefined) {
			const len = typeof op.insert === 'string' ? op.insert.length : 1;
			if (pos < p || (assoc > 0 && pos === p)) np += len;
		} else if (op.delete !== undefined) {
			const end = pos + op.delete;
			np -= Math.max(0, Math.min(end, p) - pos);
			pos = end;
		}
	}
	return np;
}

const GROUPED = new Set(['insertText', 'deleteContentBackward', 'deleteContentForward']);

type PeerState = Peer['state'];

export function mountParaEditor(el: HTMLElement, opts: ParaEditorOpts): BlockEditorHandle {
	const { collab, measure } = opts;
	const ytext = collab?.text ?? null;
	const awareness: Awareness | null = collab?.awareness ?? null;
	const origin = {};
	const breaker = new Breaker();
	let from = opts.from;
	let to = opts.to;
	let text = (ytext ? ytext.toString() : opts.doc).slice(from, to);
	let made: MadeLink | null = null;
	let caret = 0;
	let gone = false;
	let composing = false;
	/** Where each painted line starts in the text, and what each hides. */
	let starts: number[] = [];
	let hides: number[] = [];
	/** The text as painted, the same length as `text`. */
	let shown = '';
	/** The paragraph's doc offset when the lines were painted, and every
	    peer delta since. The DOM's offsets are the painted text's, and the doc
	    can move on during a composition, which can't be redrawn. */
	let paintedFrom = from;
	let held: YDelta[] = [];
	let drawn = new Map<string, string | null>();

	const clamp = (p: number) => Math.max(0, Math.min(p, text.length));
	const body = () =>
		ytext ? ytext.toString() : opts.doc.slice(0, opts.from) + text + opts.doc.slice(opts.to);
	const width = () => Math.max(1, el.clientWidth - 0.5);
	const lines = () =>
		Array.from(el.children).filter((c): c is HTMLElement => c.classList.contains('kp-line'));

	let measures: Measure[] | null = null;
	function faceMeasures(): Measure[] {
		if (measures) return measures;
		const probe = document.createElement('span');
		const inner = FACES.slice(1).map((tags) => {
			let at: HTMLElement = probe;
			for (const tag of tags) at = at.appendChild(document.createElement(tag));
			return at;
		});
		el.append(probe);
		measures = [measure, ...inner.map(measurerOf)];
		probe.remove();
		return measures;
	}

	function paint() {
		const decor: Decor[] = [];
		const face = new Uint8Array(text.length);
		scanMarks(text, 0, decor, face);
		const faces = face.some(Boolean) ? { at: face, measures: faceMeasures() } : null;
		const specs = layoutText(
			text,
			width(),
			measure,
			breaker,
			opts.hyphenate ?? null,
			opts.breaks ?? true,
			faces
		);
		starts = [];
		hides = [];
		shown = '';
		drawn = new Map();
		if (opts.ink) {
			for (const a of inked(anchors(text), opts.ink, drawn))
				decor.push({ from: a.from, to: a.to, tag: 'span', cls: 'author-ink anchor', ink: a.color });
			decor.sort((a, b) => a.from - b.from || b.to - a.to);
		}
		let acc = 0;
		const spans = specs.map((l) => {
			const start = acc;
			starts.push(acc);
			hides.push(l.hidden);
			acc += l.text.length + l.hidden;
			const line = l.text.replace(/\n/g, ' ');
			shown += line + (l.hidden ? (l.nl ? '\n' : ' ') : '');
			const s = document.createElement('span');
			s.className = 'kp-line';
			if (l.nl) s.dataset.nl = '';
			if (l.hyphen) s.dataset.hyphen = 'soft';
			s.style.wordSpacing = `${l.spacing.toFixed(3)}px`;
			if (!line) s.append(document.createElement('br'));
			else drawLine(s, line, start, decor);
			return s;
		});
		el.replaceChildren(...spans);
		paintedFrom = from;
		held = [];
		drawPeers();
	}

	function offsetOf(node: Node, off: number): number {
		const ls = lines();
		if (node === el) {
			const i = Math.min(off, ls.length);
			return i < ls.length ? (starts[i] ?? 0) : text.length;
		}
		for (let i = 0; i < ls.length; i++) {
			const line = ls[i]!;
			if (line.contains(node)) {
				const r = document.createRange();
				r.setStart(line, 0);
				r.setEnd(node, off);
				return (starts[i] ?? 0) + r.toString().length;
			}
		}
		return text.length;
	}

	function ends(): [number, number] | null {
		const sel = document.getSelection();
		if (!sel?.anchorNode || !sel.focusNode || !el.contains(sel.anchorNode)) return null;
		return [offsetOf(sel.anchorNode, sel.anchorOffset), offsetOf(sel.focusNode, sel.focusOffset)];
	}

	function bounds(): [number, number] | null {
		const e = ends();
		return e && [Math.min(...e), Math.max(...e)];
	}

	/** A boundary offset maps to the end of the earlier line, where the hidden
	    character is. */
	function pointAt(p: number): { node: Node; off: number } {
		const ls = lines();
		for (let i = 0; i < ls.length; i++) {
			const line = ls[i]!;
			const start = starts[i] ?? 0;
			const len = line.textContent?.length ?? 0;
			if (p <= start + len || i === ls.length - 1) return within(line, p - start);
		}
		return { node: el, off: 0 };
	}

	function within(line: HTMLElement, p: number): { node: Node; off: number } {
		const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
		let left = Math.max(0, p);
		let last: Text | null = null;
		for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
			if (left <= n.length) return { node: n, off: left };
			left -= n.length;
			last = n;
		}
		return last ? { node: last, off: last.length } : { node: line, off: 0 };
	}

	const rowEl = (node: Node) =>
		node instanceof HTMLElement ? node : node.parentElement?.closest<HTMLElement>('.kp-line');

	const setCaret = (p: number) => select(p, p);

	function select(anchor: number, head: number) {
		caret = clamp(head);
		const a = pointAt(clamp(anchor));
		const z = pointAt(caret);
		document.getSelection()?.setBaseAndExtent(a.node, a.off, z.node, z.off);
		rowEl(z.node)?.scrollIntoView({ block: 'nearest' });
		publishCursor();
	}

	/** The ends of the painted row the focus is on. */
	function rowBounds(): [number, number] {
		const row = Math.max(0, rowOf());
		const start = starts[row] ?? 0;
		return [start, row + 1 < starts.length ? starts[row + 1]! - hides[row]! : text.length];
	}

	function readBack(): string {
		const ls = lines();
		if (!ls.length) return el.textContent ?? '';
		return ls
			.map((l, i) => {
				const t = l.textContent ?? '';
				if (i === ls.length - 1) return t;
				return t + (l.dataset.nl !== undefined ? '\n' : l.dataset.hyphen !== undefined ? '' : ' ');
			})
			.join('');
	}

	/** Index of the painted line the focus is on. */
	function rowOf(): number {
		const sel = document.getSelection();
		const n = sel?.focusNode;
		if (!n) return -1;
		const ls = lines();
		if (n === el) return Math.min(sel.focusOffset, ls.length - 1);
		return ls.findIndex((l) => l.contains(n));
	}

	function caretX(): number {
		const sel = document.getSelection();
		if (!sel?.rangeCount) return 0;
		const rect = sel.getRangeAt(0).getBoundingClientRect();
		if (rect.left || rect.width || rect.height) return rect.left;
		const row = rowOf();
		return lines()[row]?.getBoundingClientRect().left ?? 0;
	}

	function caretFromPoint(x: number, edge: 'top' | 'bottom'): number {
		const ls = lines();
		const line = edge === 'top' ? ls[0] : ls[ls.length - 1];
		if (!line) return 0;
		const r = line.getBoundingClientRect();
		const hit = caretAt(x, (r.top + r.bottom) / 2);
		if (hit && line.contains(hit.node)) return offsetOf(hit.node, hit.offset);
		return edge === 'top' ? 0 : text.length;
	}

	// Counting the first line reads the whole body, so it's only done after a
	// peer's edit or an undo, never per keystroke.
	let line = countNewlines(body().slice(0, from));
	let lineStale = false;
	let range: [number, number] = [-1, -1];
	function reportRange(report = true) {
		if (lineStale) {
			line = countNewlines(body().slice(0, from));
			lineStale = false;
		}
		const lend = line + countNewlines(text);
		if (line === range[0] && lend === range[1]) return;
		range = [line, lend];
		if (report) opts.onRange(line, lend);
	}
	reportRange(false);

	/** After a change that didn't go through `apply`. */
	function setText(next: string) {
		const { at, del, insert } = diffSplice(text, next);
		made = movedBy(made, at, at + del, insert);
		text = next;
	}

	/** Replace text[a, b) with `insert`, in the doc too on the collab arm. */
	function apply(a: number, b: number, insert: string) {
		if (ytext) {
			ytext.doc!.transact(() => {
				if (b > a) ytext.delete(from + a, b - a);
				if (insert) ytext.insert(from + a, insert);
			}, origin);
		}
		text = text.slice(0, a) + insert + text.slice(b);
		made = movedBy(made, a, b, insert);
		to += insert.length - (b - a);
		reportRange();
	}

	// Plain-arm undo. The browser's history is useless once every
	// keystroke rewrites the DOM.
	interface Snap {
		text: string;
		caret: number;
	}
	const undos: Snap[] = [];
	let redos: Snap[] = [];
	let lastKind = '';
	let lastAt = 0;
	let undoManager: Y.UndoManager | null = null;
	/** The caret before the current edit, restored by an undo of it. */
	let caretBefore = 0;

	function snapshot(kind: string) {
		const now = Date.now();
		const grouped = GROUPED.has(kind) && kind === lastKind && now - lastAt < GROUP_MS;
		lastKind = kind;
		lastAt = now;
		if (ytext) {
			caretBefore = bounds()?.[0] ?? caret;
			return;
		}
		if (!grouped || !undos.length) undos.push({ text, caret: bounds()?.[0] ?? caret });
		redos = [];
	}

	/** Characters typed since the step began. */
	let run = 0;

	function wordStep(typed: string) {
		if (lastKind !== 'insertText' || Date.now() - lastAt >= GROUP_MS) run = 0;
		if (typed === ' ' && run >= WORD_STEP) {
			(shared ?? undoManager)?.stopCapturing();
			lastKind = '';
			run = 0;
		}
		run += typed.length;
	}

	function undo() {
		lastKind = '';
		if (undoManager) {
			caretBefore = bounds()?.[0] ?? caret;
			undoManager.undo();
			return;
		}
		const s = undos.pop();
		if (!s) return;
		redos.push({ text, caret: bounds()?.[0] ?? caret });
		setText(s.text);
		reportRange();
		complete?.close();
		repaint(s.caret);
	}

	function redo() {
		lastKind = '';
		if (undoManager) {
			caretBefore = bounds()?.[0] ?? caret;
			undoManager.redo();
			return;
		}
		const s = redos.pop();
		if (!s) return;
		undos.push({ text, caret: bounds()?.[0] ?? caret });
		setText(s.text);
		reportRange();
		complete?.close();
		repaint(s.caret);
	}

	function history(dir: 'undo' | 'redo') {
		if (composing) return;
		const um = undoManager;
		// check redo too; handing the key on ends the session and loses the redo
		// of any undone typing
		const own = um ? um.canUndo() || um.canRedo() : undos.length + redos.length > 0;
		if (!shared && own) return dir === 'undo' ? undo() : redo();
		opts.onIntent({ kind: 'history', dir, at: bounds()?.[0] ?? caret }, body());
	}

	/** `typing` lets the title card open. */
	function repaint(p: number, typing = false) {
		paint();
		setCaret(p);
		complete?.refresh(typing);
	}

	function edit(a: number, b: number, insert: string, kind: string) {
		a = clamp(a);
		b = clamp(Math.max(a, b));
		if (a === b && !insert) return;
		snapshot(kind);
		apply(a, b, insert);
		repaint(a + insert.length, kind === 'insertText');
	}

	function splice(sp: Splice) {
		if (sp.from !== sp.to || sp.insert) {
			snapshot('format');
			apply(sp.from, sp.to, sp.insert);
			paint();
		}
		select(sp.anchor, sp.head);
		complete?.refresh(false);
	}

	/** One undo step of its own on the collab arms too, whose histories join
	    edits close in time. */
	function aside(sp: Splice) {
		(shared ?? undoManager)?.stopCapturing();
		splice(sp);
		(shared ?? undoManager)?.stopCapturing();
	}

	/** False when the command changes nothing. */
	function format(cmd: FormatCmd): boolean {
		const [a, b] = bounds() ?? [caret, caret];
		if (isKind(cmd)) {
			opts.onIntent({ kind: 'block', to: cmd, at: a }, body());
			return true;
		}
		const back = cmd === 'extlink' && a === b ? takeBack(text, a, made) : null;
		const sp = back ?? markSplice(text, a, b, cmd);
		if (!sp) return false;
		const link = cmd === 'extlink' ? madeBy(text, sp) : null;
		if (isLink(cmd)) aside(sp);
		else splice(sp);
		if (cmd === 'extlink') made = link;
		if (cmd === 'link') complete?.refresh(true);
		return true;
	}

	/** After a change the browser made itself. */
	function syncFromDom(kind: string) {
		const { at, del, insert } = diffSplice(shown, readBack());
		const now = (p: number, assoc: -1 | 1) =>
			held.reduce((q, d) => mapPos(d, q, assoc), paintedFrom + p) - from;
		const a = now(at, 1);
		const b = Math.max(a, now(at + del, -1));
		let c = now(bounds()?.[1] ?? caret, -1);
		if (ytext) setText(ytext.toString().slice(from, to));
		reportRange();
		if (del || insert) {
			snapshot(kind);
			apply(a, b, insert);
			c = a + insert.length;
		}
		repaint(c, true);
	}

	const complete = opts.completions
		? linkCompletion(el, {
				around: () => {
					const b = bounds();
					if (!b || b[0] !== b[1]) return null;
					const p = b[0];
					const start = text.lastIndexOf('\n', p - 1) + 1;
					const end = text.indexOf('\n', p);
					return {
						before: text.slice(start, p),
						after: text.slice(p, end < 0 ? text.length : end)
					};
				},
				replace: (back, drop, insert) => {
					const p = bounds()?.[0] ?? caret;
					edit(p - back, p + drop, insert, 'complete');
				},
				anchor: () => {
					const line = lines()[rowOf()];
					return line ? { line, x: caretX() } : null;
				},
				links: opts.completions
			})
		: null;

	const shared = opts.collab?.history ?? null;
	if (shared) shared.addTrackedOrigin(origin);
	else if (ytext) {
		undoManager = new Y.UndoManager(ytext, { trackedOrigins: new Set([origin]) });
		undoManager.on('stack-item-added', (e) => {
			e.stackItem.meta.set('caret', caretBefore);
		});
		undoManager.on('stack-item-popped', (e) => {
			const c: unknown = e.stackItem.meta.get('caret');
			if (typeof c === 'number' && !gone) setCaret(c);
		});
	}

	/** A peer's edit or an undo, which moved the doc under the paragraph. */
	const observer = (ev: Y.YTextEvent) => {
		if (ev.transaction.origin === origin || gone) return;
		const delta = ev.delta as YDelta;
		const c = mapPos(delta, from + (bounds()?.[0] ?? caret), -1);
		from = mapPos(delta, from, -1);
		to = Math.max(from, mapPos(delta, to, 1));
		held.push(delta);
		lineStale = true;
		if (composing) {
			reportRange();
			return;
		}
		const next = ytext!.toString().slice(from, to);
		const moved = next !== text;
		setText(next);
		reportRange();
		if (moved) repaint(c - from);
	};
	ytext?.observe(observer);

	const peers = document.createElement('div');
	peers.className = 'peer-layer';
	peers.setAttribute('aria-hidden', 'true');
	peers.contentEditable = 'false';

	// A composition's text isn't the doc's, so no offset into it can be drawn.
	const ink =
		ytext &&
		addInkSurface({
			text: ytext,
			ranges: (spans) =>
				spans.map(([a, b]) => {
					if (composing || a < from || b > to) return null;
					const start = pointAt(a - from);
					const end = pointAt(b - from);
					const r = document.createRange();
					r.setStart(start.node, start.off);
					r.setEnd(end.node, end.off);
					return r;
				})
		});

	function publishCursor() {
		if (!awareness || !ytext) return;
		const b = document.activeElement === el ? bounds() : null;
		const state = awareness.getLocalState() as PeerState | null;
		if (!b) {
			if (state?.cursor != null) awareness.setLocalStateField('cursor', null);
			return;
		}
		awareness.setLocalStateField('cursor', {
			anchor: Y.createRelativePositionFromTypeIndex(ytext, from + b[0]),
			head: Y.createRelativePositionFromTypeIndex(ytext, from + b[1])
		});
	}

	function drawPeers() {
		if (!awareness || !ytext) return;
		const hr = el.getBoundingClientRect();
		const marks: HTMLElement[] = [];
		for (const peer of peersOf(awareness)) {
			const head = indexOf(peer.state.cursor?.head, ytext);
			if (head === null || head < from || head > to) continue;
			const { node, off } = pointAt(head - from);
			const r = document.createRange();
			r.setStart(node, off);
			r.collapse(true);
			const rect = r.getBoundingClientRect();
			const row = rowEl(node)?.getBoundingClientRect();
			const m = caretEl(peer);
			m.style.left = `${(rect.height ? rect.left : (row?.left ?? hr.left)) - hr.left}px`;
			m.style.top = `${(rect.height ? rect.top : (row?.top ?? hr.top)) - hr.top}px`;
			m.style.height = `${rect.height || row?.height || 0}px`;
			marks.push(m);
		}
		peers.replaceChildren(...marks);
		if (!marks.length) peers.remove();
		else if (!peers.isConnected) el.append(peers);
		ink?.repaint();
	}
	awareness?.on('change', drawPeers);
	const known = onSelfKnown(drawPeers);

	function targetRange(e: InputEvent): [number, number] | null {
		const r = e.getTargetRanges?.()[0];
		if (!r || !el.contains(r.startContainer) || !el.contains(r.endContainer)) return null;
		const a = offsetOf(r.startContainer, r.startOffset);
		const b = offsetOf(r.endContainer, r.endOffset);
		return [Math.min(a, b), Math.max(a, b)];
	}

	/** The range of an event without a target range (a synthetic event) or
	    with an empty one (a delete across a hyphen's boundary, which hides
	    nothing). */
	function impliedRange(type: string): [number, number] | null {
		const b = bounds();
		if (!b) return null;
		if (b[0] !== b[1] || !type.startsWith('delete')) return b;
		const p = b[0];
		const [rowStart, rowEnd] = rowBounds();
		switch (type) {
			case 'deleteContentForward':
				return [p, step(text, p, 1)];
			case 'deleteWordBackward':
				return [wordBack(text, p), p];
			case 'deleteWordForward':
				return [p, wordForward(text, p)];
			case 'deleteSoftLineBackward':
			case 'deleteHardLineBackward':
				return [rowStart, p];
			case 'deleteSoftLineForward':
			case 'deleteHardLineForward':
				return [p, rowEnd];
			case 'deleteEntireSoftLine':
				return [rowStart, rowEnd];
			default:
				return [step(text, p, -1), p];
		}
	}

	let soft = false;
	const enter = (a: number, b: number) => {
		const step = a === b ? enterInLink(text, a, made) : null;
		if (step) {
			aside(step);
			return true;
		}
		if (!splitsOnEnter(text, clamp(a))) return false;
		edit(a, b, '', 'insertParagraph');
		opts.onIntent({ kind: 'enter', at: clamp(a) }, body());
		return true;
	};

	function pairEdit(type: string, data: string | null): Splice | null {
		const back = type === 'deleteContentBackward';
		const b = back || type === 'insertText' ? bounds() : null;
		if (!b || b[0] !== b[1]) return null;
		const p = b[0];
		if (back) return pairBackspace(text, p);
		const inLink = typedInLink(text, p, data ?? '', made);
		if (inLink || (data !== '[' && data !== ']')) return inLink;
		const start = p > 0 ? text.lastIndexOf('\n', p - 1) + 1 : 0;
		const end = text.indexOf('\n', p);
		const line = text.slice(start, end < 0 ? text.length : end);
		// a paragraph never opens with a fence
		const e = pairTyped(line, p - start, data, '');
		return (
			e && {
				...e,
				from: e.from + start,
				to: e.to + start,
				anchor: e.head + start,
				head: e.head + start
			}
		);
	}

	const beforeinput = (e: InputEvent) => {
		const type = e.inputType;
		if (type === 'insertCompositionText') return;
		e.preventDefault();
		if (type === 'historyUndo') return history('undo');
		if (type === 'historyRedo') return history('redo');
		if (type.startsWith('format')) return;
		let r = targetRange(e) ?? impliedRange(type);
		if (r && r[0] === r[1] && type.startsWith('delete')) r = impliedRange(type) ?? r;
		if (!r) return;
		const w = type === 'insertText' && e.data ? wrapTyped(text, r[0], r[1], e.data) : null;
		if (w) {
			splice(w);
			return;
		}
		const pair = composing ? null : pairEdit(type, e.data);
		if (pair) {
			splice(pair);
			return;
		}
		// a keyboard whose Enter has key code 229 only sends the line break
		const split = type === 'insertParagraph' || (type === 'insertLineBreak' && !soft);
		soft = false;
		if (split && enter(r[0], r[1])) return;
		let insert = '';
		if (type === 'insertLineBreak' || type === 'insertParagraph') insert = '\n';
		else if (type.startsWith('insert'))
			insert = (e.data ?? e.dataTransfer?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
		if (type === 'insertText') wordStep(insert);
		edit(r[0], r[1], insert, type);
		const marker =
			insert === ' ' &&
			r[0] === r[1] &&
			!composing &&
			r[0] <= 11 &&
			MARKER.test(text.slice(0, r[0])) &&
			!text.includes('\n');
		if (marker) opts.onIntent({ kind: 'marker', at: r[0] + 1 }, body());
	};

	const keydown = (e: KeyboardEvent) => {
		if (e.key === 'Enter') soft = e.shiftKey || e.altKey || e.ctrlKey || e.metaKey;
		if (e.isComposing) return;
		const esc = isEscChord(e);
		const link = isLinkChord(e);
		const picked = esc || link ? bounds() : null;
		const [lo, hi] = picked ?? [0, 0];
		const alone = esc && picked && lo === hi ? unlink(text, lo, made) : null;
		if (alone) {
			e.preventDefault();
			complete?.close();
			aside(alone);
			return;
		}
		// the card takes its keys first, so Esc closes it, and the next Esc ends
		// the session
		if (complete?.key(e)) return;
		// A chord that doesn't make a link must not be prevented, because the
		// palette uses it.
		if (link && lo < hi && format('link')) {
			e.preventDefault();
			return;
		}
		if (esc) {
			e.preventDefault();
			opts.onExit(body(), picked ? lo : caret);
			return;
		}
		const cmd = formatChord(e);
		if (cmd) {
			e.preventDefault();
			format(cmd);
			return;
		}
		const chord = undoDir(e);
		// on a Mac, Ctrl-Z too undoes the session's typing, which a shared session
		// keeps in the note's history
		const own = !chord && (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z';
		const walk = chord ?? (own ? (e.shiftKey ? 'redo' : 'undo') : null);
		if (walk) {
			e.preventDefault();
			if (chord || shared) history(walk);
			else if (walk === 'redo') redo();
			else undo();
			return;
		}
		const jump = jumpTo(e);
		if (jump) {
			e.preventDefault();
			opts.onIntent({ kind: 'jump', to: jump }, body());
			return;
		}
		const move = moveDir(e);
		if (move) {
			e.preventDefault();
			opts.onIntent({ kind: 'move', dir: move, at: bounds()?.[0] ?? caret }, body());
			return;
		}
		const sel = ends();
		const whole = sel !== null && Math.min(...sel) === 0 && Math.max(...sel) === text.length;
		if (isSelectAllChord(e) && whole) {
			e.preventDefault();
			const [anchor, head] = sel;
			opts.onIntent(
				{ kind: 'select', to: 'note', anchor: from + anchor, head: from + head },
				body()
			);
			return;
		}
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		if ((e.key === 'PageDown' || e.key === 'PageUp') && !e.shiftKey) {
			e.preventDefault();
			const row = lines()[rowOf()]?.getBoundingClientRect();
			const y = row ? (row.top + row.bottom) / 2 : 0;
			opts.onIntent({ kind: 'page', dir: e.key === 'PageDown' ? 1 : -1, x: caretX(), y }, body());
			return;
		}
		// left to the browser, Tab moves focus, and the blur ends the session
		if (e.key === 'Tab') {
			e.preventDefault();
			return;
		}
		// macOS scrolls on Home and End; the block editor's keymap moves, so
		// this does too
		if (e.key === 'Home' || e.key === 'End') {
			e.preventDefault();
			const [rowStart, rowEnd] = rowBounds();
			const p = e.key === 'Home' ? rowStart : rowEnd;
			const sel = document.getSelection();
			if (e.shiftKey && sel?.anchorNode) {
				const { node, off } = pointAt(p);
				sel.extend(node, off);
			} else setCaret(p);
			return;
		}
		if (!sel) return;
		const [anchor, head] = sel;
		const caretOnly = anchor === head;
		// a plaintext-only host gets insertLineBreak for both Enter and Shift+Enter
		if (e.key === 'Enter' && !e.shiftKey && e.keyCode !== 229) {
			if (enter(Math.min(anchor, head), Math.max(anchor, head))) e.preventDefault();
			return;
		}
		if (e.key === 'Backspace' && caretOnly && !e.shiftKey && head === 0) {
			e.preventDefault();
			opts.onIntent({ kind: 'backspace' }, body());
			return;
		}
		let dir: LeaveDir | null = null;
		if (e.key === 'ArrowUp' && rowOf() === 0) dir = 'up';
		else if (e.key === 'ArrowDown' && rowOf() === lines().length - 1) dir = 'down';
		else if (e.key === 'ArrowLeft' && head === 0) dir = 'left';
		else if (e.key === 'ArrowRight' && head === text.length) dir = 'right';
		if (dir === null || (!caretOnly && !e.shiftKey)) return;
		e.preventDefault();
		if (e.shiftKey)
			opts.onIntent({ kind: 'select', to: dir, anchor: from + anchor, head: from + head }, body());
		else opts.onIntent({ kind: 'leave', dir, x: caretX() }, body());
	};

	const sink: PasteSink = {
		connected: () => !gone && el.isConnected,
		edges: () => {
			const [a, b] = bounds() ?? [caret, caret];
			return {
				atStart: a === 0 || text[a - 1] === '\n',
				atEnd: b === text.length || text[b] === '\n'
			};
		},
		insert: (s) => {
			const [a, b] = bounds() ?? [caret, caret];
			edit(a, b, s, 'insertFromPaste');
		}
	};

	const paste = (e: ClipboardEvent) => {
		e.preventDefault();
		const data = e.clipboardData;
		if (!data) return;
		const images = pastedImages(data);
		const t = data.getData('text/plain').replace(/\r\n?/g, '\n');
		if (images.length) return void insertImages(sink, images, t, opts.paste);
		const [a, b] = bounds() ?? [caret, caret];
		const web = webLinkPaste(text, a, b, t, made);
		if (web) {
			made = pastedAt(text, a, t, made);
			return splice(web);
		}
		const link = linkPaste(text, a, b, t);
		const pasted = (link ?? pastedText(data, false)).replace(/\r\n?/g, '\n');
		if (pasted) sink.insert(pasted);
	};

	const drop = (e: DragEvent) => {
		if (dropFiles(droppedFiles(e), sink, opts.paste)) e.preventDefault();
	};

	/** Copied from the DOM, the edge newline and a run of spaces would be lost. */
	const toClipboard = (e: ClipboardEvent): [number, number] | null => {
		const b = bounds();
		return b && copySource(e, text.slice(b[0], b[1]), text) ? b : null;
	};

	const copy = (e: ClipboardEvent) => {
		toClipboard(e);
	};

	const cut = (e: ClipboardEvent) => {
		const b = toClipboard(e);
		if (b) edit(b[0], b[1], '', 'deleteByCut');
	};

	const input = () => {
		if (!composing) syncFromDom('input');
	};
	const compositionstart = () => {
		composing = true;
	};
	const compositionend = () => {
		composing = false;
		syncFromDom('composition');
	};
	// document.hasFocus() is only false on a window/tab switch, which must
	// not end the session; `gone` covers the blur a teardown itself causes.
	const blur = () => {
		if (!gone && document.hasFocus()) opts.onExit(body(), bounds()?.[0] ?? caret);
	};
	const selectionchange = () => {
		if (!gone) publishCursor();
	};

	el.setAttribute('contenteditable', 'plaintext-only');
	if (!el.isContentEditable) el.setAttribute('contenteditable', 'true');
	el.spellcheck = opts.spellcheck ?? true;
	el.setAttribute('autocorrect', 'off');
	el.setAttribute('autocapitalize', 'off');
	el.setAttribute('translate', 'no');
	el.setAttribute('data-kp', '');
	el.classList.add('kp');
	el.addEventListener('beforeinput', beforeinput);
	el.addEventListener('input', input);
	el.addEventListener('keydown', keydown);
	el.addEventListener('paste', paste);
	el.addEventListener('drop', drop);
	el.addEventListener('copy', copy);
	el.addEventListener('cut', cut);
	el.addEventListener('compositionstart', compositionstart);
	el.addEventListener('compositionend', compositionend);
	el.addEventListener('blur', blur);
	document.addEventListener('selectionchange', selectionchange);

	paint();
	el.focus();
	const head =
		typeof opts.caret === 'number'
			? opts.caret - from
			: caretFromPoint(opts.caret.x, opts.caret.edge);
	select(opts.anchor === undefined ? head : opts.anchor - from, head);
	if (opts.then) format(opts.then);
	if (opts.pasted) el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: opts.pasted }));
	if (opts.typed) edit(caret, caret, opts.typed, 'insertText');

	let painted = width();
	const resize = new ResizeObserver(() => {
		if (gone || composing || width() === painted) return;
		painted = width();
		repaint(bounds()?.[0] ?? caret);
	});
	resize.observe(el);
	const unwatch =
		opts.ink &&
		watchInks(
			() => drawn,
			opts.ink,
			() => {
				if (gone || composing) return;
				// the selection stays as the user left it, its direction too
				const held = ends();
				paint();
				if (!held) return;
				const a = pointAt(held[0]);
				const z = pointAt(held[1]);
				document.getSelection()?.setBaseAndExtent(a.node, a.off, z.node, z.off);
			}
		);

	return {
		buffer: body,
		range: () => [from, to, from + caret, composing],
		anchor: () => from + (ends()?.[0] ?? caret),
		formats: () => {
			const [a, b] = bounds() ?? [caret, caret];
			return formatsOf(text, a, b);
		},
		format,
		destroy: () => {
			gone = true;
			complete?.destroy();
			resize.disconnect();
			unwatch?.();
			ytext?.unobserve(observer);
			awareness?.off('change', drawPeers);
			known();
			ink?.remove();
			if ((awareness?.getLocalState() as PeerState | null)?.cursor != null)
				awareness?.setLocalStateField('cursor', null);
			undoManager?.destroy();
			shared?.removeTrackedOrigin(origin);
			document.removeEventListener('selectionchange', selectionchange);
			el.removeEventListener('beforeinput', beforeinput);
			el.removeEventListener('input', input);
			el.removeEventListener('keydown', keydown);
			el.removeEventListener('paste', paste);
			el.removeEventListener('drop', drop);
			el.removeEventListener('copy', copy);
			el.removeEventListener('cut', cut);
			el.removeEventListener('compositionstart', compositionstart);
			el.removeEventListener('compositionend', compositionend);
			el.removeEventListener('blur', blur);
			el.removeAttribute('contenteditable');
			el.removeAttribute('data-kp');
			el.replaceChildren();
		}
	};
}
