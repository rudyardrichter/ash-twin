import { FENCE_CLOSE_RE, FENCE_RE, isTableHead } from './md';

export type KeyKind = 'table' | 'code';

/** Offsets into the block's text. */
export interface Change {
	from: number;
	to: number;
	insert: string;
}

/** `changes` are in order and apart, and the selection is in the text after them. */
export interface BlockMove {
	changes: Change[];
	anchor: number;
	head: number;
}

interface Line {
	from: number;
	text: string;
}

function linesOf(text: string): Line[] {
	let from = 0;
	return text.split('\n').map((t) => {
		const line = { from, text: t };
		from += t.length + 1;
		return line;
	});
}

function lineAt(lines: Line[], pos: number): number {
	let i = 0;
	while (i + 1 < lines.length && lines[i + 1]!.from <= pos) i++;
	return i;
}

export function kindAt(text: string): KeyKind | null {
	const [first = '', second] = text.split('\n', 2);
	if (FENCE_RE.test(first)) return 'code';
	return second !== undefined && isTableHead(first, second) ? 'table' : null;
}

/** A cell's text without the spaces at its edges, as offsets into its row.
    `pad` is the cell's span between its pipes. */
export interface Cell {
	from: number;
	to: number;
	pad: [number, number];
}

/** Splits at every `|`, as md.ts does; md.ts has no escape for a pipe. */
export function rowCells(row: string): Cell[] {
	let a = row.length - row.trimStart().length;
	let b = row.trimEnd().length;
	if (row[a] === '|') a++;
	if (b > a && row[b - 1] === '|') b--;
	const cells: Cell[] = [];
	let start = a;
	for (let i = a; i <= b; i++) {
		if (i < b && row[i] !== '|') continue;
		const raw = row.slice(start, i);
		const from = start + raw.length - raw.trimStart().length;
		cells.push({ from, to: Math.max(from, start + raw.trimEnd().length), pad: [start, i] });
		start = i + 1;
	}
	return cells;
}

export type TableKey = 'tab' | 'back' | 'enter';

export function tableKey(text: string, at: number, key: TableKey): BlockMove | null {
	const lines = linesOf(text);
	const cellsOf = (i: number) => rowCells(lines[i]!.text);
	const width = (i: number) => cellsOf(i).length;
	const r = lineAt(lines, at);
	const delim = r === 1;
	const pos = at - lines[r]!.from;
	const hit = cellsOf(r).findIndex((c) => pos <= c.pad[1]);
	const col = hit === -1 ? width(r) - 1 : hit;
	const below = r === 0 ? 2 : r + 1;
	const above = r === 2 ? 0 : r - 1;

	let to: [row: number, col: number] | null;
	if (key === 'back') {
		if (delim) to = [0, width(0) - 1];
		else if (col > 0) to = [r, col - 1];
		else to = r === 0 ? null : [above, width(above) - 1];
	} else if (delim) to = [below, 0];
	else if (key === 'enter') to = [below, col];
	else to = col + 1 < width(r) ? [r, col + 1] : [below, 0];
	if (to === null) return null;

	const changes: Change[] = [];
	let rows = lines;
	if (to[0] >= lines.length) {
		// Without outer pipes a row of empty cells trims to its inner pipes, and
		// md.ts reads it as one cell.
		const insert = '\n|' + '  |'.repeat(width(0));
		changes.push({ from: text.length, to: text.length, insert });
		rows = linesOf(text + insert);
	}
	const line = rows[to[0]]!;
	const cells = rowCells(line.text);
	const cell = cells[Math.min(to[1], cells.length - 1)]!;
	if (cell.from < cell.to)
		return { changes, anchor: line.from + cell.from, head: line.from + cell.to };
	const [s, e] = cell.pad;
	const caret = line.from + (e > s ? s + 1 : s);
	return { changes, anchor: caret, head: caret };
}

/** Where `p` goes after `changes`, which must be in order. */
function mapPos(p: number, changes: Change[]): number {
	let d = 0;
	for (const c of changes) {
		if (p < c.from) break;
		d += p >= c.to ? c.insert.length - (c.to - c.from) : c.from - p;
	}
	return p + d;
}

const INDENT = '  ';

/** Null where the selection touches a fence line. */
export function codeKey(
	text: string,
	anchor: number,
	head: number,
	back: boolean
): BlockMove | null {
	const lines = linesOf(text);
	const from = Math.min(anchor, head);
	const to = Math.max(anchor, head);
	const first = lineAt(lines, from);
	let last = lineAt(lines, to);
	// a selection that ends at a line's start doesn't touch that line
	if (last > first && to === lines[last]!.from) last--;
	const closed = lines.length > 1 && FENCE_CLOSE_RE.test(lines[lines.length - 1]!.text);
	if (first === 0 || last > lines.length - (closed ? 2 : 1)) return null;

	const touched = lines.slice(first, last + 1);
	const changes: Change[] = back
		? touched.flatMap(({ from: at, text: t }) => {
				const n = t.length - t.replace(/^ {1,2}/, '').length;
				return n ? [{ from: at, to: at + n, insert: '' }] : [];
			})
		: from === to
			? [{ from, to, insert: INDENT }]
			: touched.map(({ from: at }) => ({ from: at, to: at, insert: INDENT }));
	return { changes, anchor: mapPos(anchor, changes), head: mapPos(head, changes) };
}
