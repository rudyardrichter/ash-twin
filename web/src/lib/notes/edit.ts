// Every grammar read here is md.ts's, so the editor and the renderer match.

import { imageLine } from '$lib/blobs/name';

import { offDelimiters } from './format';
import {
	type Block,
	HEADING_RE,
	HR_RE,
	type Inline,
	isTableHead,
	LIST_INDENT,
	listDepth,
	listPrefix,
	matchAt,
	parseBlocksRaw,
	parseInline,
	QUOTE_RE,
	shownText,
	startsBlock,
	TASK_RE
} from './md';
import { nextMarker } from './renumber';
import { lineSpan, segments, sourceEnd } from './segments';
import { cleanTitle } from './title';

function flipTask(text: string): string | null {
	const tm = text.match(TASK_RE);
	if (!tm) return null;
	return (tm[1] === ' ' ? '[x]' : '[ ]') + (tm[2] !== undefined ? ' ' + tm[2] : '');
}

/** Returns `body` unchanged when the line isn't a task item, so a tap that
    races an edit doesn't strike the line the way `x` does. */
export function toggleCheckbox(body: string, line: number): string {
	const lines = body.split('\n');
	const src = lines[line] ?? '';
	const prefix = listPrefix(src);
	const flipped = prefix && flipTask(src.slice(prefix.length));
	if (!flipped) return body;
	lines[line] = prefix + flipped;
	return lines.join('\n');
}

export function lineStart(body: string, line: number): number {
	if (line <= 0) return 0;
	let pos = 0;
	let seen = 0;
	while (seen < line) {
		const nl = body.indexOf('\n', pos);
		if (nl === -1) return body.length;
		pos = nl + 1;
		seen++;
	}
	return pos;
}

export function lineEnd(body: string, line: number): number {
	const nl = body.indexOf('\n', lineStart(body, line));
	return nl < 0 ? body.length : nl;
}

export function lineCol(body: string, at: number): [number, number] {
	const head = body.slice(0, at);
	return [head.split('\n').length - 1, at - head.lastIndexOf('\n') - 1];
}

/** The body offset of a tap `at` drawn characters into the stop that
    draws source lines [line, lend]: after the last drawn character before
    it. A tap before the first goes to the line's start, before its markers. */
export function tapPos(
	body: string,
	line: number,
	at: number,
	lend = line,
	justify = false
): number {
	const end = at > 0 ? sourceEnd(segments(body, lineSpan(body, line, lend), justify), at) : null;
	return end ?? lineStart(body, line);
}

export function blockSource(
	body: string,
	line: number,
	lend = line,
	starts?: readonly number[]
): [number, number] {
	const at = (l: number) => (starts ? (starts[Math.max(0, l)] ?? body.length) : lineStart(body, l));
	let i = at(line);
	let end = at(Math.max(line, lend) + 1);
	if (end > i && body[end - 1] === '\n') end--;
	// a code block's first line is its fence, which draws nothing
	if (body.startsWith('```', i)) {
		const nl = body.indexOf('\n', i);
		i = nl === -1 ? end : Math.min(nl + 1, end);
	}
	return [i, end];
}

export function lineStarts(body: string): number[] {
	const starts = [0];
	for (let nl = body.indexOf('\n'); nl !== -1; nl = body.indexOf('\n', nl + 1)) starts.push(nl + 1);
	return starts;
}

type Reading = { kind: Block['kind']; inline: Inline[]; todo?: boolean | null };

/** Only pass the target's lines. Parses raw so that a trial edit doesn't
    evict the justifier's cached parses. */
function readAt(lines: string[]): Reading | null {
	const b = parseBlocksRaw(lines.join('\n'))[0];
	if (b?.kind === 'list') {
		const it = b.items[0]!;
		return it.line === 0 ? { kind: b.kind, inline: it.inline, todo: it.todo } : null;
	}
	return b?.line === 0 && 'inline' in b && b.kind !== 'table' && b.kind !== 'fndef' ? b : null;
}

function oneStrike(r: Reading | null): boolean {
	const nodes = r?.inline.filter((n) => n.kind !== 'text' || n.text.trim()) ?? [];
	return nodes.length === 1 && nodes[0]!.kind === 'del';
}

/** Pass a span across lines as one string. Called per line, it drops a
    strike inside bold or italic text that crosses a line. */
