// codemirror-vim runs every motion, and nothing here should reimplement one.
//
// A chord that vim doesn't bind belongs in its surface's keymap. One
// that vim binds (Esc, `<C-j>`) must go through the Prec.highest keydown
// handler in `mountEditor`, as a function the surface exports that returns false
// while the surface is closed. Never add a second Prec.highest handler; the two
// would run in extension-array order.

import { acceptCompletion, closeCompletion, completionStatus } from '@codemirror/autocomplete';
import { indentLess, indentMore, isolateHistory } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { EditorState, Prec } from '@codemirror/state';
import { drawSelection, EditorView, layer, RectangleMarker, tooltips } from '@codemirror/view';
import { CodeMirror, getCM, Vim, vim } from '@replit/codemirror-vim';
import type * as Y from 'yjs';

import { pasteMedia, type PasteTarget } from '$lib/blobs/paste';
import { isEscChord } from '$lib/dom';

import { walkCompletion, wikilinkCompletion } from './complete';
import type { Ink } from './author-links';
import {
	headingSizes,
	markdownBase,
	renumbering,
	sessionBinding,
	type CollabTarget
} from './editor-core';
import type { LinkSource } from './link-complete';

/** Vim's visual mode counts as `normal`. */
export type EditorMode = 'normal' | 'insert' | 'replace';

// Without the `operatorPending` and `visual` maps, `dH` and `vHd` fall through
// to vim's linewise `H` and delete every line from the top of the view to the
// cursor.
for (const ctx of ['normal', 'operatorPending', 'visual']) {
	Vim.map('H', '^', ctx);
	Vim.map('L', '$', ctx);
}

Vim.map('<C-j>', '<C-e>', 'normal');
Vim.map('<C-k>', '<C-y>', 'normal');
Vim.map('<C-j>', '<Esc>', 'insert');

// Vim's `u`/`<C-r>` call CodeMirror's history, which would also revert a collab
// peer's edits.
const yUndoOf = new WeakMap<EditorView, Y.UndoManager>();
for (const dir of ['undo', 'redo'] as const) {
	Vim.defineAction(dir, (cm, args) => {
		const um = yUndoOf.get(cm.cm6);
		for (let n = Math.max(1, args.repeat ?? 1); n > 0; n--) {
			if (um) um[dir]();
			else CodeMirror.commands[dir](cm);
		}
		// Collapse the selection the undo restored, or vim enters VISUAL on the
		// next key. In NORMAL a cursor past the last character makes the next
		// character-wise command do nothing.
		const c = cm.getCursor('start');
		cm.setCursor(c.line, Math.min(c.ch, Math.max(0, cm.getLine(c.line).length - 1)));
	});
}

interface VimInputState {
	operator?: string | null;
	registerName?: string | null;
	keyBuffer: string[];
	prefixRepeat: string[];
	motionRepeat: string[];
}

interface VimCM {
	state: {
		vim: {
			insertMode: boolean;
			visualMode: boolean;
			expectLiteralNext?: boolean;
			inputState: VimInputState;
		};
	};
	on(type: 'vim-mode-change', f: (e: { mode: string }) => void): void;
	/** Raised before a NORMAL command changes the text, after a `:` command, and
	    in INSERT on each key. */
	on(type: 'vim-command-done', f: () => void): void;
}

function vimOf(cm: CodeMirror | null): VimCM | null {
	return cm as unknown as VimCM | null;
}

export interface EditorHandle {
	/** The live buffer, for a session that must be ended from outside. */
	buffer(): string;
	destroy(): void;
}

export interface EditorOpts {
	doc: string;
	caret: number;
	/** The edit that `o`/`O`/`c` imply, dispatched after mount so `u` can revert
	    it. `doc` is the body before it. */
	seed?: { from: number; to: number; insert: string };
	/** Goes in at the caret, after the seed. */
	typed?: string;
	/** With it, `doc` must be `text.toString()` at mount. Without it the buffer
	    is plain and is committed whole at exit. */
	collab?: CollabTarget;
	completions?: LinkSource;
	ink?: Ink;
	paste: PasteTarget;
	/** The Spellcheck setting; on when omitted. */
	spellcheck?: boolean;
	onMode(mode: EditorMode): void;
	/** Called with the note's text on Esc from NORMAL, or on a blur that isn't a
	    window or tab switch. */
	onExit(body: string): void;
}

function pending(vs: VimCM['state']['vim']): boolean {
	const i = vs.inputState;
	return !!(
		i.operator ||
		i.registerName ||
		i.keyBuffer.length ||
		i.prefixRepeat.length ||
		i.motionRepeat.length
	);
}

