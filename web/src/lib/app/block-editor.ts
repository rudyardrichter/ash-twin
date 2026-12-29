// The buffer is the note's whole doc, so a synced note keeps its collab
// binding and undo. The editor sends keys that cross the block's edges or
// restructure the list around it as intents, which the app performs on the body.

import {
	acceptCompletion,
	closeCompletion,
	completionStatus,
	startCompletion
} from '@codemirror/autocomplete';
import {
	insertNewlineKeepIndent,
	isolateHistory,
	redoDepth,
	standardKeymap,
	undoDepth
} from '@codemirror/commands';
import {
	EditorSelection,
	EditorState,
	Prec,
	StateField,
	Transaction,
	type Extension,
	type SelectionRange,
	type TransactionSpec
} from '@codemirror/state';
import { Decoration, EditorView, keymap, tooltips } from '@codemirror/view';

import { pastedImages, pasteMedia, type PasteTarget } from '$lib/blobs/paste';
import { isEscChord, isSelectAllChord, undoDir } from '$lib/dom';
import { codeKey, kindAt, tableKey, type BlockMove } from '$lib/notes/block-keys';
import { copySource } from '$lib/notes/copy';
import {
	formatsOf,
	isKind,
	isLink,
	markSplice,
	splitsOnEnter,
	syntaxEnd,
	wrapTyped,
	type BlockKind,
	type FormatCmd,
	type Formats,
	type Splice
} from '$lib/notes/format';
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
import { emptyBox, FENCE_RE, HEADING_RE, QUOTE_RE, TASK_RE } from '$lib/notes/md';
import { jumpTo, moveDir } from '$lib/notes/move';
import { pastedText } from '$lib/notes/paste-html';
import { laterLines, linkPaste, webLinkPaste } from '$lib/notes/paste-lines';

import type { Ink } from './author-links';
import { walkCompletion, wikilinkCompletion } from './complete';
import {
	apart,
	apartStart,
	headingLine,
	mapAt,
	markdownBase,
	sessionBinding,
	tailOf,
	type CollabTarget
} from './editor-core';
import { formatChord, isLinkChord } from './format';
import type { LinkSource } from './link-complete';

export type LeaveDir = 'up' | 'down' | 'left' | 'right';

/** `at` is an offset into the block's text past its hidden marker, and `x`
    is the caret's client x. */
export type BlockIntent =
	| { kind: 'enter'; at: number }
	| { kind: 'backspace' }
	| { kind: 'shift'; dir: 1 | -1; at: number }
	| { kind: 'leave'; dir: LeaveDir; x: number }
	/** Shift+arrow at the block's edge, or Cmd+A with its whole text selected,
	    extends the selection into the note. `anchor` and `head` are offsets
	    into the body. */
	| { kind: 'select'; to: LeaveDir | 'note'; anchor: number; head: number }
	| { kind: 'block'; to: BlockKind; at: number }
	/** A space typed after a list marker or a box at the line's start. `at`
	    counts from the line's start, the hidden marker included. */
	| { kind: 'marker'; at: number }
	/** An undo or redo that the session's history doesn't take; `at` is
	    the caret, past the block's marker. */
	| { kind: 'history'; dir: 'undo' | 'redo'; at: number }
	/** Lines pasted into a list item, its selection already deleted. */
	| { kind: 'paste'; at: number; text: string }
	| { kind: 'jump'; to: 'first' | 'last' }
	/** `x` and `y` are the caret's client point. */
	| { kind: 'page'; dir: 1 | -1; x: number; y: number }
	| { kind: 'move'; dir: 1 | -1; at: number };

/** What an editor does as it mounts, in this order. */
export interface Opening {
	/** The other end of the range that the editor opens with selected. */
	anchor?: number;
	/** Runs on the opening selection. */
	then?: FormatCmd;
	/** A paste made before the editor loaded. */
	pasted?: DataTransfer;
	typed?: string;
}