function unstruck(s: string): string {
	let out = '';
	for (let i = 0; i < s.length;) {
		const m = matchAt(s, i);
		if (!m) out += s[i++];
		else {
			out += m.node.kind === 'del' ? s.slice(i + 2, m.end - 2) : s.slice(i, m.end);
			i = m.end;
		}
	}
	return out;
}

const MARKED: Partial<Record<Block['kind'], (src: string) => string | undefined>> = {
	quote: (src) => src.match(QUOTE_RE)?.[1],
	h: (src) => src.match(HEADING_RE)?.[2],
	list: (src) => src.slice(listPrefix(src).length)
};

/** A paragraph line has no marker, even a continuation line that starts
    with `42. `. */
function splitText(src: string, kind: Block['kind']): [string, string, string] {
	const marked = MARKED[kind]?.(src) ?? src;
	const text = marked.trim();
	const at = src.length - marked.trimStart().length;
	return [src.slice(0, at), text, src.slice(at + text.length)];
}

/**
 * `x` only writes a strike when the renderer reads one strike over the same
 * words, and reads the same block again once a second `x` removes it.
 * Returns `body` itself when nothing changes; callers test `===`.
 */
export function toggleTodoOrStrike(body: string, line: number, lend: number): string {
	const lines = body.split('\n');
	const own = lines.slice(line, lend + 1);
	const before = readAt(own);
	if (before?.todo != null) return toggleCheckbox(body, line);
	if (!before) return body;
	const done = oneStrike(before);
	const split = (rows: string[]) => rows.map((src) => splitText(src, before.kind));
	let parts = split(own);
	if (!done) {
		const texts = unstruck(parts.map((p) => p[1]).join('\n')).split('\n');
		parts = split(parts.map((p, i) => p[0] + texts[i] + p[2]));
	}
	const first = parts.findIndex((p) => p[1]);
	if (first < 0) return body;
	const [top, bottom] = [parts[first]!, parts[parts.findLastIndex((p) => p[1])]!];
	const rows = () => parts.map((p) => p.join(''));
	// md.ts reads one line past each end of a block to find where blocks
	// start, and readAt doesn't get those lines.
	const [prev, next] = [lines[line - 1] ?? '', lines[lend + 1]];
	const edges = (r: string[]) =>
		[
			isTableHead(prev, r[0]!),
			startsBlock(r[0]!, r[1] ?? next),
			before.kind === 'p' && r.length === 1 && isTableHead(r[0]!, next),
			startsBlock(r.at(-1)!, next)
		].join();
	const reread = (r: string[]) => {
		const got = readAt(r);
		const same = got?.kind === before.kind && got.todo === before.todo;
		return same && shownText(got.inline) === shownText(before.inline) && edges(r) === edges(own)
			? got
			: null;
	};
	if (done) {
		if (!top[1].startsWith('~~') || !bottom[1].endsWith('~~')) return body;
		top[1] = top[1].slice(2);
		bottom[1] = bottom[1].slice(0, -2);
	} else {
		const back = reread(rows());
		top[1] = '~~' + top[1];
		bottom[1] += '~~';
		if (!back || !oneStrike(reread(rows()))) return body;
	}
	lines.splice(line, parts.length, ...rows());
	return lines.join('\n');
}

export function isDone(body: string, line: number, lend: number): boolean {
	const r = readAt(body.split('\n').slice(line, lend + 1));
	return r?.todo ?? oneStrike(r);
}

const hasWord = (s: string) => /[\p{L}\p{N}]/u.test(s);

/** The prefix before a line's text, kept by the promotion so a promoted
    task item stays one. */
function textPrefix(src: string): string {
	const q = src.match(QUOTE_RE);
	const head = q ? src.slice(0, src.length - q[1]!.length) : '';
	const rest = src.slice(head.length);
	const list = listPrefix(rest);
	if (list) {
		const task = rest.slice(list.length).match(TASK_RE);
		return head + list + (task ? `[${task[1]}] ` : '');
	}
	const h = rest.match(HEADING_RE);
	if (h) return head + rest.slice(0, rest.length - h[2]!.length);
	return head + rest.slice(0, rest.length - rest.trimStart().length);
}

/** `banned` when no note can have the line's title, null when the line has
    no title to promote. */
export type Promotion = { title: string; body: string } | 'banned' | null;

/**
 * A line that is only a link returns its title with `body` unchanged, so the
 * caller can retry a create that failed. The title is md.ts's parse of the
 * link; a second parse here would turn `[[T|alias]]` into `T|alias`.
 *
 * Any other line is only promoted when it renders as its own source. Markup
 * delimiters would go into the title.
 */
