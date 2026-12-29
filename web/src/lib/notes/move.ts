import { isMac } from '$lib/dom';

import type { Block, ListItem } from './md';

export function jumpTo(e: KeyboardEvent): 'first' | 'last' | null {
	const mac = isMac();
	const key = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
	if (!key || e.altKey || e.shiftKey) return null;
	if (e.key === (mac ? 'ArrowUp' : 'Home')) return 'first';
	if (e.key === (mac ? 'ArrowDown' : 'End')) return 'last';
	return null;
}

export function moveDir(e: KeyboardEvent): 1 | -1 | null {
	const mac = isMac();
	const key = mac ? e.ctrlKey && !e.altKey : e.altKey && !e.ctrlKey;
	if (!key || e.metaKey || !e.shiftKey) return null;
	return e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : null;
}

/** First and last line, both inclusive. */
interface Span {
	from: number;
	to: number;
}

const lastLine = (it: ListItem): number =>
	it.children.length ? lastLine(it.children.at(-1)!) : it.line;

const itemSpan = (it: ListItem): Span => ({ from: it.line, to: lastLine(it) });

function itemSiblings(items: ListItem[], line: number): { sibs: Span[]; idx: number } | null {
	const idx = items.findIndex((it) => it.line === line);
	if (idx >= 0) return { sibs: items.map(itemSpan), idx };
	for (const it of items) {
		const found = itemSiblings(it.children, line);
		if (found) return found;
	}
	return null;
}

/** The unit at `line` among its siblings: a list item with its subtree among
    its parent's items, or any other block among the top-level blocks. */
function siblingsOf(
	blocks: Block[],
	line: number
): { sibs: Span[]; idx: number; top: boolean } | null {
	for (const b of blocks) {
		const found = b.kind === 'list' ? itemSiblings(b.items, line) : null;
		if (found) return { ...found, top: false };
	}
	const sibs = blocks.map((b) =>
		b.kind === 'list'
			? { from: b.items[0]!.line, to: lastLine(b.items.at(-1)!) }
			: { from: b.line, to: b.lend }
	);
	const idx = sibs.findIndex((s) => s.from <= line && line <= s.to);
	return idx < 0 ? null : { sibs, idx, top: true };
}

const ORDINAL = /^(\s*)(\d+)(?=[.)] )/;

/**
 * Top-level units get a blank line on each side where they would touch
 * another block, so a paragraph never joins a neighbor.
 */
export function moveBlock(
	body: string,
	blocks: Block[],
	line: number,
	dir: 1 | -1
): { body: string; line: number; map: (l: number) => number } | null {
	const unit = siblingsOf(blocks, line);
	const other = unit?.sibs[unit.idx + dir];
	if (!unit || !other) return null;
	const own = unit.sibs[unit.idx]!;
	const [hi, lo] = dir < 0 ? [other, own] : [own, other];
	const lines = body.split('\n');
	const upper = lines.slice(lo.from, lo.to + 1);
	const lower = lines.slice(hi.from, hi.to + 1);
	const gap = lines.slice(hi.to + 1, lo.from);
	const before = lines.slice(0, hi.from);
	const after = lines.slice(lo.to + 1);
	const a = upper[0]!.match(ORDINAL);
	const b = lower[0]!.match(ORDINAL);
	if (a && b) {
		upper[0] = upper[0]!.replace(ORDINAL, `$1${b[2]}`);
		lower[0] = lower[0]!.replace(ORDINAL, `$1${a[2]}`);
	}
	const sep = (l: string | undefined) => (unit.top && l?.trim() ? [''] : []);
	const above = sep(before.at(-1));
	const between = unit.top && !gap.length ? [''] : gap;
	const below = sep(after[0]);
	const next = [...before, ...above, ...upper, ...between, ...lower, ...below, ...after];
	const up = hi.from + above.length;
	const mid = up + upper.length;
	const down = mid + between.length;
	const delta = next.length - lines.length;
	const map = (l: number) => {
		if (l < hi.from) return l;
		if (l > lo.to) return l + delta;
		if (l >= lo.from) return up + l - lo.from;
		if (l > hi.to) return mid + l - hi.to - 1;
		return down + l - hi.from;
	};
	return { body: next.join('\n'), line: map(line), map };
}
