// This module must not import vim, which only the desktop editor loads.

import { history, historyKeymap, insertNewlineKeepIndent } from '@codemirror/commands';
import {
	deleteMarkupBackward,
	insertNewlineContinueMarkupCommand,
	markdown
} from '@codemirror/lang-markdown';
import {
	defaultHighlightStyle,
	HighlightStyle,
	syntaxHighlighting,
	syntaxTree
} from '@codemirror/language';
import {
	EditorState,
	Prec,
	RangeSetBuilder,
	StateEffect,
	StateField,
	type Extension,
	type Text,
	type Transaction,
	type TransactionSpec
} from '@codemirror/state';
import {
	Decoration,
	EditorView,
	keymap,
	ViewPlugin,
	WidgetType,
	type DecorationSet,
	type ViewUpdate
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { yCollab, YSyncConfig, yUndoManagerKeymap } from 'y-codemirror.next';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { authorLinks, type Ink } from './author-links';
import { peerSelections, type Outside } from './peer-selections';
import { leadOf } from '$lib/notes/edit';
import { HEADING_RE } from '$lib/notes/md';
import { renumberShift } from '$lib/notes/renumber';

export interface CollabTarget {
	text: Y.Text;
	awareness: Awareness;
	/** The note's undo history. */
	history?: Y.UndoManager;
}

const mdHighlight = HighlightStyle.define([
	...defaultHighlightStyle.specs.map((spec) => {
		if (spec.tag !== tags.heading) return spec;
		const bare = { ...spec };
		delete bare.textDecoration;
		return bare;
	}),
	{ tag: tags.url, color: 'var(--sage)' }
]);

const HEADING_LINE = [1, 2, 3, 4, 5, 6].map((n) => Decoration.line({ class: `cm-h cm-h${n}` }));

/** By the reader's rule, so a `#` with no space after it isn't a heading yet. */
export function headingLine(text: string): Decoration | undefined {
	const marks = HEADING_RE.exec(text)?.[1];
	return marks ? HEADING_LINE[marks.length - 1] : undefined;
}

function headingLines(view: EditorView): DecorationSet {
	const set = new RangeSetBuilder<Decoration>();
	const tree = syntaxTree(view.state);
	for (const { from, to } of view.visibleRanges) {
		tree.iterate({
			from,
			to,
			enter: (node) => {
				// the tree, not only the regex, because a `# ` line inside a fence is code
				if (node.name.startsWith('ATXHeading')) {
					const head = headingLine(view.state.doc.lineAt(node.from).text);
					if (head) set.add(node.from, node.from, head);
				}
				// A heading inside a list or a quote doesn't start its line.
				return node.name === 'Document';
			}
		});
	}
	return set.finish();
}

/** Each heading's line gets `cm-h` and `cm-h1` to `cm-h6`, for the surface
    that mounts the editor to size. Never add it to the block editor: its one
    line starts in hidden text and would take the classes of a heading there. */
export const headingSizes = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = headingLines(view);
		}
		update(u: ViewUpdate) {
			const parsed = syntaxTree(u.startState) !== syntaxTree(u.state);
			if (u.docChanged || u.viewportChanged || parsed) this.decorations = headingLines(u.view);
		}
	},
	{ decorations: (plugin) => plugin.decorations }
);

/** The renumber goes in the indent's transaction so one undo reverts both.
    Vim's `>`/`<` dispatch the same user events as indentMore/indentLess. */
function renumbered(tr: Transaction): TransactionSpec | TransactionSpec[] {
	if (!tr.isUserEvent('input.indent') && !tr.isUserEvent('delete.dedent')) return tr;
	const fixes = renumberShift(tr.startState.doc.toString(), tr.newDoc.toString());
	if (!fixes.length) return tr;
	const digits = fixes.map(({ line, span, num }) => {
		const at = tr.newDoc.line(line + 1).from;
		return { from: at + span.from, to: at + span.to, insert: num };
	});
	// A spec array, not startState.update, which would run this filter again on
	// its own output.
	return [tr, { changes: digits, sequential: true }];
}

export const renumbering: Extension = EditorState.transactionFilter.of(renumbered);

/** A blank line, or one that starts with a list marker or a `>`. */
const MARKUP = /^\s*(?:$|>|(?:[-*+]|\d+[.)])(?:\s|$))/;