export interface BlockEditorOpts extends Opening {
	/** The whole body. Unused with `collab`, whose text is the doc. */
	doc: string;
	collab?: CollabTarget;
	/** The block's source: `from` at its first line's start, `to` at its last
	    line's end, `prefix` the marker the reader draws itself, hidden here. */
	from: number;
	to: number;
	prefix: number;
	/** A list item is one line. */
	item: boolean;
	/** The block is a new one, `from` and `to` both at the end of the block above it. */
	apart?: boolean;
	caret: number | { x: number; edge: 'top' | 'bottom' };
	completions?: LinkSource;
	ink?: Ink;
	paste: PasteTarget;
	/** The Spellcheck setting; on when omitted. */
	spellcheck?: boolean;
	/** Called on Esc or blur with the whole body and the caret, past the
	    block's marker. */
	onExit(body: string, at: number): void;
	/** False once the note is gone. A blur then doesn't write or end the session. */
	live?(): boolean;
	/** The block's source lines after every change to the doc. `blank` is
	    true for a new block with no text, and `line` is then where its first
	    input will open it. */
	onRange(line: number, lend: number, blank: boolean): void;
	/** From a new block with no text, `body` doesn't contain the blank lines
	    that set it apart, except for a `history` intent. */
	onIntent(intent: BlockIntent, body: string): void;
}

/** The offsets are into the doc's text. */
export type EditorRange = readonly [from: number, to: number, caret: number, composing: boolean];

export interface BlockEditorHandle {
	buffer(): string;
	range(): EditorRange;
	/** The selection's fixed end, as an offset into the doc's text. */
	anchor(): number;
	formats(): Formats;
	/** A mark toggles here; a block kind is an intent. */
	format(cmd: FormatCmd): void;
	destroy(): void;
}

interface Span {
	from: number;
	to: number;
	/** A new block's anchor, where its lead goes (`apart`). */
	at?: number;
}

const hide = Decoration.replace({});

/** CodeMirror's history and the note's both end a step at this pause. */
const PAUSE_MS = 500;
/** Typed characters after which a space ends the step. */
const WORD_STEP = 20;
/** Before a typed space at a block's start: a list marker or a to-do box. */
const MARKER = /^(?:[-*+]|\d{1,9}[.)]|\[ ?\])$/;
const BOX = /^\[ ?\]$/;

/** markdownBase binds Enter itself. */
const KEYS = standardKeymap.filter((b) => b.key !== 'Enter');

const THEME = EditorView.theme({
	'&': { backgroundColor: 'transparent' },
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': {
		fontFamily: 'inherit',
		fontSize: 'inherit',
		lineHeight: 'inherit',
		overflow: 'visible'
	},
	'.cm-content': { padding: '0', caretColor: 'var(--ink)' },
	'.cm-line': { padding: '0' },
	'.cm-activeLine': { backgroundColor: 'transparent' }
});

/**
 * A peer's change, and an undo from a Y.UndoManager, have no user event, and
 * their changes go through whole.
 */
function guard(field: StateField<Span>, prefix: number, item: boolean): Extension {
	return [
		EditorState.changeFilter.of((tr) => {
			if (tr.annotation(Transaction.userEvent) === undefined) return true;
			const s = tr.startState.field(field);
			const len = tr.startState.doc.length;
			const outside: number[] = [];
			if (s.from + prefix > 0) outside.push(0, s.from + prefix);
			if (s.to < len) outside.push(s.to, len);
			return outside.length ? outside : true;
		}),
		EditorState.transactionFilter.of((tr) => {
			const ue = tr.annotation(Transaction.userEvent);
			let base: Transaction | TransactionSpec = tr;
			let changes = tr.changes;
			if (item && ue !== undefined && tr.docChanged) {
				const specs: { from: number; to: number; insert: string }[] = [];
				let newline = false;
				tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
					const s = inserted.toString();
					newline ||= s.includes('\n');
					specs.push({ from: fromA, to: toA, insert: s.replace(/\n/g, ' ') });
				});
				if (newline) {
					changes = tr.startState.changes(specs);
					// every replacement kept its length, so the new selection fits
					base = {
						changes,
						selection: tr.newSelection,
						effects: tr.effects,
						scrollIntoView: tr.scrollIntoView,
						userEvent: ue
					};
				}
			}
			const s = tr.startState.field(field);
			// a peer's change can remove the block
			const hi = Math.min(changes.mapPos(s.to, 1), changes.newLength);
			const lo = Math.min(changes.mapPos(s.from, -1) + prefix, hi);
			const clamp = (p: number) => Math.max(lo, Math.min(p, hi));
			const sel = tr.newSelection;
			let moved = false;
			const ranges = sel.ranges.map((r) => {
				const anchor = clamp(r.anchor);
				const head = clamp(r.head);
				moved ||= anchor !== r.anchor || head !== r.head;
				return EditorSelection.range(anchor, head);
			});
			if (!moved) return base;
			// a second spec, since a rebuilt transaction would drop the annotation
			// that marks the collab binding's echo
			return [base, { selection: EditorSelection.create(ranges, sel.mainIndex), sequential: true }];
		})
	];
}

