// The wikilink title popup's rules. This module must not import an editor.

import { emptyTitleAlias, linkTarget } from '$lib/notes/format';
import { oddTicks } from '$lib/notes/md';
import type { Note } from '$lib/notes/types';

const DAY = 86_400_000;

/** `notes` is the corpus, read at each activation. `self` is the id of the
    note being written, which the popup leaves out. */
export interface LinkSource {
	notes: () => readonly Note[];
	self: string;
}

/** The boost should stay smaller than the gaps between kinds of match. A
    future timestamp is clock skew and counts as now. */
export function boostAt(t: number, now: number): number {
	if (Number.isNaN(t)) return 0;
	const ms = Math.max(0, now - t);
	if (ms < DAY) return 8;
	if (ms < 7 * DAY) return 4;
	if (ms < 30 * DAY) return 2;
	return 0;
}

// The popup only completes the title of `[[Title|alias]]`, so a `|` closes it.
// Excluding `[` and `]` keeps the match inside one unclosed pair.
export const OPEN_LINK = /\[\[[^\][|]*$/;
export const THIS_LINK_ONLY = new RegExp('^' + OPEN_LINK.source);

/** Requires the `]]`, so a `|` later on an unclosed line (a table cell
    separator, say) isn't read as this link's alias. */
export const LINK_TAIL = /^([^\][\n|]*)(\|[^\][\n]*)?\]\]/;

/** `query` is the text titles rank by, which is the alias while the title is
    empty. A bare `[[` with no alias after it returns null, or the next Enter
    would write a title instead of a newline. */
export function linkQuery(before: string, after: string): { typed: string; query: string } | null {
	const m = OPEN_LINK.exec(before);
	if (!m) return null;
	const typed = m[0].slice(2);
	const query = typed || emptyTitleAlias(before, after);
	return query === null ? null : { typed, query };
}

/** The renderer reads a code span as a literal atom, so a link completed
    inside one is dead. */
export function inCodeSpan(before: string, after: string): boolean {
	return oddTicks(before) && after.includes('`');
}

/** A title equal to the alias drops the alias. `back` counts the `[[` the
    caller replaces too. */
export function linkInsert(
	after: string,
	title: string,
	fresh = false
): { back: number; drop: number; insert: string } {
	const tail = LINK_TAIL.exec(after);
	const alias = tail?.[2]?.slice(1);
	const url = fresh ? linkTarget(title) : null;
	if (tail && alias !== undefined && url)
		return { back: 2, drop: tail[0].length, insert: `[${alias}](${url})` };
	if (tail && alias !== undefined && alias !== title)
		return { back: 0, drop: tail[1]!.length, insert: title };
	return { back: 0, drop: tail?.[0].length ?? 0, insert: title + ']]' };
}

/** Lowercase at the same offsets, so ranges index the original. toLowerCase
    only ever lengthens a character ('İ'). */
export function fold(s: string): string {
	const lower = s.toLowerCase();
	if (lower.length === s.length) return lower;
	let out = '';
	for (const ch of s) {
		const l = ch.toLowerCase();
		out += l.length === ch.length ? l : ch;
	}
	return out;
}

type Match = { score: number; ranges: [number, number][] };

export function matchTitle(query: string, title: string): Match | null {
	return matchFolded(fold(query), fold(title));
}

function matchFolded(q: string, t: string): Match | null {
	if (!q) return { score: 0, ranges: [] };
	const i = t.indexOf(q);
	if (i >= 0) {
		const score = i > 0 ? (/\s/.test(t[i - 1]!) ? 300 : 200) : q.length === t.length ? 500 : 400;
		return { score, ranges: [[i, i + q.length]] };
	}
	const ranges: [number, number][] = [];
	let at = 0;
	let gaps = 0;
	for (const ch of q) {
		const j = t.indexOf(ch, at);
		if (j < 0) return null;
		const last = ranges[ranges.length - 1];
		if (last?.[1] === j) last[1] = j + ch.length;
		else {
			if (last) gaps++;
			ranges.push([j, j + ch.length]);
		}
		at = j + ch.length;
	}
	return { score: 100 - gaps, ranges };
}

export interface LinkTarget {
	title: string;
	folded: string;
	t: number;
	boost: number;
}

// localeCompare's order, without its per-call setup.
const byTitle = new Intl.Collator().compare;

/** In title order, so a stable sort on score alone breaks ties by title. */
export function linkTargets(notes: readonly Note[], self: string, now: number): LinkTarget[] {
	const out: LinkTarget[] = [];
	for (const note of notes) {
		// a draft's label isn't a link target
		if (note.titled === false || note.id === self) continue;
		const t = Date.parse(note.updated_at);
		out.push({ title: note.title, folded: fold(note.title), t, boost: boostAt(t, now) });
	}
	return out.sort((a, b) => byTitle(a.title, b.title));
}

export interface TargetMatch {
	target: LinkTarget;
	ranges: [number, number][];
}

/** `targets` must be in linkTargets's order. */
export function rankTargets(
	query: string,
	targets: readonly LinkTarget[],
	limit = Infinity
): TargetMatch[] {
	const q = fold(query);
	const hits: (TargetMatch & { score: number })[] = [];
	for (const target of targets) {
		const m = matchFolded(q, target.folded);
		if (m) hits.push({ target, ranges: m.ranges, score: m.score + target.boost });
	}
	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, limit);
}

export function offersNew(query: string, listed: readonly TargetMatch[]): boolean {
	const q = fold(query);
	return query.trim() !== '' && listed.every((m) => m.target.folded !== q);
}
