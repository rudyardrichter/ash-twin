// This module should only import CodeMirror and pure helpers.

import {
	autocompletion,
	completionKeymap,
	completionStatus,
	ifNotIn,
	insertCompletionText,
	moveCompletionSelection,
	type Completion,
	type CompletionContext,
	type CompletionResult
} from '@codemirror/autocomplete';
import { Prec, type Extension } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin } from '@codemirror/view';

import { targetEl } from '$lib/dom';
import { ageSince } from '$lib/notes/age';

import {
	boostAt,
	linkInsert,
	linkQuery,
	linkTargets,
	offersNew,
	OPEN_LINK,
	rankTargets,
	THIS_LINK_ONLY,
	type LinkSource,
	type LinkTarget
} from './link-complete';

export { boostAt };

/** A stray `]` is left alone (`[[Title]]]`). */
function applyTitle(
	view: EditorView,
	completion: Completion,
	from: number,
	to: number,
	fresh = false
) {
	const after = view.state.sliceDoc(to, view.state.doc.lineAt(to).to);
	const { back, drop, insert } = linkInsert(after, completion.label, fresh);
	view.dispatch(insertCompletionText(view.state, insert, from - back, to + drop));
}

const applyNew = (view: EditorView, completion: Completion, from: number, to: number) =>
	applyTitle(view, completion, from, to, true);

/** Call once per popup, then pass each query to the function it returns. */
export function titleOptions(
	targets: readonly LinkTarget[],
	now: number,
	newTitle = false
): (query: string) => Pick<CompletionResult, 'options' | 'getMatch'> {
	const age = ageSince(now);
	// The library keeps the selected row by object identity.
	const built = new Map<LinkTarget, Completion>();
	return (query) => {
		const matched = new Map<Completion, number[]>();
		const ranked = rankTargets(query, targets);
		const options = ranked.map(({ target, ranges }) => {
			let option = built.get(target);
			if (!option) {
				option = { label: target.title, detail: age(target.t), apply: applyTitle };
				built.set(target, option);
			}
			matched.set(option, ranges.flat());
			return option;
		});
		if (newTitle && offersNew(query, ranked))
			options.push({ label: query, detail: 'new', apply: applyNew });
		return { options, getMatch: (c) => matched.get(c) ?? [] };
	};
}

/** Selectors include `.cm-tooltip` to outrank the library's base theme on
    specificity, whatever the extension order. */
const THEME = EditorView.theme({
	'.cm-tooltip.cm-tooltip-autocomplete': {
		background: 'var(--surface)',
		border: '1px solid var(--hairline)',
		borderRadius: '4px',
		boxShadow: '0 5px 16px -7px var(--sheet-shadow)',
		padding: '4px'
	},
	// The base theme sizes the list, not the tooltip (a 250px floor).
	'.cm-tooltip.cm-tooltip-autocomplete > ul': {
		fontFamily: 'var(--sans)',
		minWidth: '220px',
		maxWidth: '420px'
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
		display: 'flex',
		gap: '14px',
		alignItems: 'baseline',
		padding: '3px 8px',
		borderRadius: '3px'
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
		background: 'var(--cursorbg)',
		color: 'inherit'
	},
	'.cm-tooltip.cm-tooltip-autocomplete .cm-completionLabel': {
		flex: '1',
		font: '400 calc(13px * var(--ui-scale)) var(--sans)',
		overflow: 'hidden',
		textOverflow: 'ellipsis'
	},
	'.cm-tooltip.cm-tooltip-autocomplete .cm-completionMatchedText': {
		fontWeight: '600',
		textDecoration: 'none'
	},
	'.cm-tooltip.cm-tooltip-autocomplete .cm-completionDetail': {
		margin: '0',
		font: '400 calc(11px * var(--ui-scale)) var(--mono)',
		fontStyle: 'normal',
		color: 'var(--muted)'
	}
});

/** Keeps a mousedown on the popup's padding or border from blurring the
    editor, which would end the session mid-link. The `ul` is left alone so
    its scrollbar can be dragged. Listens on the document because the mobile
    editor parents the tooltip to `document.body`. */
const holdFocus = ViewPlugin.fromClass(
	class {
		onDown = (e: MouseEvent) => {
			const t = targetEl(e);
			if (t?.closest('.cm-tooltip-autocomplete') && t.nodeName !== 'UL' && !t.closest('li'))
				e.preventDefault();
		};
		constructor() {
			document.addEventListener('mousedown', this.onDown);
		}
		destroy() {
			document.removeEventListener('mousedown', this.onDown);
		}
	}
);

/**
 * Not a `keymap`, which can't run before vim's keydown plugin at
 * Prec.default. With no popup open it returns false, so `<C-j>` leaves
 * INSERT (editor.ts maps it to `<Esc>`).
 */
export function walkCompletion(view: EditorView, e: KeyboardEvent): boolean {
	// CapsLock reports `J` for an unshifted `j`.
	const key = e.key.toLowerCase();
	const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
	const down = ctrl && (key === 'n' || key === 'j');
	const up = ctrl && (key === 'p' || key === 'k');
	// Not `!== null`; the status is "pending" for ~100 ms after any typed
	// character, popup or not, and `<C-j>` would stop exiting INSERT.
	const open = completionStatus(view.state) === 'active';
	if (open && (down || up)) {
		moveCompletionSelection(down)(view);
		return true;
	}
	return false;
}

export interface CompletionOpts {
	/** True while the popup may open. Vim dispatches every edit, NORMAL's `x`
	    included, as `input.type.compose`, which the library counts as typing;
	    this keeps the popup to INSERT. */
	active?: () => boolean;
	/** Whether the popup's keymap is bound. */
	keys?: boolean | (() => boolean);
	/** Offer the typed title as the last row when no note has that title. */
	newTitle?: boolean;
}

export function wikilinkCompletion(
	source: LinkSource,
	{ active, keys = true, newTitle = false }: CompletionOpts = {}
): Extension {
	const titles = (context: CompletionContext): CompletionResult | null => {
		if (active && !active()) return null;
		const match = context.matchBefore(OPEN_LINK);
		if (!match) return null;
		const line = context.state.doc.lineAt(context.pos);
		const at = context.pos - line.from;
		const q = linkQuery(line.text.slice(0, at), line.text.slice(at));
		if (!q && !context.explicit) return null;
		const now = Date.now();
		const rank = titleOptions(linkTargets(source.notes(), source.self, now), now, newTitle);
		const result = (from: number, query: string): CompletionResult => ({
			from,
			...rank(query),
			filter: false,
			// checks for the brackets; the title alone would match once a backspace deletes them
			update: (_, from, to, { state }) => {
				const text = state.sliceDoc(from, to);
				const ok = text.length > 0 && from > 1 && THIS_LINK_ONLY.test(state.sliceDoc(from - 2, to));
				return ok ? result(from, text) : null;
			}
		});
		return result(match.from + 2, q?.query ?? '');
	};
	const gate = typeof keys === 'function' ? keys : null;
	return [
		autocompletion({
			override: [ifNotIn(['InlineCode', 'FencedCode', 'CodeBlock', 'CodeText'], titles)],
			icons: false,
			defaultKeymap: keys === true
		}),
		gate
			? Prec.highest(
					keymap.of(
						completionKeymap.map((b) => ({ ...b, run: (v) => gate() && (b.run?.(v) ?? false) }))
					)
				)
			: [],
		THEME,
		holdFocus
	];
}
