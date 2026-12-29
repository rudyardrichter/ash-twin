// A `.kp-cont` anchor is the tail of a link the justifier split across lines,
// so only the first part counts.

import { app } from './state.svelte';

const LINKS_SEL =
	'.body a.wikilink:not(.kp-cont), .body a.extlink:not(.kp-cont), .backlinks a.wikilink';

export function linksIn(scope: string): HTMLAnchorElement[] {
	const sel = LINKS_SEL.split(', ')
		.map((s) => `${scope} ${s}`)
		.join(', ');
	return [...document.querySelectorAll<HTMLAnchorElement>(sel)];
}

export const focusedLinks = () => linksIn('.pane.focused');

/** Opens `href` as a click on NotePane's extlink anchor does. Keep target and
    rel in step with that anchor. */
export function openExternal(href: string) {
	const a = document.createElement('a');
	a.href = href;
	a.target = '_blank';
	a.rel = 'noopener noreferrer';
	// Firefox only navigates a synthesized link while it's in the document.
	document.body.append(a);
	a.click();
	a.remove();
}

export function activateLink(a: HTMLAnchorElement | undefined, replace = false) {
	if (!a) return;
	if (a.dataset.title) app.followTitle(a.dataset.title, replace);
	else a.click();
}

/** Pass `links` to reuse one enumeration within a keystroke. */
export function applyLinkHighlight(links?: HTMLAnchorElement[]) {
	document.querySelectorAll('a.linkhl').forEach((a) => a.classList.remove('linkhl'));
	if (app.linkIdx < 0) return;
	(links ?? focusedLinks())[app.linkIdx]?.classList.add('linkhl');
}

export function cycleLink(d: 1 | -1) {
	const links = focusedLinks();
	if (!links.length) return;
	app.linkIdx = (app.linkIdx + d + links.length) % links.length;
	applyLinkHighlight(links);
}
