// Knuth-Plass layout of the md Inline tree. It returns per-line Inline[]
// arrays for a Svelte snippet to render, not DOM, so wikilinks and footnote
// buttons stay Svelte elements.
//
// Every rendered line is an exact substring of the paragraph's display text.
// Stretch and shrink must be the same for every space in a paragraph, because
// a line's slack is set as one `word-spacing` value. Space widths can differ.

import { breakLines, RAGGED_ABOVE, type Breaker, type Line } from '$lib/kp/breaker';
import type { Hyphenator } from '$lib/kp/hyphen';
import { BOX, INFINITE, ItemBuilder, PENALTY, type Items } from '$lib/kp/items';
import type { Inline, LeafInline, SpanKind } from './md';

/** A leaf of the flattened tree, under the styled spans in `path`. */
export interface Leaf {
	path: SpanKind[];
	token: LeafInline;
	/** Display text, with whitespace runs collapsed to single spaces. */
	text: string;
	/** Unbreakable: footnote refs, and code spans, whose spaces must not take
	    word-spacing. */
	atom: boolean;
}

export interface MeasureCtx {
	/** Width of substring `s` rendered in `leaf`'s style, decorations included
	    (code padding, fnref brackets). */
	leaf(leaf: Leaf, s: string): number;
	space(leaf: Leaf): number;
	spaceStretch: number;
	spaceShrink: number;
}

export interface KpLine {
	toks: Inline[];
	/** Extra px on each space of this line (CSS word-spacing). */
	spacing: number;
	/** The line's slice of the display text. A `soft` line also shows a hyphen
	    the text doesn't contain. */
	text: string;
	/** How the line ended: broken mid-word with a hyphen to draw (`soft`),
	    broken after a hyphen already in the text (`hard`), or at a space, a
	    newline or the paragraph's end (`null`). Either hyphen means the next
	    line continues the word, so re-joining the two must not insert a space. */
	hyphen: 'soft' | 'hard' | null;
	/** The line ends at a newline in the source. */
	nl?: true;
}

// A non-breaking space must stay a character in a box, not become glue.
const canon = (s: string) => s.replace(/[^\S\u00a0]+/g, ' ');

function walk(toks: Inline[], path: SpanKind[], out: Leaf[]) {
	for (const t of toks) {
		switch (t.kind) {
			case 'strong':
			case 'em':
			case 'del':
				walk(t.children, [...path, t.kind], out);
				break;
			case 'code':
				out.push({ path, token: t, text: canon(t.text), atom: true });
				break;
			case 'fnref':
				out.push({ path, token: t, text: t.label, atom: true });
				break;
			case 'link':
				out.push({ path, token: t, text: canon(t.text ?? t.title), atom: false });
				break;
			case 'extlink':
				out.push({ path, token: t, text: canon(t.text), atom: false });
				break;
			case 'text':
				out.push({ path, token: t, text: canon(t.text), atom: false });
		}
	}
}

function flattenInline(toks: Inline[]): Leaf[] {
	const out: Leaf[] = [];
	walk(toks, [], out);
	return out;
}

/**
 * Only plain body text is hyphenated. The hyphen a break shows is drawn by a
 * `::after` on the line span, which inherits the paragraph's style and not the
 * fragment's.
 */
const plain = (leaf: Leaf) => leaf.token.kind === 'text' && leaf.path.length === 0;

/** TeX's \hyphenpenalty: the cost of breaking where the patterns allow it. */
const HYPHEN_PENALTY = 50;
/** TeX's \exhyphenpenalty: breaking after a hyphen the author wrote. */
const EX_HYPHEN_PENALTY = 50;
/** Shortest piece an existing hyphen may leave on either side of a break. */
const MIN_SEGMENT = 2;

/**
 * Offsets in `word` just after a hyphen it already contains. None for a word
 * with a non-breaking space, since a cut could open the next line with an
 * NBSP, which `white-space: pre` renders as an indent.
 */
function exHyphens(word: string): number[] {
	const cuts: number[] = [];
	if (word.includes('\u00a0')) return cuts;
	let from = 0;
	for (let i = 0; i < word.length - 1; i++) {
		if (word[i] !== '-') continue;
		const next = word.indexOf('-', i + 1);
		const to = next < 0 ? word.length : next;
		if (i - from >= MIN_SEGMENT && to - (i + 1) >= MIN_SEGMENT) {
			cuts.push(i + 1);
			from = i + 1;
		}
	}
	return cuts;
}

/** One word as fragment boxes between flagged penalties. A discretionary
    penalty has the width of the hyphen the line would draw. */
