// Edit only a web link that the command made. A link typed by hand has the same
// source, but the `)` after its address may close a parenthesis around the link.

import { aliasText, halfLinkText, isTable, type Splice, type WebLink, webLinkAt } from './format';

export interface MadeLink {
	from: number;
	/** The text that the link replaced, or the last paste into it. */
	was: string;
	/** An edit deleted its `[`. An undo of that edit brings it back. */
	gone?: boolean;
}

/** Null if `sp` doesn't make a web link. */
export function madeBy(text: string, sp: Splice): MadeLink | null {
	const after = text.slice(0, sp.from) + sp.insert + text.slice(sp.to);
	if (webLinkAt(after, sp.anchor)?.from !== sp.from) return null;
	return { from: sp.from, was: text.slice(sp.from, sp.to) };
}

const WHOLE = /^\[[^\][]*\]\(https?:\/\/[^)\s]*\)/;

/** After an edit that replaces `[from, to)` with `insert`. */
export function movedBy(
	made: MadeLink | null,
	from: number,
	to: number,
	insert: string
): MadeLink | null {
	if (!made || made.from < from) return made;
	// an undo or a redo
	if (made.gone && from === made.from && WHOLE.test(insert)) return { ...made, gone: false };
	if (made.from < to) return { ...made, from, gone: true };
	return { ...made, from: made.from + insert.length - (to - from) };
}

/** `at` is in the link that `clip` is pasted into. */
export const pastedAt = (text: string, at: number, clip: string, made: MadeLink | null) =>
	made && linkAt(text, at, made) ? { ...made, was: clip.trim() } : made;

const linkAt = (text: string, at: number, made: MadeLink | null): WebLink | null => {
	const link = made && !made.gone ? webLinkAt(text, at) : null;
	return link?.from === made?.from ? link : null;
};

const caretAt = (at: number, insert = ''): Splice => {
	const end = at + insert.length;
	return { from: at, to: at, insert, anchor: end, head: end };
};

/** Null for a finished link. */
export function takeBack(text: string, at: number, made: MadeLink | null): Splice | null {
	const link = linkAt(text, at, made);
	const half = link && halfLinkText(link, made?.was);
	if (!half?.insert.includes('|') || !isTable(text)) return half;
	const insert = half.insert.replaceAll('|', '%7C');
	return { ...half, insert, head: half.from + insert.length };
}

export const unlink = (text: string, at: number, made: MadeLink | null): Splice | null =>
	takeBack(text, at, made) ?? aliasText(text, at);

export function enterInLink(text: string, at: number, made: MadeLink | null): Splice | null {
	const link = linkAt(text, at, made);
	if (!link) return null;
	if (at <= link.mid && link.label && !link.url) return caretAt(link.to - 1);
	const half = takeBack(text, at, made);
	if (half) return { ...half, anchor: half.head };
	return at === link.mid || at === link.to - 1 ? caretAt(link.to) : null;
}

export function typedInLink(
	text: string,
	at: number,
	typed: string,
	made: MadeLink | null
): Splice | null {
	const link = linkAt(text, at, made);
	if (!link) return null;
	const start = link.mid + 2;
	const address = text.slice(start, at);
	const count = (s: string) => address.split(s).length - 1;
	const closes = at === link.to - 1 && count('%28') <= count('%29');
	const own = at === link.mid || at === link.mid + 1 || closes;
	if (own && typed === text[at]) return caretAt(at + 1);
	if (at < start) return null;
	const doubled = typed === '/' && /^https?:\/\/(https?:\/)$/.exec(address);
	if (doubled) return { ...caretAt(start, `${doubled[1]}/`), to: at };
	// a `)` in the address would end the link
	const escaped = typed === '(' ? '%28' : typed === ')' ? '%29' : null;
	return escaped && caretAt(at, escaped);
}