/**
 * Vim would discard a half-typed command in NORMAL and report Esc unhandled
 * either way, so this must run before vim. The reset copies vim's
 * `clearInputState`; `InputState` isn't exported, so it's built from the
 * instance's constructor.
 */
function escape(view: EditorView, onExit: (body: string) => void): boolean {
	const vs = vimOf(getCM(view))?.state.vim;
	if (!vs) return false;
	if (vs.insertMode || vs.visualMode) {
		closeCompletion(view);
		return false;
	}
	if (pending(vs)) {
		const InputState = vs.inputState.constructor as new () => VimInputState;
		vs.inputState = new InputState();
		vs.expectLiteralNext = false;
		return true;
	}
	onExit(view.state.doc.toString());
	return true;
}

/**
 * The key is consumed even when it does nothing, because the browser would
 * move focus and the blur ends the session.
 */
function tab(view: EditorView, e: KeyboardEvent, mode: EditorMode): boolean {
	if (mode === 'normal' || e.ctrlKey || e.altKey || e.metaKey) return false;
	e.preventDefault();
	// An open popup takes Tab even when acceptCompletion returns false, as it does
	// for `interactionDelay` after the popup opens. The status is 'pending' after
	// any typed character, popup or not, so compare with 'active'.
	if (!e.shiftKey && completionStatus(view.state) === 'active') {
		acceptCompletion(view);
		return true;
	}
	if (mode === 'insert') (e.shiftKey ? indentLess : indentMore)(view);
	return true;
}

/** It must fit in `.cm-content`'s left padding. */
const WRAP_LANE = 18;

/** Every row is one `defaultLineHeight` tall, heading rows too (NotePane's
    `.raw` rules). */
function continuationMarkers(view: EditorView): RectangleMarker[] {
	const lh = view.defaultLineHeight;
	if (!lh) return [];
	const top0 = view.documentPadding.top;
	const marks: RectangleMarker[] = [];
	for (const block of view.viewportLineBlocks) {
		const rows = Math.round(block.height / lh);
		for (let k = 1; k < rows; k++) {
			marks.push(new RectangleMarker('cm-wrapCont', 0, top0 + block.top + k * lh, WRAP_LANE, lh));
		}
	}
	return marks;
}

const wrapContinuation = layer({
	above: false,
	class: 'cm-wrapContLayer',
	update: (u) => u.docChanged || u.viewportChanged || u.geometryChanged,
	markers: continuationMarkers
});

/** Height of the modeline's corner cluster plus its offset from the viewport. */
const CHIP_BAND = 32;

const THEME = EditorView.theme({
	'&': { backgroundColor: 'transparent', height: '100%' },
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': {
		fontFamily: 'var(--mono-edit)',
		fontVariationSettings: 'var(--mono-edit-vf)',
		// A Fira Code ligature spans two cells, so vim's block cursor would cover
		// half a glyph.
		fontVariantLigatures: 'none',
		lineHeight: '1.65',
		overflow: 'auto'
	},
	'.cm-content': { padding: '14px 20px 40px' },
	'.cm-line': { padding: '0' },
	'.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--brass)' },
	// `.cm-vimMode` makes this more specific than vim's `.cm-fat-cursor`
	// rule, which is emitted after this theme.
	'.cm-scroller.cm-vimMode .cm-fat-cursor': { background: 'var(--electric)' },
	// `!important` because vim sets the letter's color as an inline style.
	// Focused only, so vim's blurred rule can make the letter transparent.
	'&.cm-focused .cm-scroller.cm-vimMode .cm-fat-cursor': {
		color: 'var(--surface) !important'
	},
	// --brass would give the --surface letter on it 3.7:1 contrast.
	'&.cm-ashtwin-replace .cm-scroller.cm-vimMode .cm-fat-cursor': {
		background: 'var(--brass-fill)'
	},
	'&:not(.cm-focused) .cm-scroller.cm-vimMode .cm-fat-cursor': {
		background: 'none',
		outline: '1px solid var(--electric)'
	},
	// The focused rule copies the selector of @codemirror/view's base theme; a
	// shorter one loses to it and never paints.
	'& .cm-selectionLayer .cm-selectionBackground': {
		background: 'var(--selectionbg)'
	},
	'&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
		background: 'var(--selectionbg)'
	},
	'.cm-activeLine': { backgroundColor: 'transparent' },
	'.cm-wrapCont': {
		display: 'flex',
		alignItems: 'center',
		justifyContent: 'flex-end',
		paddingRight: '5px',
		fontSize: '0.78em',
		letterSpacing: '-0.06em',
		color: 'color-mix(in srgb, var(--muted) 52%, var(--surface))'
	},
	'.cm-wrapCont::before': { content: '"\\22ef"' }
});

