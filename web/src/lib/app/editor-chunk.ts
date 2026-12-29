// The editors are lazy chunks, only reached through this loader. It must not
// import CodeMirror except as types, or importing it would pull the chunk.

import { dropRejection } from './errors';
import { prefs } from './prefs.svelte';

import type { CollabTarget } from './editor-core';

export type { BlockEditorHandle, BlockEditorOpts, BlockIntent, EditorRange } from './block-editor';
export type { EditorHandle, EditorMode, EditorOpts } from './editor';
export type { CollabTarget } from './editor-core';
export type { ParaEditorOpts } from './para-editor';

/** A doc that isn't ready is empty, and one with a pending save lacks its
    edit, so a buffer bound to either wouldn't show the body. */
export function collabTargetOf(
	live:
		| {
				readonly writable: boolean;
				readonly content: CollabTarget['text'];
				readonly awareness: CollabTarget['awareness'];
				readonly history?: { readonly um: NonNullable<CollabTarget['history']> };
		  }
		| null
		| undefined
): CollabTarget | null {
	return live?.writable
		? { text: live.content, awareness: live.awareness, history: live.history?.um }
		: null;
}

/**
 * A chunk fetch fails offline, or after a deploy renames the hashed file under
 * an open page.
 */
export function retryable<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | null = null;
	return () =>
		(pending ??= load().catch((err: unknown) => {
			pending = null;
			throw err;
		}));
}

export const loadEditor = retryable(() => import('./editor'));

/** The modeless block editor: CodeMirror without vim. */
export const loadBlockEditor = retryable(() => import('./block-editor'));

/** The justified paragraph editor: a contenteditable set by Knuth-Plass. */
export const loadParaEditor = retryable(() => import('./para-editor'));

export function warmOnIdle(load: () => Promise<unknown>) {
	const idle =
		typeof requestIdleCallback === 'function'
			? requestIdleCallback
			: (f: () => void) => setTimeout(f, 300);
	idle(() => void load().catch(dropRejection('warm-up; the next real caller retries')));
}

/** A paragraph set before the hyphenation patterns load is set again when
    they do, and its lines move. */
export function warmHyphens() {
	if (prefs.justify === 'kp-hyphen')
		warmOnIdle(() => import('$lib/notes/kp.svelte').then((m) => void m.kpHyphen.get()));
}

/** CodeMirror measures character width at mount, and again only when
    `document.fonts.ready` settles, which on an open page it already has.
    Nothing else paints in --mono-edit, so without this the face would swap
    in after the mount measured the fallback. */
function warmEditorFont() {
	const face = getComputedStyle(document.documentElement).getPropertyValue('--mono-edit').trim();
	if (!face) return;
	// markdown headings and strong use the 600 cut
	for (const weight of [400, 600]) {
		document.fonts
			.load(`${weight} 1rem ${face}`)
			.catch(dropRejection('font warm-up; the face still loads on demand'));
	}
}

export function warmEditor() {
	warmOnIdle(loadEditor);
	warmOnIdle(loadBlockEditor);
	if (prefs.justify !== 'off') warmOnIdle(loadParaEditor);
	warmOnIdle(async () => warmEditorFont());
}