/** Compares rows, not lines; a wrapped line has several, and only the outer
    one is an edge. */
function onEdge(view: EditorView, sel: SelectionRange, edge: number, up: boolean): boolean {
	const c = view.coordsAtPos(sel.head, sel.assoc || 1);
	const e = view.coordsAtPos(edge, up ? 1 : -1);
	return c === null || e === null || Math.abs(c.top - e.top) < 2;
}

function caretIn(
	view: EditorView,
	caret: BlockEditorOpts['caret'],
	lo: number,
	hi: number
): number {
	const clamp = (p: number) => Math.max(lo, Math.min(p, hi));
	if (typeof caret === 'number') return clamp(caret);
	const top = caret.edge === 'top';
	const row = view.coordsAtPos(top ? lo : hi, top ? 1 : -1);
	if (!row) return top ? lo : hi;
	return clamp(view.posAtCoords({ x: caret.x, y: (row.top + row.bottom) / 2 }, false));
}

export function mountBlockEditor(parent: HTMLElement, opts: BlockEditorOpts): BlockEditorHandle {
	const shared = opts.collab?.history;
	// a new block isn't in the doc until its first input, so no peer is in it
	const unwritten = (state: EditorState, pos: number) => {
		const { from, to, at } = state.field(field);
		return at === pos && from === pos && to === pos;
	};
	const binding = sessionBinding(opts.collab, shared, unwritten);
	const { prefix, item } = opts;
	const field = StateField.define<Span>({
		create: () => ({ from: opts.from, to: opts.to, at: opts.apart ? opts.from : undefined }),
		update: (s, tr) => {
			if (!tr.docChanged) return s;
			let to = tr.changes.mapPos(s.to, 1);
			if (s.at === undefined) return { from: tr.changes.mapPos(s.from, -1), to };
			const at = mapAt(tr, s.at, s.to);
			// the first input into an empty block, or its redo, ends with the tail
			const below = s.from === s.to ? tailOf(tr.startState.doc, s.to) : '';
			const start = tr.changes.mapPos(s.to, -1);
			if (
				below &&
				to - start >= below.length &&
				tr.newDoc.sliceString(to - below.length, to) === below
			)
				to -= below.length;
			// inside the note, apartStart counts the blank line below a block with no text as its lead
			return { from: Math.min(apartStart(tr.newDoc, at).pos, to), to, at };
		}
	});
	// From state, not a view plugin; CodeMirror only lets state-level
	// decorations replace across line breaks.
	const hidden = EditorView.decorations.compute([field, 'doc'], (state) => {
		const s = state.field(field);
		const lo = s.from + prefix;
		const ranges = [];
		const line = state.doc.lineAt(s.from);
		const own = lo === line.from && headingLine(state.sliceDoc(lo, Math.min(s.to, line.to)));
		// The block's line starts at 0, in the hidden text before it.
		if (own) ranges.push(own.range(0));
		if (lo > 0) ranges.push(hide.range(0, lo));
		if (s.to < state.doc.length) ranges.push(hide.range(s.to, state.doc.length));
		return Decoration.set(ranges);
	});
	const text = (v: EditorView) => v.state.doc.toString();
	/** When a new block has no text, deletes the blank lines its first input wrote. */
	const report = (v: EditorView) => {
		const s = v.state.field(field);
		if (s.at === undefined || s.from !== s.to) return text(v);
		// a peer can have deleted a line of the tail since the first input wrote it
		const below = tail && typed && v.state.sliceDoc(s.to, s.to + 2) === '\n\n';
		const changes = [
			...(s.from > s.at ? [{ from: s.at, to: s.from }] : []),
			...(below ? [{ from: s.to, to: s.to + tail.length }] : [])
		];
		if (changes.length) v.dispatch({ changes });
		return text(v);
	};
	const send = (v: EditorView, intent: BlockIntent) => opts.onIntent(intent, report(v));
	const exit = (v: EditorView) => {
		const body = report(v);
		opts.onExit(body, v.state.selection.main.head - v.state.field(field).from - prefix);
	};
	let gone = false;
	let tail = '';
	let typed = false;
	/** Its offset is into the block's source. */
	let made: MadeLink | null = null;

	const splice = (view: EditorView, at: number, sp: Splice, userEvent: string, isolate = false) =>
		view.dispatch({
			changes: { from: at + sp.from, to: at + sp.to, insert: sp.insert },
			selection: { anchor: at + sp.anchor, head: at + sp.head },
			scrollIntoView: true,
			userEvent,
			annotations: isolate ? isolateHistory.of('full') : []
		});

	const um = binding.undoManager;
	const steps = um ?? shared;
	const aside = (view: EditorView, sp: Splice) => {
		steps?.stopCapturing();
		splice(view, view.state.field(field).from, sp, 'input.format', true);
		steps?.stopCapturing();
	};
	/** False when the command changes nothing. */
	const format = (view: EditorView, cmd: FormatCmd): boolean => {
		const s = view.state.field(field);
		const sel = view.state.selection.main;
		if (isKind(cmd)) {
			send(view, { kind: 'block', to: cmd, at: sel.head - s.from - prefix });
			return true;
		}
		const src = view.state.sliceDoc(s.from, s.to);
		const [a, b] = [sel.from - s.from, sel.to - s.from];
		const back = cmd === 'extlink' && sel.empty ? takeBack(src, a, made) : null;
		const sp = back ?? markSplice(src, a, b, cmd);
		if (!sp) return false;
		if (isLink(cmd)) aside(view, sp);
		else splice(view, s.from, sp, 'input.format');
		if (cmd === 'extlink') made = madeBy(src, sp);
		// On a bare pair the popup would list every note, and Enter would write the selected title.
		if (cmd === 'link' && sp.insert !== '[[') startCompletion(view);
		return true;
	};
	const history = (view: EditorView, dir: 'undo' | 'redo'): boolean => {
		if (view.composing) return false;
		const s = view.state;
		// check redo too; sending the intent ends the session and loses the redo
		// of any undone typing
		if (!shared && (um ? um.canUndo() || um.canRedo() : undoDepth(s) + redoDepth(s) > 0))
			return false;
		const at = s.selection.main.head - s.field(field).from - prefix;
		// skip `report`, or a shared history undoes its deletion and not the edit before it
		opts.onIntent({ kind: 'history', dir, at }, text(view));
		return true;
	};

	const blockKey = (view: EditorView, e: KeyboardEvent, lo: number, hi: number): boolean => {
		const tab = e.key === 'Tab';
		const composing = view.composing || e.isComposing || e.keyCode === 229;
		const enter = e.key === 'Enter' && !e.shiftKey && !composing;
		if (!tab && !enter) return false;
		const text = view.state.sliceDoc(lo, hi);
		const kind = kindAt(text);
		const { anchor, head } = view.state.selection.main;
		let move: BlockMove | null;
		if (kind === 'table')
			move = tableKey(text, head - lo, enter ? 'enter' : e.shiftKey ? 'back' : 'tab');
		else if (kind === 'code' && tab) move = codeKey(text, anchor - lo, head - lo, e.shiftKey);
		else return false;
		e.preventDefault();
		if (!move) return true;
		const edits = move.changes.length > 0;
		if (edits) steps?.stopCapturing();
		view.dispatch({
			changes: move.changes.map((c) => ({ from: lo + c.from, to: lo + c.to, insert: c.insert })),
			selection: { anchor: lo + move.anchor, head: lo + move.head },
			scrollIntoView: true,
			userEvent: edits ? 'input' : 'select',
			annotations: edits ? isolateHistory.of('full') : []
		});
		if (edits) steps?.stopCapturing();
		return true;
	};

	/** The pane sets its scroll padding before a block opens, so one read stays valid. */
	let foot: number | null = null;

	/** Characters typed since the step began, and the time of the last. */
	let run = 0;
	let runAt = 0;

	const keydown = (e: KeyboardEvent, view: EditorView): boolean => {
		if (walkCompletion(view, e)) {
			e.preventDefault();
			return true;
		}
		const popup = completionStatus(view.state) === 'active';
		const sel = view.state.selection.main;
		const s = view.state.field(field);
		const src = () => view.state.sliceDoc(s.from, s.to);
		if (isEscChord(e)) {
			e.preventDefault();
			const text = sel.empty ? unlink(src(), sel.head - s.from, made) : null;
			if (text) {
				closeCompletion(view);
				aside(view, text);
			} else if (popup) closeCompletion(view);
			else exit(view);
			return true;
		}
		const cmd = formatChord(e);
		if (cmd) {
			e.preventDefault();
			format(view, cmd);
			return true;
		}
		// A chord that doesn't make a link must not be prevented, because it
		// opens the palette.
		if (isLinkChord(e) && !sel.empty && format(view, 'link')) {
			e.preventDefault();
			return true;
		}
		const walk = undoDir(e);
		if (walk && history(view, walk)) {
			e.preventDefault();
			return true;
		}
		const jump = jumpTo(e);
		if (jump && !view.composing) {
			e.preventDefault();
			send(view, { kind: 'jump', to: jump });
			return true;
		}
		const move = moveDir(e);
		if (move && !view.composing) {
			e.preventDefault();
			const at = sel.head - s.from - prefix;
			send(view, { kind: 'move', dir: move, at });
			return true;
		}
		const lo = s.from + prefix;
		const hi = s.to;
		if (isSelectAllChord(e) && !view.composing && sel.from <= lo && sel.to >= hi) {
			e.preventDefault();
			send(view, { kind: 'select', to: 'note', anchor: sel.anchor, head: sel.head });
			return true;
		}
		if (e.ctrlKey || e.metaKey || e.altKey) return false;
		// Safari ends the composition before the Enter that confirmed it, with key code 229
		const composing = view.composing || e.isComposing || e.keyCode === 229;
		if (e.key === 'Enter' && !e.shiftKey && !composing && !popup && sel.empty) {
			const step = enterInLink(src(), sel.head - s.from, made);
			if (step) {
				e.preventDefault();
				aside(view, step);
				return true;
			}
		}
		if (!popup && blockKey(view, e, lo, hi)) return true;
		// left to the browser, Tab moves focus, and the blur ends the session
		if (e.key === 'Tab') {
			e.preventDefault();
			if (popup && !e.shiftKey) acceptCompletion(view);
			else if (item) send(view, { kind: 'shift', dir: e.shiftKey ? -1 : 1, at: sel.head - lo });
			return true;
		}
		// the popup's keymap takes Enter and the arrows
		if (popup) return false;
		if ((e.key === 'PageDown' || e.key === 'PageUp') && !e.shiftKey && !view.composing) {
			e.preventDefault();
			const c = view.coordsAtPos(sel.head, sel.assoc || 1);
			const y = c ? (c.top + c.bottom) / 2 : 0;
			send(view, { kind: 'page', dir: e.key === 'PageDown' ? 1 : -1, x: c?.left ?? 0, y });
			return true;
		}
		const enter = () => {
			const src = view.state.sliceDoc(lo, hi);
			const at = sel.from - lo;
			const quote = QUOTE_RE.test(src.split('\n', 1)[0]!);
			const last = src.lastIndexOf('\n') + 1;
			const words = (t: string) => t.replace(/^ {0,3}>/gm, '').trim() !== '';
			// Enter on an empty last line under text leaves the quote without that line
			const leaves = quote && last > 0 && at >= last && !words(src.slice(last)) && words(src);
			if (!item && !splitsOnEnter(src, at) && !(quote && at <= syntaxEnd(src)) && !leaves)
				return false;
			e.preventDefault();
			if (leaves)
				view.dispatch({
					changes: { from: lo + last - 1, to: hi },
					selection: { anchor: lo + last - 1 },
					userEvent: 'delete'
				});
			else if (!sel.empty) {
				view.dispatch({
					changes: { from: sel.from, to: sel.to },
					selection: { anchor: sel.from },
					userEvent: 'delete.selection'
				});
				// an Enter intent in an empty item would remove the item
				const rest = view.state.sliceDoc(lo, view.state.field(field).to);
				if (item && (!rest.trim() || emptyBox(rest))) return true;
			}
			send(view, { kind: 'enter', at: view.state.selection.main.head - lo });
			return true;
		};
		if (e.key === 'Enter' && !e.shiftKey && !composing && enter()) return true;
		// no keymap binds Shift+Enter, and the browser's line break is unreliable on an empty line
		if (e.key === 'Enter' && e.shiftKey && !item) {
			e.preventDefault();
			insertNewlineKeepIndent(view);
			return true;
		}
		if (e.key === 'Backspace' && sel.empty && !e.shiftKey) {
			const src = view.state.sliceDoc(lo, hi);
			const box = item ? TASK_RE.exec(src) : null;
			const first = src.split('\n', 1)[0]!;
			const marked = !item && (HEADING_RE.test(first) || QUOTE_RE.test(first));
			const mark = box ? src.length - (box[2] ?? '').length : marked ? syntaxEnd(src) : 0;
			// a block with only its marker leaves the marker to the markdown keymap
			const words = () =>
				src
					.slice(mark)
					.replace(/^ {0,3}> ?/gm, '')
					.trim() !== '';
			const atMark = mark > 0 && sel.head === lo + mark && (box !== null || words());
			const empty = box !== null && sel.head === hi && emptyBox(src);
			if (sel.head === lo || atMark || empty) {
				e.preventDefault();
				send(view, { kind: 'backspace' });
				return true;
			}
		}
		let dir: LeaveDir | null = null;
		if (e.key === 'ArrowUp' && onEdge(view, sel, lo, true)) dir = 'up';
		else if (e.key === 'ArrowDown' && onEdge(view, sel, hi, false)) dir = 'down';
		else if (e.key === 'ArrowLeft' && sel.head === lo) dir = 'left';
		else if (e.key === 'ArrowRight' && sel.head === hi) dir = 'right';
		if (dir === null || (!sel.empty && !e.shiftKey)) return false;
		e.preventDefault();
		const x = view.coordsAtPos(sel.head, sel.assoc || 1)?.left ?? 0;
		if (e.shiftKey) send(view, { kind: 'select', to: dir, anchor: sel.anchor, head: sel.head });
		else send(view, { kind: 'leave', dir, x });
		return true;
	};

	const beforeinput = (e: InputEvent, view: EditorView): boolean => {
		const t = e.inputType;
		const dir = t === 'historyUndo' ? 'undo' : t === 'historyRedo' ? 'redo' : null;
		// a shared session cancels it even mid-composition; no other handler may act on it
		if (!dir || (!history(view, dir) && !shared)) return false;
		e.preventDefault();
		return true;
	};

	const view = new EditorView({
		parent,
		state: EditorState.create({
			doc: opts.collab ? opts.collab.text.toString() : opts.doc,
			extensions: [
				field,
				hidden,
				guard(field, prefix, item),
				opts.apart ? apart(opts.from, false, (state) => state.field(field).to) : [],
				Prec.highest(EditorView.domEventHandlers({ keydown, beforeinput })),
				keymap.of(KEYS),
				markdownBase(opts.ink),
				EditorView.contentAttributes.of({ spellcheck: String(opts.spellcheck ?? true) }),
				opts.completions
					? [
							wikilinkCompletion(opts.completions, { newTitle: true }),
							tooltips({
								tooltipSpace: (v) => (v.dom.closest('.body') ?? v.dom).getBoundingClientRect()
							})
						]
					: [],
				binding.extensions,
				EditorView.updateListener.of((u) => {
					if (!u.docChanged) return;
					if (made) {
						let link: MadeLink | null = {
							...made,
							from: made.from + u.startState.field(field).from
						};
						u.changes.iterChanges((a, b, at, _, insert) => {
							link = movedBy(link, at, at + b - a, insert.toString());
						});
						made = { ...link, from: link.from - u.state.field(field).from };
					}
					if (!u.transactions.every((tr) => tr.isUserEvent('input.type'))) run = 0;
					const s = u.state.field(field);
					const doc = u.state.doc;
					// a new block left empty has no line of its own yet, so this is the
					// line below the block above, where its lead will open it
					const line =
						s.at === undefined ? doc.lineAt(s.from).number - 1 : apartStart(doc, s.at).line;
					const lend = Math.max(line, doc.lineAt(s.to).number - 1);
					typed ||= s.from !== s.to;
					opts.onRange(line, lend, s.at !== undefined && s.from === s.to);
				}),
				THEME,
				// CodeMirror ignores the body's scroll-padding when it scrolls the caret into view
				EditorView.scrollMargins.of((v) => {
					if (foot === null) {
						const body = v.dom.closest('.body');
						foot = body ? parseFloat(getComputedStyle(body).scrollPaddingBottom) || 0 : 0;
					}
					// CodeMirror hides a tooltip whose line is inside a scroll margin, and it
					// measures the margin from the block's bottom, not the pane's
					return { bottom: completionStatus(v.state) === 'active' ? 0 : foot };
				}),
				EditorView.domEventHandlers({
					copy: (e, v) => {
						const sel = v.state.selection.main;
						const first = v.state.doc.lineAt(v.state.field(field).from).text;
						return copySource(e, v.state.sliceDoc(sel.from, sel.to), first);
					},
					cut: (e, v) => {
						const { from, to } = v.state.selection.main;
						const first = v.state.doc.lineAt(v.state.field(field).from).text;
						if (!copySource(e, v.state.sliceDoc(from, to), first)) return false;
						v.dispatch({ changes: { from, to }, scrollIntoView: true, userEvent: 'delete.cut' });
						return true;
					}
				}),
				// a dead key's composition arrives here too, and must not wrap
				EditorView.inputHandler.of((v, from, to, typed) => {
					if (v.composing || v.compositionStarted) return false;
					const s = v.state.field(field);
					if (from !== to) {
						run = 0;
						const sp = wrapTyped(v.state.sliceDoc(s.from, s.to), from - s.from, to - s.from, typed);
						if (sp) splice(v, s.from, sp, 'input.type');
						return sp !== null;
					}
					const inLink = typedInLink(v.state.sliceDoc(s.from, s.to), from - s.from, typed, made);
					if (inLink) {
						splice(v, s.from, inLink, 'input.type');
						return true;
					}
					const now = Date.now();
					if (now - runAt >= PAUSE_MS) run = 0;
					const word = typed === ' ' && run >= WORD_STEP;
					run = (word ? 0 : run) + typed.length;
					runAt = now;
					const lo = s.from + prefix;
					const first = v.state.doc.lineAt(s.from);
					const bracket = (typed === '[' || typed === ']') && from > s.from;
					const line = bracket ? v.state.doc.lineAt(from) : null;
					const pair = line && pairTyped(line.text, from - line.from, typed, first.text);
					const marker =
						typed === ' ' &&
						from - lo <= 11 &&
						(item ? BOX : MARKER).test(v.state.sliceDoc(lo, from)) &&
						(item || first.to >= s.to);
					if (!word && !pair && !marker) return false;
					if (word) steps?.stopCapturing();
					if (line && pair) splice(v, line.from, pair, 'input.type');
					else
						v.dispatch({
							changes: { from, insert: typed },
							selection: { anchor: from + typed.length },
							scrollIntoView: true,
							userEvent: 'input.type',
							annotations: word ? isolateHistory.of('before') : []
						});
					if (marker) send(v, { kind: 'marker', at: from + 1 - v.state.field(field).from });
					return true;
				}),
				Prec.highest(
					keymap.of([
						{
							key: 'Backspace',
							run: (v) => {
								const sel = v.state.selection.main;
								const lo = Math.max(0, sel.head - 2);
								const around = v.state.sliceDoc(lo, sel.head + 2);
								const pair = sel.empty ? pairBackspace(around, sel.head - lo) : null;
								if (pair) splice(v, lo, pair, 'delete.backward');
								return pair !== null;
							}
						}
					])
				),
				pasteMedia(opts.paste, { drop: true }),
				// above markdown(), whose own paste links any URL pasted over a selection
				Prec.high(
					EditorView.domEventHandlers({
						paste: (e, v) => {
							const data = e.clipboardData;
							if (!data || pastedImages(data).length) return false;
							const s = v.state.field(field);
							const sel = v.state.selection.main;
							const code = FENCE_RE.test(v.state.doc.lineAt(s.from).text);
							const src = v.state.sliceDoc(s.from, s.to);
							const [a, b] = [sel.from - s.from, sel.to - s.from];
							const plain = data.getData('text/plain');
							const web = webLinkPaste(src, a, b, plain, made);
							if (web) {
								made = pastedAt(src, a, plain, made);
								splice(v, s.from, web, 'input.paste');
								return true;
							}
							const link = code ? null : linkPaste(src, a, b, plain);
							const text = link ?? pastedText(data, code);
							if (item && !link && laterLines(text).length) {
								if (!sel.empty)
									v.dispatch({
										changes: { from: sel.from, to: sel.to },
										selection: { anchor: sel.from },
										userEvent: 'delete.selection'
									});
								send(v, { kind: 'paste', at: sel.from - s.from - prefix, text });
								return true;
							}
							const insert = item ? text.split(/\r\n?|\n/, 1)[0]! : text;
							if (insert === plain && sel.empty) return false;
							v.dispatch(v.state.replaceSelection(insert), {
								userEvent: 'input.paste',
								scrollIntoView: true
							});
							return true;
						}
					})
				),
				EditorView.domEventHandlers({
					// document.hasFocus() is only false on a window/tab switch, which must
					// not end the session; `gone` covers the blur a teardown itself causes.
					blur: (_e, v) => {
						const live = opts.live?.() ?? true;
						if (!gone && live && document.hasFocus()) exit(v);
						return false;
					}
				})
			]
		})
	});
	const s = view.state.field(field);
	if (opts.apart) tail = tailOf(view.state.doc, opts.from);
	const head = caretIn(view, opts.caret, s.from + prefix, s.to);
	const anchor =
		opts.anchor === undefined ? head : caretIn(view, opts.anchor, s.from + prefix, s.to);
	view.dispatch({ selection: { anchor, head }, scrollIntoView: true });
	if (opts.then) format(view, opts.then);
	if (opts.pasted)
		view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: opts.pasted }));
	if (opts.typed)
		view.dispatch(view.state.replaceSelection(opts.typed), {
			userEvent: 'input.type',
			scrollIntoView: true
		});
	view.focus();

	return {
		buffer: () => report(view),
		range: () => {
			const s = view.state.field(field);
			return [s.from, s.to, view.state.selection.main.head, view.composing];
		},
		anchor: () => view.state.selection.main.anchor,
		formats: () => {
			const s = view.state.field(field);
			const sel = view.state.selection.main;
			return formatsOf(view.state.sliceDoc(s.from, s.to), sel.from - s.from, sel.to - s.from);
		},
		format: (cmd) => format(view, cmd),
		destroy: () => {
			gone = true;
			binding.undoManager?.destroy();
			view.destroy();
		}
	};
}
