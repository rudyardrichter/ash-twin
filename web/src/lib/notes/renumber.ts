import { listDepth, listPrefix, parseBlocks, type ListItem } from './md';

/** `text` is the full replacement line (only the digits differ); `span`
    is the replaced digit span as column offsets, `num` the new digits.
    Both renumberers return them in ascending `line` order. */
export interface Renumber {
	line: number;
	text: string;
	span: { from: number; to: number };
	num: string;
}

/** `listPrefix` of an ordered item is indent, digits, delimiter and a
    space. */
function ordMarker(line: string): { from: number; to: number; ord: number; delim: string } | null {
	const prefix = listPrefix(line);
	const from = prefix.length - prefix.trimStart().length;
	const to = prefix.length - 2;
	const digits = prefix.slice(from, to);
	if (!/^\d+$/.test(digits)) return null;
	return { from, to, ord: parseInt(digits, 10), delim: prefix[to]! };
}

function marker(line: string): { from: number; to: number } {
	const m = ordMarker(line);
	if (!m) throw new Error(`renumber: no ordinal on ${JSON.stringify(line)}`);
	return m;
}

export function setOrd(line: string, ord: number): string {
	const m = ordMarker(line);
	return m ? line.slice(0, m.from) + String(ord) + line.slice(m.to) : line;
}

/** Which side of the cursor a new line opens on, vim's `o` and `O`. */
export type OpenKind = 'o' | 'O';

export function nextMarker(line: string, how: OpenKind): string {
	const prefix = listPrefix(line);
	const m = how === 'o' ? ordMarker(prefix) : null;
	return m ? setOrd(prefix, m.ord + 1) : prefix;
}

interface Place {
	sibs: ListItem[];
	idx: number;
	parent: ListItem | null;
}

/** Every line of a list block is an item's line, so a line with no
    entry isn't a list item. */
function places(body: string): Map<number, Place> {
	const out = new Map<number, Place>();
	const walk = (sibs: ListItem[], parent: ListItem | null) =>
		sibs.forEach((it, idx) => {
			out.set(it.line, { sibs, idx, parent });
			walk(it.children, it);
		});
	for (const b of parseBlocks(body)) if (b.kind === 'list') walk(b.items, null);
	return out;
}

/** Depth is in the key because an item that skips an indent level (0 to 2)
    is a sibling of the items one level in, and must not share their run. */
function runKey(line: string): string | null {
	const m = ordMarker(line);
	return m && `${m.delim}${listDepth(line)}`;
}

/**
 * Marker rewrites for the run that contains `seam`, the first line whose
 * ordinal may be wrong after an edit.
 */
export function renumberTail(body: string, seam: number): Renumber[] {
	const hit = places(body).get(seam);
	const lines = body.split('\n');
	const key = runKey(lines[seam] ?? '');
	if (!hit || key === null) return [];
	const { sibs, idx } = hit;
	const inRun = (i: number) => runKey(lines[sibs[i]!.line]!) === key;
	let start = idx;
	while (start > 0 && inRun(start - 1)) start--;
	let end = idx;
	while (end + 1 < sibs.length && inRun(end + 1)) end++;
	// a seam on the run's head isn't rewritten, so a list can start at `7.`
	const first = idx === start ? idx + 1 : idx;
	const out: Renumber[] = [];
	let ord = sibs[first - 1]!.ord!;
	for (let i = first; i <= end; i++) {
		ord++;
		// numeric, so a zero-padded marker at its ordinal is untouched
		if (sibs[i]!.ord === ord) continue;
		const line = sibs[i]!.line;
		const m = marker(lines[line]!);
		const num = String(ord);
		out.push({
			line,
			text: lines[line]!.slice(0, m.from) + num + lines[line]!.slice(m.to),
			span: { from: m.from, to: m.to },
			num
		});
	}
	return out;
}

/**
 * Marker rewrites after `>`/`<` or Tab moved some list lines a level, as
 * changes to `after`, which is `before` with the moved lines reindented. A
 * line moved iff its list depth changed.
 *
 * The first moved item of a run in its new sibling array gets one more than
 * the item before it in the run, else the ordinal of the next unmoved
 * sibling if that's in the run (as `O` does), else 1. The rest of the run
 * chains from it, and the run it left is renumbered. Siblings an outdent
 * leaves behind become its children, so they restart at 1.
 */
export function renumberShift(before: string, after: string): Renumber[] {
	const old = before.split('\n');
	const base = after.split('\n');
	const moved = new Set(
		base.flatMap((l, i) => (listDepth(l) === listDepth(old[i] ?? '') ? [] : [i]))
	);
	const lines = [...base];
	const seams: number[] = [];
	const placed = places(after);
	for (const [line, { sibs, idx, parent }] of placed) {
		const prev = sibs[idx - 1];
		const key = runKey(base[line]!);
		const follows = prev !== undefined && moved.has(prev.line) && runKey(base[prev.line]!) === key;
		if (!moved.has(line) || moved.has(parent?.line ?? -1) || follows) continue;
		if (key !== null && (!prev || runKey(base[prev.line]!) !== key)) {
			const next = sibs.slice(idx + 1).find((s) => !moved.has(s.line));
			const adopt = next && runKey(base[next.line]!) === key ? next.ord! : 1;
			lines[line] = setOrd(base[line]!, adopt);
		}
		seams.push(line);
	}
	for (const [line, { sibs, idx }] of places(before)) {
		const next = sibs[idx + 1];
		if (!moved.has(line) || !next || moved.has(next.line)) continue;
		const at = placed.get(next.line);
		const prev = at?.sibs[at.idx - 1];
		const heads = !prev || runKey(base[prev.line]!) !== runKey(base[next.line]!);
		if (at && moved.has(at.parent?.line ?? -1) && heads)
			lines[next.line] = setOrd(base[next.line]!, 1);
		seams.push(next.line);
	}
	for (const seam of seams)
		for (const ch of renumberTail(lines.join('\n'), seam)) lines[ch.line] = ch.text;
	return lines.flatMap((text, line) => {
		if (text === base[line]) return [];
		const was = marker(base[line]!);
		const now = marker(text);
		return [
			{ line, text, span: { from: was.from, to: was.to }, num: text.slice(now.from, now.to) }
		];
	});
}