/** An out-of-range selection throws. */
function clampCaret(caret: number, docLength: number): number {
	return Math.max(0, Math.min(caret, docLength));
}

export function mountEditor(parent: HTMLElement, opts: EditorOpts): EditorHandle {
	const binding = sessionBinding(opts.collab);
	let editorMode: EditorMode = 'insert';
	const view = new EditorView({
		parent,
		state: EditorState.create({
			doc: opts.doc,
			selection: { anchor: clampCaret(opts.caret, opts.doc.length) },
			extensions: [
				// Not a keymap, because `keymap` registers its keydown plugin at
				// Prec.default, behind vim's, even when its bindings are Prec.highest.
				Prec.highest(
					EditorView.domEventHandlers({
						keydown: (e, view) => {
							if (e.key === 'Tab') return tab(view, e, editorMode);
							if (walkCompletion(view, e)) {
								e.preventDefault();
								return true;
							}
							if (!isEscChord(e)) return false;
							const handled = escape(view, opts.onExit);
							if (handled) e.preventDefault();
							return handled;
						}
					})
				),
				vim(),
				// CodeMirror ignores CSS scroll-padding when it scrolls the cursor into view.
				EditorView.scrollMargins.of(() => ({ bottom: CHIP_BAND })),
				indentUnit.of('  '),
				renumbering,
				markdownBase(opts.ink),
				EditorView.contentAttributes.of({ spellcheck: String(opts.spellcheck ?? true) }),
				headingSizes,
				opts.completions
					? [
							wikilinkCompletion(opts.completions, { active: () => editorMode !== 'normal' }),
							// The pane clips its overflow, so the popup must stay inside the
							// editor box.
							tooltips({ tooltipSpace: (view) => view.dom.getBoundingClientRect() })
						]
					: [],
				binding.extensions,
				// Vim's block cursor reads this facet too, so 0 stops both cursors
				// blinking.
				drawSelection({ cursorBlinkRate: 0 }),
				wrapContinuation,
				THEME,
				pasteMedia(opts.paste),
				EditorView.domEventHandlers({
					blur: () => {
						if (!document.hasFocus()) return false;
						opts.onExit(view.state.doc.toString());
						return false;
					}
				})
			]
		})
	});

	if (binding.undoManager) yUndoOf.set(view, binding.undoManager);

	const cm = getCM(view);
	vimOf(cm)?.on('vim-mode-change', ({ mode }) => {
		// Vim keeps `cm-vimMode` on in REPLACE, so the block cursor shows there.
		const m: EditorMode = mode === 'insert' || mode === 'replace' ? mode : 'normal';
		editorMode = m;
		// Closes the popup on exits that skip `escape`: `Ctrl-[` and the `<C-j>` map.
		// The microtask keeps the dispatch out of the update vim is reporting from.
		if (m === 'normal') queueMicrotask(() => closeCompletion(view));
		view.dom.classList.toggle('cm-ashtwin-replace', m === 'replace');
		opts.onMode(m);
	});

	// Each command typed is its own undo step, however fast the next one follows.
	// A replayed macro and `:normal` run their commands in one vim operation.
	let lastOp: object | null = null;
	vimOf(cm)?.on('vim-command-done', () => {
		if (editorMode !== 'normal') return;
		const op = cm?.curOp ?? null;
		if (op && op === lastOp) return;
		lastOp = op;
		if (binding.undoManager) binding.undoManager.stopCapturing();
		else view.dispatch({ annotations: isolateHistory.of('before') });
	});

	// Before vim enters INSERT, so vim doesn't record it as part of the insert.
	if (opts.seed) view.dispatch({ changes: opts.seed });

	if (cm) {
		// Enter INSERT through vim, or vim stays in NORMAL and runs the first letter
		// typed as a command. NORMAL clamps the caret off the end of a line, where
		// `A` opens, so it's set again after.
		Vim.handleKey(cm, 'i', 'user');
		view.dispatch({
			selection: { anchor: clampCaret(opts.caret, view.state.doc.length) },
			scrollIntoView: true
		});
	}
	if (opts.typed)
		view.dispatch(view.state.replaceSelection(opts.typed), {
			userEvent: 'input.type',
			scrollIntoView: true
		});
	view.focus();

	return {
		buffer: () => view.state.doc.toString(),
		destroy: () => {
			binding.undoManager?.destroy();
			view.destroy();
		}
	};
}
