// A note without a typed title is a draft. No `[[Title]]` resolves to it, and
// lists show a label derived from its first line. The server derives the label
// on every commit (`derived_title`, core/src/docs.rs). deriveTitle must match
// it, or a captured note's label changes when the note reaches the server.

import { imageLine } from '$lib/blobs/name';

import type { Note } from './types';

// A bracket breaks the `[[…]]` around a title, a `|` opens an alias, and a
// title is one line.
const BANNED = /[[\]|\n]/g;

export const TITLE_CHARS_NOTICE = 'brackets [] and | are not allowed in titles';

/** `dropped` is only true for a banned character, not for collapsed spaces. */
export type CleanedTitle = { title: string; dropped: boolean };

export function cleanTitle(s: string): CleanedTitle {
	const kept = s.replace(BANNED, '');
	// One space between words, as deriveTitle and the server leave it. No
	// trim, since the last space may be one still being typed.
	return { title: kept.replace(/\s+/g, ' '), dropped: kept !== s };
}

const MAX = 64;
/** Shortest word-boundary cut worth taking over a mid-word one. */
const BREAK = 40;

function labelLine(body: string): string {
	return body.split('\n').find((l) => l.trim() && !imageLine(l)) ?? '';
}

export function deriveTitle(body: string): string {
	const line = labelLine(body);
	const plain = line
		.replace(/^\s*-\s+/, '')
		.replace(BANNED, '')
		.replace(/[*`#]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	const base = plain || line.trim() || 'untitled';
	// Counted in code points, as the server counts them.
	const chars = [...base];
	if (chars.length <= MAX) return base;
	const cut = chars.slice(0, MAX).join('');
	const at = cut.lastIndexOf(' ');
	const head = at > 0 && [...cut.slice(0, at)].length > BREAK ? cut.slice(0, at) : cut;
	return head.trimEnd() + '…';
}

export function docTitled(given: unknown): given is string {
	return typeof given === 'string' && given.trim() !== '';
}

export function docTitle(given: unknown, body: string): string {
	return docTitled(given) ? given : deriveTitle(body);
}

/** Empty for a draft with no words and the `untitled` placeholder label,
    which Enter must not commit as its title. */
export function fieldTitle(note: Note): string {
	const placeholder =
		note.titled === false && labelLine(note.body) === '' && note.title === deriveTitle(note.body);
	return placeholder ? '' : note.title;
}

/** `held_label` (core/src/docs.rs) must agree. */
export function heldLabel(body: string, given: unknown): string {
	return labelLine(body) === '' && docTitled(given) ? cleanTitle(given).title : deriveTitle(body);
}

export function linkLine(body: string, title: string): string {
	const gap = body === '' || body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
	return `${gap}[[${title}]]`;
}

/** The note that has the title a doc requested, as the server writes it to
    `meta.taken`. */
export interface Taken {
	title: string;
	id: string;
	owner: string;
}

/** A title committed after the server wrote the marker has no marker yet, so
    a marker for another title counts as none. */
export function liveTaken(meta: { get(key: string): unknown }): Taken | null {
	const taken = meta.get('taken');
	const given = meta.get('title');
	if (typeof taken !== 'object' || taken === null || typeof given !== 'string') return null;
	const { title, id, owner } = taken as Record<string, unknown>;
	if (typeof title !== 'string' || typeof id !== 'string' || typeof owner !== 'string') return null;
	return title.toLowerCase() === given.toLowerCase() ? { title, id, owner } : null;
}