// with `nonTightLists` on, Enter in an empty second item opens a blank
// line above it instead of ending the list
const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

export function markdownBase(ink?: Ink): Extension {
	return [
		markdown({ addKeymap: false }),
		Prec.high(
			keymap.of([
				{
					key: 'Enter',
					run: (view) => {
						const { doc, selection } = view.state;
						// under a list item, `continueMarkup` takes text no longer than the
						// item's marker for an empty item, and deletes it
						return MARKUP.test(doc.lineAt(selection.main.head).text) && continueMarkup(view);
					}
				},
				{ key: 'Backspace', run: deleteMarkupBackward }
			])
		),
		syntaxHighlighting(mdHighlight, { fallback: true }),
		EditorView.lineWrapping,
		// for prose, where the markup Enter declines. KeepIndent, because
		// insertNewlineAndIndent opens two lines inside `[]`.
		Prec.low(keymap.of([{ key: 'Enter', run: insertNewlineKeepIndent }])),
		ink ? authorLinks(ink) : []
	];
}

export interface SessionBinding {
	extensions: Extension;
	/** The mount must `undoManager?.destroy()` when the session ends. */
	undoManager: Y.UndoManager | null;
}

/**
 * With `collab`, the buffer is the note's live doc and must open as
 * `text.toString()`. Undo is `shared`, or else a Y.UndoManager over this
 * session's edits; CM history would also undo a peer's typing. Without
 * `collab`, the caller commits the buffer. A peer whose caret is `outside`
 * isn't drawn.
 */
export function sessionBinding(
	collab?: CollabTarget,
	shared?: Y.UndoManager,
	outside?: Outside
): SessionBinding {
	if (!collab) {
		return { extensions: [history(), keymap.of(historyKeymap)], undoManager: null };
	}
	// every editor's typing is this device's edit
	collab.history?.addTrackedOrigin(YSyncConfig);
	// the app walks the note's history, and moves the editor with it
	if (shared) {
		return {
			extensions: [
				yCollab(collab.text, null, { undoManager: false }),
				peerSelections(collab, outside)
			],
			undoManager: null
		};
	}
	const undoManager = new Y.UndoManager(collab.text);
	return {
		extensions: [
			// No awareness; peerSelections draws other people instead.
			yCollab(collab.text, null, { undoManager }),
			peerSelections(collab, outside),
			keymap.of(yUndoManagerKeymap),
			// OS-level undo (iOS's three-finger swipe, a context-menu Undo) arrives
			// as beforeinput historyUndo/historyRedo, which CodeMirror only sends to
			// its own history().
			Prec.highest(
				EditorView.domEventHandlers({
					beforeinput: (e) => {
						if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return false;
						e.preventDefault();
						if (e.inputType === 'historyUndo') undoManager.undo();
						else undoManager.redo();
						return true;
					}
				})
			)
		],
		undoManager
	};
}

class Gap extends WidgetType {
	override eq() {
		return true;
	}
	toDOM() {
		const row = document.createElement('div');
		row.append(document.createElement('br'));
		return row;
	}
}

const gap = Decoration.widget({ widget: new Gap(), side: -1 });

/** The newlines not yet written above the new block at `at`, which ends at
    `to`. */
function owed(doc: Text, at: number, to: number): string {
	return to === at ? leadOf(doc.sliceString(0, at)) : '';
}

/** While the lead is owed, a change at `at` that doesn't open with the lead
    is a peer's text at the end of the block above, and `at` maps past it; one
    that does is the block's input or redo, and `at` stays before it. */
export function mapAt(tr: Transaction, at: number, to: number): number {
	const lead = owed(tr.startState.doc, at, to);
	let below = false;
	tr.changes.iterChanges((from, _to, _fromB, _toB, text) => {
		below ||= from === at && !text.sliceString(0, lead.length).startsWith(lead);
	});
	return tr.changes.mapPos(at, below ? 1 : -1);
}

/** `line` counts the lead's newlines whether or not they're written yet. */
export function apartStart(doc: Text, at: number): { pos: number; line: number } {
	const lead = leadOf(doc.sliceString(0, at));
	const written = doc.sliceString(at, at + lead.length) === lead;
	return { pos: written ? at + lead.length : at, line: doc.lineAt(at).number - 1 + lead.length };
}