function addWord(
	b: ItemBuilder,
	leaf: Leaf,
	li: number,
	start: number,
	end: number,
	m: MeasureCtx,
	hyphenate: Hyphenator
) {
	const word = leaf.text.slice(start, end);
	const cuts = exHyphens(word);
	// sliceLine detects a drawn hyphen by the penalty's width, so a measurer
	// that returns 0 for '-' doesn't get discretionary breaks.
	const hyphenW = m.leaf(leaf, '-');
	let from = 0;
	for (let c = 0; c <= cuts.length; c++) {
		const to = c < cuts.length ? cuts[c]! : word.length;
		if (c > 0) b.penalty(EX_HYPHEN_PENALTY, 0, true);
		const frags = hyphenW > 0 ? hyphenate(word.slice(from, to)) : [word.slice(from, to)];
		let at = from;
		for (const [f, frag] of frags.entries()) {
			if (f > 0) b.penalty(HYPHEN_PENALTY, hyphenW, true);
			b.box(m.leaf(leaf, frag), li, start + at, start + at + frag.length);
			at += frag.length;
		}
		from = to;
	}
}

/** A word, or the part of one in a single leaf. */
interface Run {
	li: number;
	start: number;
	end: number;
	/** The space this run follows, or null when no breakpoint precedes it. */
	glue: { leaf: number; at: number; width: number } | null;
}

/**
 * A word that crosses a style boundary ("foo**bar**") becomes adjacent boxes
 * with no break between them, as in the browser.
 */
function buildItems(leaves: Leaf[], m: MeasureCtx, hyphenate: Hyphenator | null = null): Items {
	// A space only becomes glue when a run follows it, or the breaker could set
	// an empty last line. Spaces collapse to one across leaf boundaries, as the
	// browser collapses them across elements.
	const runs: Run[] = [];
	let pending: Run['glue'] = null;
	const run = (li: number, start: number, end: number) => {
		runs.push({ li, start, end, glue: runs.length ? pending : null });
		pending = null;
	};
	for (const [li, leaf] of leaves.entries()) {
		const s = leaf.text;
		if (leaf.atom) {
			if (s) run(li, 0, s.length);
			continue;
		}
		let i = 0;
		while (i < s.length) {
			if (s[i] === ' ') {
				pending ??= { leaf: li, at: i, width: m.space(leaf) };
				i++;
			} else {
				const start = i;
				while (i < s.length && s[i] !== ' ') i++;
				run(li, start, i);
			}
		}
	}

	const b = new ItemBuilder(leaves.length * 8 + 8);
	for (const [r, { li, start, end, glue }] of runs.entries()) {
		if (glue) b.glue(glue.width, m.spaceStretch, m.spaceShrink, glue.leaf, glue.at);
		const leaf = leaves[li]!;
		// The patterns score a whole word, so a run that a style boundary or an
		// atom splits from the rest of its word isn't hyphenated.
		const whole =
			(r === 0 || glue !== null) && (r + 1 === runs.length || runs[r + 1]!.glue !== null);
		if (hyphenate && whole && plain(leaf)) addWord(b, leaf, li, start, end, m, hyphenate);
		else b.box(m.leaf(leaf, leaf.text.slice(start, end)), li, start, end);
	}
	return b.finish().build();
}

function terminal(leaf: Leaf, slice: string, cont: boolean): Inline {
	const t = leaf.token;
	switch (t.kind) {
		case 'link':
			// `cont` marks the trailing fragments of a link broken across lines,
			// so link enumeration (n/N, f hints) counts the link once.
			return { kind: 'link', title: t.title, text: slice, cont };
		case 'extlink':
			return { kind: 'extlink', text: slice, href: t.href, cont };
		case 'code':
			return { kind: 'code', text: slice };
		case 'fnref':
			return { kind: 'fnref', label: t.label };
		case 'text':
			return { kind: 'text', text: slice };
	}
}

/** Re-nest a line's leaf slices under their strong/em/del wrappers. */
function rebuild(runs: { leaf: Leaf; slice: string; cont: boolean }[]): Inline[] {
	const root: Inline[] = [];
	const stack: { kind: SpanKind; children: Inline[] }[] = [];
	const top = () => stack.at(-1)?.children ?? root;
	for (const { leaf, slice, cont } of runs) {
		let d = 0;
		while (d < stack.length && d < leaf.path.length && stack[d]!.kind === leaf.path[d]) d++;
		stack.length = d;
		while (stack.length < leaf.path.length) {
			const node = { kind: leaf.path[stack.length]!, children: [] as Inline[] };
			top().push(node);
			stack.push(node);
		}
		top().push(terminal(leaf, slice, cont));
	}
	return root;
}

