// A pane's closed folds are source lines (`ListItem.foldLine`), so every body
// write must move them the way the text moved.

import type { Splice } from '$lib/notes/diff';

import type { UndoEntry } from './undo';

const MAX_CELLS = 1 << 18;

export function foldLineMap(e: UndoEntry): (l: number) => number | null {
	const end = e.top + e.oldLines.length;
	const delta = e.newLines.length - e.oldLines.length;
	let inner: (number | null)[] | undefined;
	return (l) => {
		if (l < e.top || delta === 0) return l;
		if (l >= end) return l + delta;
		inner ??= align(e.oldLines, e.newLines);
		const j = inner[l - e.top] ?? null;
		return j === null ? null : e.top + j;
	};
}

export interface LineMove {
	top: number;
	cut: number;
	delta: number;
}

/** Map lines by the splices, not by a line diff of the whole body, which
    could pair a cut item with a renumbered item that reads the same. */
export function spliceMoves(body: string, splices: Splice[]): LineMove[] {
	// a run at the note's end requires a newline after it to shift like any other
	const text = body + '\n';
	const newlines = (from: number, to: number) => {
		let n = 0;
		for (let i = text.indexOf('\n', from); i !== -1 && i < to; i = text.indexOf('\n', i + 1)) n++;
		return n;
	};
	const moves: LineMove[] = [];
	let pos = 0;
	// the lines before `pos`, in the text after the moves so far
	let line = 0;
	for (const s of splices) {
		let { at, insert } = s;
		const del = s.del;
		// a lone run starting at a newline cuts or adds the lines after that one
		if (!del !== !insert && (del ? text[at] : insert[0]) === '\n' && text[at + del] === '\n') {
			if (insert) insert = insert.slice(1) + '\n';
			at++;
		}
		line += newlines(pos, at);
		const cut = newlines(at, at + del);
		const added = insert.split('\n').length - 1;
		moves.push({ top: line, cut, delta: added - cut });
		line += added;
		pos = at + del;
	}
	return moves;
}

export function moveLine(moves: LineMove[], l: number): number | null {
	for (const m of moves) {
		if (l < m.top) continue;
		if (l < m.top + m.cut) return null;
		l += m.delta;
	}
	return l;
}

export function remapFoldLines(lines: number[], e: UndoEntry): number[] {
	return mapLines(lines, foldLineMap(e));
}

export const mapLines = (lines: number[], at: (l: number) => number | null) =>
	lines.map(at).filter((l) => l !== null);

/** Drops a line inside a resized range; pairing by text could pick a different
    line. */
export function shiftLines(lines: number[], e: UndoEntry): number[] {
	const end = e.top + e.oldLines.length;
	const delta = e.newLines.length - e.oldLines.length;
	return lines.flatMap((l) => (l < e.top || delta === 0 ? [l] : l >= end ? [l + delta] : []));
}

/** Masks an ordered marker's number, so a renumbered line still matches. */
const lineKey = (s: string) => s.replace(/^(\s*)\d+([.)]\s)/, '$1#$2');

/** A tie skips the line of `a`, so a split item's children keep their lines
    rather than following text the split moved below them. */
function align(lineA: string[], lineB: string[]): (number | null)[] {
	const a = lineA.map(lineKey);
	const b = lineB.map(lineKey);
	const n = a.length;
	const m = b.length;
	const w = m + 1;
	const to: (number | null)[] = Array(n).fill(null);
	let i = 0;
	let j = 0;
	let gi = 0;
	let gj = 0;
	const pairRun = () => {
		if (i - gi === j - gj) for (let k = gi; k < i; k++) to[k] = gj + k - gi;
	};
	if (n * m <= MAX_CELLS) {
		const lcs = new Uint32Array((n + 1) * w);
		for (let x = n - 1; x >= 0; x--)
			for (let y = m - 1; y >= 0; y--)
				lcs[x * w + y] =
					a[x] === b[y]
						? lcs[(x + 1) * w + y + 1]! + 1
						: Math.max(lcs[(x + 1) * w + y]!, lcs[x * w + y + 1]!);
		while (i < n && j < m) {
			if (a[i] === b[j]) {
				pairRun();
				to[i++] = j++;
				gi = i;
				gj = j;
			} else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) i++;
			else j++;
		}
	}
	i = n;
	j = m;
	pairRun();
	return to;
}
