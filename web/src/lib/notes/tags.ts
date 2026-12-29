// This file should have no runes and no store.

import type { Note } from './types';

/** Shared by queries and writes, so a written tag is one a query can match.
    The body of a regex class, so `-` stays last, where it's literal. */
const TAG_CHARS = 'A-Za-z0-9_:-';
/** No name starts with `-`, so none collides with `tag:-`, the untagged term. */
export const TAG_NAME = `(?!-)[${TAG_CHARS}]+`;

const NAME = new RegExp(`^${TAG_NAME}$`, 'u');
const OUTSIDE = new RegExp(`[^\\p{White_Space}${TAG_CHARS}]`, 'gu');
const LEAD = /^[\p{White_Space}-]+/u;
const SPACE = /\p{White_Space}+/u;

export function isTagName(s: string): boolean {
	return NAME.test(s);
}

/** Whitespace and a leading `-` pass through to normalizeTag at the commit,
    so an edit that puts a dash first keeps the dash. */
export function typedTag(raw: string): string {
	return raw.replace(OUTSIDE, '');
}

/** Change this together with core's `tags::normalize`. */
export function normalizeTag(raw: string): string {
	return typedTag(raw).replace(LEAD, '').split(SPACE).filter(Boolean).join('-');
}

export function docTags(meta: unknown): string[] | undefined {
	return Array.isArray(meta) ? meta.filter((t): t is string => typeof t === 'string') : undefined;
}

/** Order-sensitive. Every write path tests for a tag change with this. */
export function tagsEqual(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((t, i) => t === b[i]);
}

export function tagCounts(all: Note[]): { tag: string; n: number }[] {
	const counts = new Map<string, number>();
	for (const note of all) for (const t of note.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
	return [...counts]
		.map(([tag, n]) => ({ tag, n }))
		.sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
}

export function tagSuggestions<T extends { tag: string }>(
	counts: T[],
	have: readonly string[],
	text: string
): T[] {
	const q = normalizeTag(text).toLowerCase();
	return counts.filter(
		({ tag }) => !have.includes(tag) && isTagName(tag) && tag.toLowerCase().includes(q)
	);
}