function sliceLine(
	leaves: Leaf[],
	items: Items,
	line: Line,
	m: MeasureCtx,
	seen: Set<number>
): KpLine {
	// One [lo, hi) slice per leaf includes the interior spaces, because glue
	// has the leaf and offset of its space.
	const runs: { leaf: Leaf; slice: string; cont: boolean }[] = [];
	let curLeaf = -1;
	let lo = 0;
	let hi = 0;
	const push = () => {
		if (curLeaf < 0) return;
		const leaf = leaves[curLeaf]!;
		runs.push({
			leaf,
			slice: leaf.text.slice(lo, hi),
			cont: seen.has(curLeaf)
		});
		seen.add(curLeaf);
	};
	for (let i = line.start; i < line.end; i++) {
		const lf = items.leaf[i]!;
		// penalties and the final fill glue have no leaf
		if (lf < 0) continue;
		if (lf !== curLeaf) {
			push();
			curLeaf = lf;
			lo = items.start[i]!;
		}
		hi = items.end[i]!;
	}
	push();

	// The paragraph's terminator is a flagged forced penalty, so only a finite
	// one is a hyphen. Only a drawn hyphen's penalty has a width.
	const at = line.end;
	const hyph =
		items.type[at] === PENALTY && items.flagged[at] && items.penalty[at]! > -INFINITE
			? items.width[at]! > 0
				? 'soft'
				: 'hard'
			: null;

	const { ratio } = line;
	return {
		toks: rebuild(runs),
		spacing: ratio > RAGGED_ABOVE ? 0 : ratio * (ratio >= 0 ? m.spaceStretch : m.spaceShrink),
		text: runs.map((r) => r.slice).join(''),
		hyphen: hyph
	};
}

export interface LayoutOptions {
	breaker?: Breaker;
	/** Px to take off the measure. Canvas and DOM widths can differ by a
	    fraction of a pixel, and with `white-space: pre` a line slightly too
	    long overflows instead of wrapping. */
	safetyPx?: number;
	/** Omit to only break at spaces. */
	hyphenate?: Hyphenator | null;
}

function splitAtNewlines(inline: Inline[]): Inline[][] {
	const pieces: Inline[][] = [[]];
	const walk = (toks: Inline[], wrap: (t: Inline) => Inline) => {
		for (const t of toks) {
			if (t.kind === 'text' && t.text.includes('\n')) {
				t.text.split('\n').forEach((text, k) => {
					if (k) pieces.push([]);
					if (text) pieces.at(-1)!.push(wrap({ kind: 'text', text }));
				});
			} else if (t.kind === 'strong' || t.kind === 'em' || t.kind === 'del') {
				const kind = t.kind;
				walk(t.children, (child) => wrap({ kind, children: [child] }));
			} else pieces.at(-1)!.push(wrap(t));
		}
	};
	walk(inline, (t) => t);
	return pieces;
}

/**
 * A newline in the text ends a line, ragged. A source line with nothing to
 * set, such as one of only a closing `**`, doesn't set a line. Null when
 * the paragraph has no typeset material or an atom is wider than the
 * measure.
 */
export function layoutParagraph(
	inline: Inline[],
	width: number,
	m: MeasureCtx,
	opts: LayoutOptions = {}
): KpLine[] | null {
	const runs: KpLine[][] = [];
	for (const piece of splitAtNewlines(inline)) {
		const lines = layoutPiece(piece, width, m, opts);
		if (!lines) return null;
		if (lines.length) runs.push(lines);
	}
	for (const lines of runs.slice(0, -1)) lines.at(-1)!.nl = true;
	return runs.length ? runs.flat() : null;
}

/** Empty when `inline` has no typeset material, null when it must fall back. */
function layoutPiece(
	inline: Inline[],
	width: number,
	m: MeasureCtx,
	opts: LayoutOptions
): KpLine[] | null {
	const leaves = flattenInline(inline);
	const items = buildItems(leaves, m, opts.hyphenate);
	// the items are only the terminator from finish()
	if (items.n <= 3) return [];
	const lineWidth = width - (opts.safetyPx ?? 0);
	// An atom wider than the measure would be set overfull and clipped by
	// .body, so fall back to the browser, which wraps inside it. Text with no
	// space before or after the atom, as in `(`code`).`, has to fit with it.
	let run = 0;
	let atomic = false;
	for (let i = 0; i < items.n; i++) {
		if (items.type[i] !== BOX) {
			run = 0;
			atomic = false;
			continue;
		}
		run += items.width[i]!;
		atomic ||= leaves[items.leaf[i]!]!.atom;
		if (atomic && run > lineWidth) return null;
	}
	const lines = breakLines(items, { lineWidth, breaker: opts.breaker });
	const seen = new Set<number>();
	return lines.map((line) => sliceLine(leaves, items, line, m, seen));
}
