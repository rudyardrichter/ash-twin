import { subtreeEnd } from './edit';
import {
	cutsAtom,
	emptyTitleLink,
	escapeAddress,
	linkTarget,
	type Splice,
	webLinkAt
} from './format';
import type { MadeLink } from './made-link';
import { emptyBox, LIST_INDENT, listPrefix, oddTicks, TASK_RE } from './md';
import { nextMarker } from './renumber';

const SELF_URL_RE = /^https?:\/\/\S*$/i;

/** The markdown link that a URL pasted over `[a, b)` makes, or null. */
export function linkPaste(text: string, a: number, b: number, clip: string): string | null {
	const url = linkTarget(clip);
	const selected = text.slice(a, b);
	const linkable =
		url !== null &&
		selected !== '' &&
		!/[\n[\]]/.test(selected) &&
		!SELF_URL_RE.test(selected.trim()) &&
		!oddTicks(text.slice(text.lastIndexOf('\n', a - 1) + 1, a)) &&
		!cutsAtom(text, a, b);
	return linkable ? `[${selected}](${url})` : null;
}

/** The edit that a paste over `[a, b)` makes to the link around it, or null.
    `text` is the block's source. */
export function webLinkPaste(
	text: string,
	a: number,
	b: number,
	clip: string,
	made: MadeLink | null = null
): Splice | null {
	const url = linkTarget(clip);
	const web = webLinkAt(text, a === b ? a : a + 1);
	if (!web) {
		const title = url && a === b ? emptyTitleLink(text, a) : null;
		if (!title) return null;
		const insert = `[${title.alias}](${url})`;
		const caret = title.from + (title.alias ? insert.length : 1);
		return { from: title.from, to: title.to, insert, anchor: caret, head: caret };
	}
	if (a <= web.from || b >= web.to) return null;
	const start = web.mid + 2;
	const inAddress = a >= start;
	if (url && (a === b ? !web.url && (inAddress || !web.label) : b <= web.mid)) {
		// in a link typed by hand, the `)` after an empty address may be the text's
		const past = web.url || made?.from === web.from ? 1 : 0;
		const caret = web.label ? start + url.length + past : web.from + 1;
		return { from: start, to: web.to - 1, insert: url, anchor: caret, head: caret };
	}
	const insert = escapeAddress(clip.trim());
	if (!inAddress || !insert || /\s/.test(insert)) return null;
	const scheme = text.indexOf('//', start) + 2;
	const over = url ? start : Math.min(b, scheme);
	const from = a <= scheme ? over : a;
	const caret = from + insert.length;
	return { from, to: b, insert, anchor: caret, head: caret };
}

const MARKER_RE = /^[ \t]*(?:[-*+]|\d+[.)]) /;
const BOX_RE = /^\[[ xX]\](?: |$)/;

/** Two spaces or one tab for each level. */
function level(line: string): number {
	const indent = line.slice(0, line.length - line.trimStart().length);
	const width = indent.length + indent.split('\t').length - 1;
	return Math.floor(width / LIST_INDENT.length);
}

export function laterLines(text: string): string[] {
	return text
		.split(/\r\n?|\n/)
		.slice(1)
		.filter((l) => l.trim());
}

/** `base` with its indent `depth` levels deeper, and `ord` in place of an
    ordered marker's digits. */
function markerAt(base: string, depth: number, ord: number): string {
	const mark = base.trimStart();
	const indent = base.slice(0, base.length - mark.length) + LIST_INDENT.repeat(depth);
	const ordered = /^\d+([.)]) $/.exec(mark);
	return indent + (ordered ? `${ord}${ordered[1]} ` : mark);
}

/**
 * A paste of several lines at `at`, an offset into item `line`'s text past
 * its marker. The first line goes in at the caret and each later line with
 * text becomes an item, placed as `splitItem` places the item that Enter
 * makes. The returned `line` and `at` are the last new item and the caret
 * after the pasted text in it. `seam` is the first line of the run that
 * requires `renumberTail`. Null when no later line has text.
 */
export function pasteLines(
	body: string,
	line: number,
	at: number,
	text: string,
	parent: 'open' | 'closed' | null
): { body: string; line: number; at: number; seam: number } | null {
	const pasted = text.split(/\r\n?|\n/);
	const later = laterLines(text);
	if (!later.length) return null;
	const lines = body.split('\n');
	const src = lines[line]!;
	const prefix = listPrefix(src);
	const own = src.slice(prefix.length);
	const cut = Math.max(0, Math.min(at, own.length));
	const before = own.slice(0, cut);
	const after = own.slice(cut);
	const bare = !before.trim() || emptyBox(before);
	const first = bare ? pasted[0]!.replace(MARKER_RE, '') : pasted[0]!;
	lines[line] = prefix + before + first;

	const box = TASK_RE.test(own) ? '[ ] ' : '';
	const base = parent === 'open' ? listPrefix(lines[line + 1]!) : nextMarker(src, 'o');
	const baseOrd = parseInt(base.trimStart(), 10) || 1;
	const ref = level(pasted[0]!.trim() ? pasted[0]! : later[0]!);
	// the item before the first new one is a level above it under an open parent
	let prev = parent === 'open' ? -1 : 0;
	const ords = [baseOrd - 1];
	const added = later.map((l) => {
		const depth = Math.max(0, Math.min(level(l) - ref, prev + 1));
		ords[depth] = depth > prev && depth > 0 ? 1 : (ords[depth] ?? 0) + 1;
		ords.length = depth + 1;
		prev = depth;
		const content = l.replace(MARKER_RE, '').trimStart();
		return markerAt(base, depth, ords[depth]!) + (BOX_RE.test(content) ? '' : box) + content;
	});
	const last = added.length - 1;
	const caret = added[last]!.length - listPrefix(added[last]!).length;
	added[last] += after;
	const to = parent === 'closed' ? subtreeEnd(lines, line) + 1 : line + 1;
	lines.splice(to, 0, ...added);
	return {
		body: lines.join('\n'),
		line: to + last,
		at: caret,
		seam: parent === 'open' ? to : line
	};
}
