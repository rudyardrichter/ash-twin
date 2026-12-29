// One block element per line means a native copy across a line boundary gets
// a newline the source doesn't have. Every rendered line is an exact substring
// of the paragraph's display text (a broken word's hyphen is drawn by CSS), so
// joining the lines, with the space or newline each break consumed, restores
// the text.

/** Buttons (footnote refs, fold counts) are user-select: none, so a native
    copy omits their text too. The phone draws a wikilink as a button, and
    its text is kept. */
function stripButtons(frag: DocumentFragment) {
	for (const b of frag.querySelectorAll('button')) {
		if (b.classList.contains('link')) b.replaceWith(...b.childNodes);
		else (b.closest('sup') ?? b).remove();
	}
}

/** An image has no text, so the copy gets its markdown instead. The stand-in
    must be a block, or two adjacent images serialize onto one line that
    parses as neither. */
function unwrapImages(frag: DocumentFragment) {
	for (const el of frag.querySelectorAll('[data-md]')) {
		const line = document.createElement('div');
		line.textContent = el.getAttribute('data-md');
		el.replaceWith(line);
	}
}

/** A line that ended on a hyphen broke inside a word, where the source has no
    character to restore; one marked `data-nl` broke at a newline the source
    does contain. */
function unwrapLines(frag: DocumentFragment) {
	for (const line of frag.querySelectorAll('.kp-line')) {
		if (line.nextElementSibling?.classList.contains('kp-line')) {
			if (line.hasAttribute('data-nl')) line.append(document.createElement('br'));
			else if (!line.hasAttribute('data-hyphen')) line.append(' ');
		}
		line.replaceWith(...line.childNodes);
	}
}

/** The paragraph editor's link-completion card and peer carets are chrome
    inside its host, not text. */
function stripEditorChrome(frag: DocumentFragment) {
	for (const el of frag.querySelectorAll('.link-complete, .peer-layer')) el.remove();
}

/** A wikilink's href is a title in this app and a dead link anywhere else. */
function unlinkWikilinks(frag: DocumentFragment) {
	for (const a of frag.querySelectorAll('a.wikilink')) {
		const span = document.createElement('span');
		span.append(...a.childNodes);
		a.replaceWith(span);
	}
}

/** The clipboard type of a copy's markdown source. No other app pastes it. */
export const SOURCE_TYPE = 'application/x-ashtwin-md';

/** All HTML the app copies is inside this root, so a paste in the app can
    detect its own HTML. */
export const marked = (html: string) => `<div data-ashtwin>${html}</div>`;

/** The live items that `range.cloneContents()` clones, in order. An item
    that contains the whole range doesn't get a clone. */
function itemsIn(root: HTMLElement, range: Range): HTMLElement[] {
	const common = range.commonAncestorContainer;
	return [...root.querySelectorAll('li')].filter(
		(li) => !li.contains(common) && range.intersectsNode(li)
	);
}

function depthOf(root: HTMLElement, li: HTMLElement): number {
	let d = 0;
	for (let up = li.parentElement?.closest('li'); up && root.contains(up);) {
		d++;
		up = up.parentElement?.closest('li');
	}
	return d;
}

/** The reader draws a bullet in CSS, so only a number and a box are in the DOM. */
function markerOf(li: HTMLElement): string {
	const box = li.querySelector(':scope > * > .cb');
	const todo = box ? (box.classList.contains('checked') ? '[x] ' : '[ ] ') : '';
	const label = li.querySelector(':scope > .ordmark')?.textContent?.trim();
	return label ? `${label} ${todo}` : `- ${todo}`;
}

function firstText(li: HTMLElement): Text | null {
	const walk = document.createTreeWalker(li, NodeFilter.SHOW_TEXT, {
		acceptNode: (t) =>
			t.textContent?.trim() && t.parentElement?.closest('li') === li
				? NodeFilter.FILTER_ACCEPT
				: NodeFilter.FILTER_SKIP
	});
	return walk.nextNode() as Text | null;
}