/** The newlines that the first input at `at` writes after its text, so that
    a block starting on the next line, or at `at` itself, stays a block. */
export function tailOf(doc: Text, at: number): string {
	const line = doc.lineAt(at);
	if (line.to > at) return /\S/.test(line.text) ? '\n\n' : '';
	return line.number < doc.lines && /\S/.test(doc.line(line.number + 1).text) ? '\n' : '';
}

/**
 * A new block opened at `at`, the end of the block above it, or the note's
 * start. The editor writes the newlines that set it apart with the first
 * input there, not before. `show` draws the gap while the lead is unwritten
 * and the caret is at `at`, for a mount that shows the text above. `end` is
 * where the new block's text ends, for a mount that hides the text below.
 */
export function apart(
	at: number,
	show = false,
	end = (state: EditorState) => state.doc.length
): Extension {
	const pos = StateField.define<number>({
		create: () => at,
		update: (p, tr) => mapAt(tr, p, end(tr.startState))
	});
	const shut = StateEffect.define<null>();
	/** False once Backspace took the caret back to the block above, until the
	    new block has text again. */
	const open = StateField.define<boolean>({
		create: () => true,
		update: (on, tr) => {
			if (tr.effects.some((e) => e.is(shut))) return false;
			if (!show || !tr.docChanged) return on;
			const p = tr.startState.field(pos);
			const before = tr.startState.doc.length;
			if (tr.newDoc.length > mapAt(tr, p, before)) return true;
			// deleting the block's text and its lead also closes it, or the gap is drawn again
			const typed = tr.isUserEvent('input') || tr.isUserEvent('delete');
			return on && !(typed && before > p);
		}
	});
	const lead = (state: EditorState) =>
		state.field(open) ? owed(state.doc, state.field(pos), end(state)) : '';
	const waiting = (state: EditorState) =>
		state.selection.main.head === state.field(pos) && lead(state) !== '';
	const close = (view: EditorView) => {
		const { state } = view;
		if (!state.selection.main.empty || !waiting(state)) return false;
		// a note that ends in a newline has the caret a line below its last block
		const anchor = state.doc.sliceString(0, state.field(pos)).trimEnd().length;
		view.dispatch({ effects: shut.of(null), selection: { anchor } });
		return true;
	};
	return [
		pos,
		open,
		EditorState.transactionFilter.of((tr) => {
			if (!tr.docChanged) return tr;
			const p = tr.startState.field(pos);
			// a redo already restores the lead its undo removed; a waiting caret moves
			// past a peer's text inserted at `pos`
			if (!tr.isUserEvent('input')) {
				const at = mapAt(tr, p, end(tr.startState));
				if (!waiting(tr.startState) || at === tr.changes.mapPos(p, -1)) return tr;
				return [tr, { selection: { anchor: at }, sequential: true }];
			}
			const owes = lead(tr.startState);
			let insert = '';
			let opens = false;
			tr.changes.iterChanges((from, _to, _fromB, _toB, text) => {
				if (from !== p) return;
				opens = true;
				// the newlines an input opens with count toward the lead
				insert = owes.slice(text.sliceString(0, owes.length).search(/[^\n]|$/));
			});
			if (!opens || !tr.startState.field(open) || end(tr.startState) !== p) return tr;
			const tail = tailOf(tr.startState.doc, p);
			if (!insert && !tail) return tr;
			// a spec after `tr` maps its insertion at `p` after the input's text
			return [{ changes: { from: p, insert } }, tr, { changes: { from: p, insert: tail } }];
		}),
		// markdown's Enter would continue the list above the new block
		Prec.highest(keymap.of([{ key: 'Enter', run: (v) => waiting(v.state) }])),
		show
			? [
					EditorView.decorations.compute([pos, open, 'doc', 'selection'], (state) =>
						waiting(state) ? Decoration.set(gap.range(state.field(pos))) : Decoration.none
					),
					// CodeMirror replays a soft keyboard's Backspace as this key, so no beforeinput handler is needed
					Prec.highest(
						keymap.of(
							['Backspace', 'Alt-Backspace', 'Mod-Backspace'].map((key) => ({ key, run: close }))
						)
					)
				]
			: []
	];
}