export function promoteLine(body: string, line: number, lend = line): Promotion {
	const lines = body.split('\n');
	if (line < 0 || line >= lines.length || lend !== line) return null;
	const src = lines[line]!;
	const head = textPrefix(src);
	const text = src.slice(head.length).trim();
	const inline = parseInline(text);
	const only = inline.length === 1 ? inline[0] : null;
	if (only?.kind === 'link') {
		if (!hasWord(only.title)) return null;
		// The line isn't rewritten, so a cleaned title wouldn't match the note
		// this link resolves to.
		return cleanTitle(only.title).dropped ? 'banned' : { title: only.title, body };
	}
	// An image line returns null rather than `banned` for its brackets.
	if (only?.kind !== 'text' || imageLine(text) || !hasWord(text)) return null;
	if (cleanTitle(text).dropped) return 'banned';
	lines[line] = `${head}[[${text}]]`;
	return { title: text, body: lines.join('\n') };
}

const isBlank = (s: string) => !s.trim();

export function subtreeEnd(lines: string[], line: number): number {
	const depth = listDepth(lines[line] ?? '');
	if (depth === null) return line;
	let end = line;
	while (end + 1 < lines.length) {
		const d = listDepth(lines[end + 1]!);
		if (d === null || d <= depth) break;
		end++;
	}
	return end;
}

/** Keeps the item's children, outdented so that its direct children are
    `depth` levels deep. */
export function removeItem(lines: string[], line: number, depth: number): void {
	const end = subtreeEnd(lines, line);
	const own = listDepth(lines[line]!) ?? 0;
	const cut = (own + 1 - depth) * LIST_INDENT.length;
	for (let l = line + 1; l <= end && cut > 0; l++) {
		const indent = lines[l]!.length - lines[l]!.trimStart().length;
		lines[l] = lines[l]!.slice(Math.min(cut, indent));
	}
	lines.splice(line, 1);
}

/** Only around `line`; blank runs elsewhere, as in a code fence, must stay. */
export function closeGap(lines: string[], line: number): void {
	while (line > 0 && line < lines.length && isBlank(lines[line]!) && isBlank(lines[line - 1]!))
		lines.splice(line, 1);
	if (line === 0) while (lines.length && isBlank(lines[0]!)) lines.shift();
	if (line >= lines.length) while (lines.length && isBlank(lines[lines.length - 1]!)) lines.pop();
}

/** Enter at `at`, an offset into item `line`'s text past its marker. In an
    ordered list the caller must run `renumberTail` from the new line. A task
    item split past its box gives the new item an empty box, and the returned
    `at` is past it. */
export function splitItem(
	body: string,
	line: number,
	at: number,
	parent: 'open' | 'closed' | null
): { body: string; line: number; at: number } {
	const lines = body.split('\n');
	const src = lines[line]!;
	const prefix = listPrefix(src);
	const text = src.slice(prefix.length);
	const cut = offDelimiters(text, Math.max(0, Math.min(at, text.length)));
	const box = TASK_RE.test(text) && cut >= Math.min(text.length, 4) ? '[ ] ' : '';
	lines[line] = prefix + text.slice(0, cut);
	const to = parent === 'closed' ? subtreeEnd(lines, line) + 1 : line + 1;
	const marker = parent === 'open' ? listPrefix(lines[line + 1]!) : nextMarker(src, 'o');
	lines.splice(to, 0, marker + box + text.slice(cut));
	return { body: lines.join('\n'), line: to, at: box.length };
}

/** A block's source lines, inclusive. */
export interface BlockLines {
	line: number;
	lend: number;
}

/** Enter at `at`, an offset into the block's text. The text after the caret
    becomes a paragraph of its own, which starts on the returned `line`. With
    no text after the caret, `end` is the offset in `body` where the block's
    text ends. Null with no text before the caret. */
