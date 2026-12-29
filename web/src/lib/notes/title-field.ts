// Applies title.ts's rule wherever a person supplies a title.

import { notice } from '$lib/app/notice.svelte';

import { cleanTitle, TITLE_CHARS_NOTICE } from './title';

export function takeTitle(typed: string): string {
	const { title, dropped } = cleanTitle(typed);
	if (dropped) notice.flash(TITLE_CHARS_NOTICE);
	return title;
}

/**
 * The same for a field, for a binding's setter to assign. The browser puts
 * the caret at the end of an assigned value, so this sets the caret itself.
 */
export function takeFieldTitle(el: HTMLInputElement | undefined, typed: string): string {
	const title = takeTitle(typed);
	const at = el?.selectionStart ?? null;
	if (el && at !== null && title !== typed) {
		const caret = cleanTitle(typed.slice(0, at)).title.length;
		el.value = title;
		el.setSelectionRange(caret, caret);
	}
	return title;
}
