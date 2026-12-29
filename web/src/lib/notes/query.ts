// A surface should call `classify` instead of testing the query string itself,
// so no two surfaces classify a string differently.
//
// The title:, text:, created: and updated: operators aren't implemented, and a
// valid one is free text. Their other forms are reserved, so implementing one
// only adds results to queries that are empty now.

import { TAG_NAME } from './tags';
import type { Note } from './types';

export type Query =
	| { kind: 'all' }
	| { kind: 'untagged' }
	| { kind: 'tag'; name: string }
	/** A leading run of tag terms and the free text after it. `-` is the
	    untagged term; `tail` is empty for a tag-only query. */
	| { kind: 'and'; tags: string[]; tail: string }
	| { kind: 'reserved' }
	| { kind: 'free'; text: string };

/** The only whitespace the language has. Native trim() also strips U+00A0
    and U+FEFF, which are ordinary characters here, and JS and Rust disagree
    about which of those they strip. */
const WS = new Set(['\t', '\n', '\r', ' ']);

const TERM = new RegExp(`^tag:(${TAG_NAME}|-)$`, 'u');
const CLAIMED = /^(-?)(tag|title|text|created|updated):/;
const PREFIX = String.raw`\d{4}(?:-\d{2}(?:-\d{2})?)?`;
const TIME = new RegExp(`^${PREFIX}(?:\\.\\.${PREFIX})?$`);

export function isSpace(c: string): boolean {
	return WS.has(c);
}

/** The one trim a query string takes. */
export function normalize(q: string): string {
	let i = 0;
	let j = q.length;
	while (i < j && WS.has(q[i]!)) i++;
	while (j > i && WS.has(q[j - 1]!)) j--;
	return q.slice(i, j);
}

/**
 * A surface that writes terms into the string should splice at `end`, not
 * parse it again.
 */
export function tagRun(s: string): { tags: string[]; end: number } {
	const tags: string[] = [];
	let i = 0;
	while (i < s.length && WS.has(s[i]!)) i++;
	for (;;) {
		let j = i;
		while (j < s.length && !WS.has(s[j]!)) j++;
		const term = TERM.exec(s.slice(i, j));
		if (!term) return { tags, end: i };
		tags.push(term[1]!);
		i = j;
		while (i < s.length && WS.has(s[i]!)) i++;
	}
}

function firstToken(s: string): string {
	let i = 0;
	while (i < s.length && !WS.has(s[i]!)) i++;
	return s.slice(0, i);
}

export function classify(raw: string): Query {
	const q = normalize(raw);
	if (q === '') return { kind: 'all' };
	const { tags, end } = tagRun(q);
	if (tags.length === 0) return unled(q);
	const tail = q.slice(end);
	if (tail === '' && tags.length === 1)
		return tags[0] === '-' ? { kind: 'untagged' } : { kind: 'tag', name: tags[0]! };
	if (CLAIMED.test(firstToken(tail))) return { kind: 'reserved' };
	return { kind: 'and', tags, tail };
}

function unled(q: string): Query {
	const free: Query = { kind: 'free', text: q };
	const tok = firstToken(q);
	const op = CLAIMED.exec(tok);
	if (!op) return free;
	const neg = op[1];
	const name = op[2]!;
	const reserved: Query = { kind: 'reserved' };
	const val = tok.slice(name.length + 1);
	if (neg || val === '') return reserved;
	// a valid term would have joined the run, so this isn't a tag name
	if (name === 'tag') return reserved;
	// a bare value is one token; the rest of the query is reserved for conjunction
	const sole = tok.length === q.length;
	if (name === 'created' || name === 'updated') return sole && TIME.test(val) ? free : reserved;
	if (val[0] !== '"') return sole ? free : reserved;
	const open = name.length + 1;
	const close = q.indexOf('"', open + 1);
	return close > open + 1 && close === q.length - 1 ? free : reserved;
}

export function tagsOf(q: Query): string[] {
	if (q.kind === 'tag') return [q.name];
	if (q.kind === 'untagged') return ['-'];
	return q.kind === 'and' ? q.tags : [];
}

export function freeText(q: Query): string | null {
	if (q.kind === 'free') return q.text;
	return q.kind === 'and' && q.tail !== '' ? q.tail : null;
}

/** Every note counts as the viewer's until `me` is known. */
export function isOwn(note: Pick<Note, 'owner'>, me: string | null): boolean {
	return me === null || note.owner === undefined || note.owner === me;
}

/** Every tag-term filter should use this predicate. */
export function carriesAll(
	note: Pick<Note, 'tags' | 'owner'>,
	tags: readonly string[],
	me: string | null
): boolean {
	// a loop, not `every`, because this runs once per note per keystroke
	for (const t of tags) {
		if (t === '-' ? note.tags.length > 0 || !isOwn(note, me) : !note.tags.includes(t)) return false;
	}
	return true;
}
