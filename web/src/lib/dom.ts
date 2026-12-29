import { prefs } from '$lib/app/prefs.svelte';

/** Use instead of `e.target as HTMLElement`. `CheckGlyph` is an inline `<svg>`,
    which is an Element but not an HTMLElement, and `document` is neither. */
export function targetEl(e: Event): Element | null {
	return e.target instanceof Element ? e.target : null;
}

/** keys.ts ignores keys aimed at a text field, and in WebKit a click on a
    button leaves the field focused. On window mousedown so element handlers
    run first; a tag suggestion keeps the field focused by canceling mousedown. */
export function releaseField(e: MouseEvent): void {
	const field = document.activeElement;
	const onField = targetEl(e)?.closest('input, textarea, select, [contenteditable]') != null;
	const textual = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
	if (textual && !onField && !e.defaultPrevented) field.blur();
}

/** Every surface that has an exit must handle both Escape and Ctrl-C. Off a
    Mac with Vim keys off, Ctrl-C copies instead. */
export function isEscChord(e: KeyboardEvent): boolean {
	const ctrlC = e.ctrlKey && e.key === 'c' && (isMac() || prefs.vim !== 'off');
	return e.key === 'Escape' || ctrlC;
}

export function hasMod(e: KeyboardEvent): boolean {
	return isMac() ? e.metaKey && !e.ctrlKey : e.metaKey !== e.ctrlKey;
}

/** Must open the palette from every surface, overlays included. */
export function isPaletteChord(e: KeyboardEvent): boolean {
	return !e.altKey && ((hasMod(e) && !e.shiftKey && e.key === 'k') || (e.ctrlKey && e.key === 'f'));
}

export function isSettingsChord(e: KeyboardEvent): boolean {
	return hasMod(e) && !e.altKey && e.key === ',';
}

/** Must work from every surface, because a press on the nav's button closes a
    menu. */
export function isReportChord(e: KeyboardEvent): boolean {
	return hasMod(e) && !e.altKey && e.key === '.';
}

/** With Vim keys off, a handler that stops an editor's keys from reaching
    keys.ts must let these through, or they can't open their overlay. */
export function isOverlayChord(e: KeyboardEvent): boolean {
	// on a Mac, Ctrl-F moves the caret
	const caret = isMac() && e.ctrlKey;
	return !caret && !e.isComposing && (isPaletteChord(e) || isSettingsChord(e));
}

export function isSelectAllChord(e: KeyboardEvent): boolean {
	const mod = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
	return mod && !e.altKey && !e.shiftKey && e.key === 'a';
}

/** ⌘Z, or ⌘⇧Z to redo. A surface with its own history must handle it, or the
    key falls through to handleKeydown and undoes the note body. */
export function isUndoChord(e: KeyboardEvent): boolean {
	return e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'z';
}

export function isMac(): boolean {
	return /Mac|iP(hone|ad|od)/.test(navigator.platform);
}

/** On a Mac, Ctrl-Y yanks rather than redoes. */
export function undoDir(e: KeyboardEvent): 'undo' | 'redo' | null {
	if (isUndoChord(e)) return e.shiftKey ? 'redo' : 'undo';
	if (isMac() || !e.ctrlKey || e.metaKey || e.altKey) return null;
	const key = e.key.toLowerCase();
	if (key === 'z') return e.shiftKey ? 'redo' : 'undo';
	return key === 'y' && !e.shiftKey ? 'redo' : null;
}

/** `keep` must only drop characters, one by one, or keepChars misplaces the
    caret. */
export function keepChars(field: HTMLInputElement, keep: (s: string) => string): string {
	const value = field.value;
	const kept = keep(value);
	if (kept !== value) {
		const caret = keep(value.slice(0, field.selectionStart ?? value.length)).length;
		field.value = kept;
		field.setSelectionRange(caret, caret);
	}
	return kept;
}

/** Svelte checks `currentTarget` against the element the handler is bound to,
    which a cast doesn't. Only valid during the dispatch. */
export type WithTarget<E extends Event, T extends HTMLElement> = E & { currentTarget: T };