export function splitBlock(
	body: string,
	block: BlockLines,
	at: number
): { body: string; line: number } | { end: number } | null {
	const lines = body.split('\n');
	const text = lines.slice(block.line, block.lend + 1).join('\n');
	let cut = offDelimiters(text, Math.max(0, Math.min(at, text.length)));
	const start = cut ? text.lastIndexOf('\n', cut - 1) + 1 : 0;
	const row = text.slice(start).split('\n', 1)[0]!;
	const h = HEADING_RE.exec(row);
	if (HR_RE.test(row) || imageLine(row) || (h && !h[2]!.trim())) cut = start + row.length;
	else if (h && cut - start <= row.length - h[2]!.length) cut = start;
	const above = text.slice(0, cut).trimEnd();
	const below = text.slice(cut).trimStart();
	if (!above) return null;
	const head = above.split('\n');
	const last = block.line + head.length - 1;
	if (!below) return { end: lineStart(body, last) + lines[last]!.length };
	const tail = below.split('\n');
	if (!isBlank(lines[block.lend + 1] ?? '')) tail.push('');
	lines.splice(block.line, block.lend - block.line + 1, ...head, '', ...tail);
	return { body: lines.join('\n'), line: block.line + head.length + 1 };
}

/** `body` with the blank lines written that set a new, empty block on `line`
    apart. Inside the note the block above ends two lines up. */
export function setApart(body: string, line: number): string {
	const lines = body.split('\n');
	if (line === 0) {
		if (!isBlank(lines[0]!)) lines.unshift('', '');
	} else if (lines.slice(line - 1).some((l) => !isBlank(l))) {
		lines.splice(line - 1, 0, '', '');
		if (!isBlank(lines[line + 1]!)) lines.splice(line + 1, 0, '');
	} else while (lines.length <= line) lines.push('');
	return lines.join('\n');
}

/** An item's children nest under an item above, and outdent to the top
    level under anything else. The upper block's markup stays, so joining into
    a heading extends the heading. */
export function joinBlocks(
	body: string,
	block: BlockLines,
	above: BlockLines
): { body: string; caret: number } {
	const lines = body.split('\n');
	const prefix = listPrefix(lines[block.line]!);
	const text = prefix
		? lines[block.line]!.slice(prefix.length)
		: lines.slice(block.line, block.lend + 1).join('\n');
	const aprefix = listPrefix(lines[above.line]!);
	const atext = aprefix
		? lines[above.line]!.slice(aprefix.length)
		: lines.slice(above.line, above.lend + 1).join('\n');
	const box = atext && prefix ? text.match(TASK_RE) : null;
	const own = box ? (box[2] ?? '') : text;
	const sep = atext && own && !atext.endsWith(' ') ? ' ' : '';
	// the lower block goes first, so the upper one's line numbers stay valid
	if (prefix) removeItem(lines, block.line, aprefix ? (listDepth(lines[above.line]!) ?? 0) + 1 : 0);
	else lines.splice(block.line, block.lend - block.line + 1);
	closeGap(lines, block.line);
	// with the paragraph joined into the item above, the items below follow it,
	// so the blank line between them goes
	const gap = block.line - 1;
	const rejoins = !prefix && aprefix && gap === above.lend + 1 && isBlank(lines[gap] ?? '');
	if (rejoins && listDepth(lines[gap + 1] ?? '') !== null) lines.splice(gap, 1);
	const joined = atext + sep + own;
	if (aprefix) lines[above.line] = aprefix + joined.replace(/\n/g, ' ');
	else lines.splice(above.line, above.lend - above.line + 1, ...joined.split('\n'));
	const out = lines.join('\n');
	return {
		body: out,
		caret: lineStart(out, above.line) + aprefix.length + atext.length + sep.length
	};
}

/** An item's children move up a level. */
export function deleteBlock(body: string, block: BlockLines): string {
	const lines = body.split('\n');
	const depth = listDepth(lines[block.line]!);
	if (depth !== null) removeItem(lines, block.line, depth);
	else lines.splice(block.line, block.lend - block.line + 1);
	closeGap(lines, block.line);
	return lines.join('\n');
}

/** The newlines a paragraph opened at the end of `text` requires in front of
    it, or it would continue the last block or join its list. */
export function leadOf(text: string): string {
	if (text.endsWith('\n\n') || !/\S/.test(text)) return '';
	return text.endsWith('\n') ? '\n' : '\n\n';
}

/** `prefix` is the length of the item's indent and marker, which the reader
    draws itself. */
export function blockBounds(
	body: string,
	block: BlockLines
): { from: number; to: number; prefix: number } {
	const from = lineStart(body, block.line);
	const lend = Math.max(block.line, block.lend);
	const lines = body.split('\n');
	const to = lineStart(body, lend) + (lines[lend]?.length ?? 0);
	return { from, to, prefix: listPrefix(lines[block.line] ?? '').length };
}