/** The marker goes in with the text, since the phone's row is a flex box
    whose items innerText puts on lines of their own. It's preformatted, or
    innerText collapses its indent. */
function markItems(root: HTMLElement, pairs: [copy: HTMLElement, live: HTMLElement][]) {
	const depths = pairs.map(([, live]) => depthOf(root, live));
	const top = Math.min(...depths);
	pairs.forEach(([copy, live], i) => {
		copy.querySelector(':scope > .ordmark')?.remove();
		const marker = document.createElement('span');
		marker.style.whiteSpace = 'pre';
		marker.textContent = '  '.repeat(depths[i]! - top) + markerOf(live);
		const at = firstText(copy);
		if (at) at.before(marker);
		else copy.prepend(marker);
	});
}

/**
 * The selection rebuilt without our line structure, or null for a collapsed
 * or multi-range selection, or one reaching outside `root`. The text starts
 * each list item with its marker. The HTML doesn't add one; it keeps the
 * `ul` and an ordered item's drawn number.
 */
export function kpSelection(
	root: HTMLElement,
	selection: Selection | null = document.getSelection()
): { text: string; html: string } | null {
	if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
	const range = selection.getRangeAt(0);
	const common = range.commonAncestorContainer;
	if (!root.contains(common)) return null;

	const elementOf = (n: Node) => (n instanceof Element ? n : n.parentElement);
	const live = itemsIn(root, range);
	const frag = range.cloneContents();
	// an item that contains the range's first item is cloned with none of its
	// own text
	const first = elementOf(range.startContainer)?.closest('li') ?? null;
	const pairs = [...frag.querySelectorAll('li')].flatMap((copy, i) => {
		const item = live[i];
		const shell = item !== first && item?.contains(first);
		return item && !shell ? [[copy, item] as [HTMLElement, HTMLElement]] : [];
	});
	// A range from an item's number or text into its nested items has the
	// item as its common ancestor, so the item has no clone.
	const outer = common instanceof HTMLLIElement && common !== root ? common : null;
	// a range inside one code block clones its text with no `pre` around it
	const code = elementOf(common)?.closest('pre') ?? null;
	stripEditorChrome(frag);
	unwrapImages(frag);
	unwrapLines(frag);
	stripButtons(frag);
	unlinkWikilinks(frag);

	// innerText on an unrendered element returns textContent, without block
	// line breaks, so the clone is mounted offscreen. Outside .body, so
	// pane-scoped styles don't apply.
	const host = document.createElement('div');
	host.style.position = 'fixed';
	host.style.left = '-99999px';
	host.style.top = '0';
	host.setAttribute('aria-hidden', 'true');
	host.appendChild(frag);
	if (code && root.contains(code)) {
		const pre = document.createElement('pre');
		pre.append(...host.childNodes);
		host.append(pre);
	}
	document.body.appendChild(host);
	const html = marked(host.innerHTML);
	if (outer) {
		const shell = document.createElement('li');
		shell.append(...host.childNodes);
		host.append(shell);
		pairs.unshift([shell, outer]);
	}
	if (pairs.length) markItems(root, pairs);
	const text = host.innerText.replace(/^\n+|\n+$/g, '');
	host.remove();

	return text ? { text, html } : null;
}

/**
 * Rewrite the clipboard for selections inside `root`. `source` returns the
 * selection's markdown, or null where it isn't exact.
 */
export function installKpCopy(root: HTMLElement, source?: () => string | null): () => void {
	const onCopy = (e: ClipboardEvent) => {
		const s = kpSelection(root);
		if (!e.clipboardData || !s) return;
		e.clipboardData.setData('text/plain', s.text);
		e.clipboardData.setData('text/html', s.html);
		const md = source?.();
		if (md != null) e.clipboardData.setData(SOURCE_TYPE, md);
		e.preventDefault();
	};
	root.addEventListener('copy', onCopy);
	return () => root.removeEventListener('copy', onCopy);
}
