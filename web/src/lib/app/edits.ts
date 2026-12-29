// Blank lines aren't cursor stops, so `dd` on a paragraph also deletes the
// blank run after it, and `p` puts a blank back wherever two lines would fuse
// into one block (`needsGap`).

import {
	isListLine,
	listDepth,
	subtreeLastLine,
	LIST_INDENT,
	type Block,
	type CursorTarget
} from '$lib/notes/md';

function codeLines(blocks: Block[]): Set<number> {
	const out = new Set<number>();
	for (const b of blocks)
		if (b.kind === 'codeblock') for (let i = b.line; i <= b.lend; i++) out.add(i);
	return out;
}

/** Inclusive span of source lines. */
export interface LineRange {
	start: number;
	end: number;
}

const isBlank = (s: string) => !s.trim();

/** Two lines that would merge into one block if made adjacent. */
const needsGap = (above: string, below: string) =>
	!isBlank(above) && !isBlank(below) && !(isListLine(above) && isListLine(below));

export function targetRange(
	blocks: Block[],
	target: CursorTarget,
	isClosed: (foldLine: number) => boolean
): LineRange {
	if (target.foldLine !== null && isClosed(target.foldLine))
		return { start: target.line, end: subtreeLastLine(blocks, target.line) };
	return { start: target.line, end: target.lend };
}

/**
 * Extend a span over its separator blanks, as vim's `dap` does. A span never
 * takes the blank its neighbors need to stay separate blocks.
 */
export function blockSpan(lines: string[], range: LineRange): LineRange {
	let { start, end } = range;
	// A final newline leaves an empty last line. A span must not take it,
	// or the note loses its final newline.
	const n = lines.at(-1) === '' ? lines.length - 1 : lines.length;
	if (!isListLine(lines[end] ?? '')) while (end + 1 < n && isBlank(lines[end + 1]!)) end++;
	if (end > range.end && start > 0 && needsGap(lines[start - 1]!, lines[end + 1] ?? '')) end--;
	// a blank run on both sides would leave two separators where one belongs
	if (start > 0 && isBlank(lines[start - 1]!) && end + 1 < n && isBlank(lines[end + 1]!)) end++;
	if (start === 0) while (end + 1 < n && isBlank(lines[end + 1]!)) end++;
	if (end === n - 1) while (start > 0 && isBlank(lines[start - 1]!)) start--;
	return { start, end };
}

/**
 * `>`/`<` shift the whole subtree of the span's shallowest item, fold open or
 * closed; a child left behind would be re-parented.
 */
export function subtreeSpan(blocks: Block[], lines: string[], range: LineRange): LineRange {
	const code = codeLines(blocks);
	let ref: number | null = null;
	let min = Infinity;
	for (let i = range.start; i <= Math.min(range.end, lines.length - 1); i++) {
		const d = code.has(i) ? null : listDepth(lines[i]!);
		if (d !== null && d <= min) [min, ref] = [d, i];
	}
	if (ref === null) return range;
	return { start: range.start, end: Math.max(range.end, subtreeLastLine(blocks, ref)) };
}

/**
 * Shifts by one level the list run that starts at the span's first item, not
 * the whole span; a later list's first item has no parent to nest under, and
 * the parser would read it back at depth 0. Returns `body` unchanged when it
 * can't shift, which callers rely on to skip the write and the undo entry.
 */
export function shiftLines(blocks: Block[], body: string, range: LineRange, dir: 1 | -1): string {
	const lines = body.split('\n');
	const end = Math.min(range.end, lines.length - 1);
	const code = codeLines(blocks);
	let first = Math.max(0, range.start);
	while (first <= end && !(isListLine(lines[first]!) && !code.has(first))) first++;
	const depth = first <= end ? listDepth(lines[first]!) : null;
	if (depth === null) return body;
	const above = listDepth(lines[first - 1] ?? '');
	if (dir > 0 ? above === null || above < depth : depth === 0) return body;
	// no code check, since a fence isn't a list line and ends the run
	for (let i = first; i <= end && isListLine(lines[i]!); i++) {
		if (dir > 0) lines[i] = LIST_INDENT + lines[i];
		else if (lines[i]!.startsWith(LIST_INDENT)) lines[i] = lines[i]!.slice(LIST_INDENT.length);
	}
	return lines.join('\n');
}

export function deleteLines(body: string, range: LineRange): string {
	const lines = body.split('\n');
	const s = Math.max(0, Math.min(range.start, lines.length - 1));
	const e = Math.max(s, Math.min(range.end, lines.length - 1));
	lines.splice(s, e - s + 1);
	return lines.join('\n');
}

export function trimBlankEdges(lines: string[]): string[] {
	let a = 0;
	let b = lines.length;
	while (a < b && isBlank(lines[a]!)) a++;
	while (b > a && isBlank(lines[b - 1]!)) b--;
	return lines.slice(a, b);
}

/**
 * Under a non-list block it skips the blank run, so a pasted list item joins
 * the list below.
 */
export function pasteBelow(lines: string[], end: number): number {
	const n = lines.at(-1) === '' ? lines.length - 1 : lines.length;
	let at = end + 1;
	if (!isListLine(lines[end] ?? '')) while (at < n && isBlank(lines[at]!)) at++;
	return at;
}

/**
 * `firstLine` is the first pasted register line, where vim puts the cursor.
 */
export function pasteAt(
	body: string,
	at: number,
	register: string[],
	count = 1
): { body: string; firstLine: number } {
	const lines = body.split('\n');
	const i = Math.max(0, Math.min(at, lines.length));
	if (!register.length || count < 1) return { body, firstLine: i };
	const first = register[0]!;
	const last = register.at(-1)!;
	const ins: string[] = [];
	for (let n = 0; n < count; n++) {
		if (n > 0 && needsGap(last, first)) ins.push('');
		for (const l of register) ins.push(l);
	}
	let firstLine = i;
	if (i > 0 && needsGap(lines[i - 1]!, first)) {
		ins.unshift('');
		firstLine++;
	}
	if (i < lines.length && needsGap(ins.at(-1)!, lines[i]!)) ins.push('');
	// concat, never a spread into `splice` or `push`; a spread passes each line
	// as an argument, and `9999p` on a 12-line register overflows the stack.
	return { body: lines.slice(0, i).concat(ins, lines.slice(i)).join('\n'), firstLine };
}
