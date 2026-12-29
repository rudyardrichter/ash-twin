// This module must not import CodeMirror (an `import type` is erased), so
// importing it doesn't load the editor.

import { retryable, warmOnIdle } from './editor-chunk';

export type { MobileEditorHandle, MobileEditorOpts } from './mobile-editor';

type MobileEditorModule = typeof import('./mobile-editor');

let mod: MobileEditorModule | null = null;

export const loadMobileEditor = retryable(() => import('./mobile-editor').then((m) => (mod = m)));

/** iOS only raises the software keyboard for a focus() inside the tap's user
    activation, so an edit tap must mount synchronously when it can; awaiting
    even a settled promise leaves the gesture. */
export function mobileEditorNow(): MobileEditorModule | null {
	return mod;
}

export function warmMobileEditor() {
	warmOnIdle(loadMobileEditor);
}
