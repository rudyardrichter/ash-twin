// Don't add drawSelection; touch selection (magnifier, caret handles,
// long-press) is the platform's, and a painted caret would conflict with it.
//
// Each route that mounts it sets the type and spacing, next to the textarea
// rule this editor must match.

import { EditorState } from '@codemirror/state';
import { EditorView, placeholder, tooltips } from '@codemirror/view';

import { pasteMedia, type PasteTarget } from '$lib/blobs/paste';
import { keysSurelyDown, visibleBand } from '$lib/mobile/keyboard';

import { wikilinkCompletion } from './complete';
import type { Ink } from './author-links';
import {
	apart,
	headingSizes,
	markdownBase,
	sessionBinding,
	type CollabTarget
} from './editor-core';
import type { LinkSource } from './link-complete';
import { listItems } from './mobile-editor-lists';

export interface MobileEditorHandle {
	focus(): void;
	/** CodeMirror only scrolls the caret into view on its own after a
	    transaction. */
	reveal(): void;
	append(text: string): void;
	destroy(): void;
}

export type MobileEditorOpts = {
	completions?: LinkSource;
	ink?: Ink;
	paste: PasteTarget;
	anchor?: number;
	/** Open a new paragraph at the end, in place of the anchor. */
	apart?: boolean;
} & (
	| {
			collab: CollabTarget;
	  }
	| {
			collab?: undefined;
			doc?: string;
			/** The buffer, after every change. It's the only copy of what was
			    typed, so persist it on each call. */
			onInput: (text: string) => void;
	  }
);

const THEME = EditorView.theme({
	'&': { backgroundColor: 'transparent', height: '100%' },
	'&.cm-focused': { outline: 'none' },
	// base.css's 16px floor against iOS focus zoom only covers input, select
	// and textarea. The page's rule outranks this one and sets the size.
	'.cm-scroller': { fontSize: 'max(16px, 1rem)', overflow: 'auto', overscrollBehavior: 'contain' },
	'.cm-line': { padding: '0' },
	// Must match the heading sizes of Md.svelte (the read view), with the
	// scroller's floor.
	'.cm-h': {
		fontFamily: 'var(--serif-h)',
		fontSize: 'max(16px, calc(1.115625rem * var(--heading-scale)))',
		lineHeight: '1.3'
	},
	'.cm-h1': { fontSize: 'max(16px, calc(1.328125rem * var(--heading-scale)))' },
	'.cm-h2': { fontSize: 'max(16px, calc(1.221875rem * var(--heading-scale)))' }
});

/** Must come before `wikilinkCompletion` in the extension array. These
    selectors tie with `wikilinkCompletion`'s theme, and the view mounts style
    modules in reverse, so the earlier extension wins. */
const TOUCH_COMPLETION = EditorView.theme({
	'.cm-tooltip.cm-tooltip-autocomplete > ul': { maxWidth: '90vw' },
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
		padding: '9px 10px',
		minHeight: 'var(--tap-target)',
		alignItems: 'center'
	}
});

/** The strip above the keys, in client coordinates. iOS leaves the reveal pan
    out of `getBoundingClientRect`, so both edges leave it out too. The library's
    default is the layout viewport, which an overlaying keyboard doesn't shrink. */
function keyboardSpace() {
	const band = visibleBand();
	const doc = document.documentElement;
	return {
		top: 0,
		left: 0,
		// clientHeight is wrong while the keys are up; iOS moves it onto the
		// visual viewport.
		bottom: band.bottom === Infinity ? doc.clientHeight : band.bottom - band.top,
		right: doc.clientWidth
	};
}

export function mountMobileEditor(parent: HTMLElement, opts: MobileEditorOpts): MobileEditorHandle {
	const binding = sessionBinding(opts.collab);
	const plain = opts.collab ? null : opts;
	const doc = opts.collab?.text.toString() ?? plain?.doc ?? '';
	const view = new EditorView({
		parent,
		state: EditorState.create({
			doc,
			extensions: [
				listItems,
				markdownBase(opts.ink),
				headingSizes,
				// The software keyboard's Return must still open a line while the popup
				// is up, and a hardware keyboard's Enter sends the same keydown.
				opts.completions
					? [
							TOUCH_COMPLETION,
							wikilinkCompletion(opts.completions, { keys: keysSurelyDown }),
							// CodeMirror forces tooltips to `position: absolute` on iOS, and the
							// route clips the editor box, so a popup inside it would be cut off.
							tooltips({ parent: document.body, tooltipSpace: keyboardSpace })
						]
					: [],
				binding.extensions,
				plain
					? EditorView.updateListener.of((u) => {
							if (u.docChanged) plain.onInput(u.state.doc.toString());
						})
					: [],
				opts.apart ? apart(doc.length, true) : [],
				placeholder('write…'),
				THEME,
				EditorView.contentAttributes.of({ autocapitalize: 'sentences' }),
				pasteMedia(opts.paste)
			]
		})
	});
	const end = view.state.doc.length;
	// with `apart`, a peer may have moved the doc's end since the route read
	// its anchor
	const anchor = opts.apart ? end : Math.min(opts.anchor ?? 0, end);
	if (anchor > 0) {
		// `y: 'start'`, not `'nearest'`; the keyboard would cover a caret near the
		// bottom.
		view.dispatch({
			selection: { anchor },
			effects: EditorView.scrollIntoView(anchor, { y: 'start', yMargin: 12 })
		});
	}

	return {
		focus: () => view.focus(),
		reveal: () =>
			view.dispatch({
				effects: EditorView.scrollIntoView(view.state.selection.main.head, {
					y: 'nearest',
					yMargin: 24
				})
			}),
		append: (text) => {
			const end = view.state.doc.length;
			view.dispatch({ changes: { from: end, insert: text } });
		},
		destroy: () => {
			binding.undoManager?.destroy();
			view.destroy();
		}
	};
}
