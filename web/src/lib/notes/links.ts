import { recordError } from '$lib/report/errors';
import { wikilinkTitles } from './md';
import { isOwn } from './query';
import type { Note, Stub } from './types';

/** What a link to a title reaches. It follows the target's owner, never
    the link's writer. */
export type LinkState =
	| { kind: 'own'; note: Note }
	| { kind: 'friend'; note: Note }
	| { kind: 'stub'; stub: Stub }
	| { kind: 'dangling' };

/** The lookups a link state needs, which the notes store provides. */
export interface Graph {
	me: string | null;
	byTitle(title: string): Note | undefined;
	stubByTitle(title: string): Stub | undefined;
}

export function linkState(title: string, g: Graph): LinkState {
	const note = g.byTitle(title);
	if (note) return isOwn(note, g.me) ? { kind: 'own', note } : { kind: 'friend', note };
	const stub = g.stubByTitle(title);
	return stub ? { kind: 'stub', stub } : { kind: 'dangling' };
}

/** `titles` is null until the note's body is read. */
interface Reading {
	note: Note;
	titles: string[] | null;
}

export interface LinkIndex {
	readings: Map<string, Reading>;
	/** Note id to its index counted from the end of the corpus array, so a
	    prepended note doesn't change it. Read it through `place`. */
	pos: Map<string, number>;
	/** Lowercased title to the ids with it. */
	byTitle: Map<string, Set<string>>;
	/** The ids in a `byTitle` set of two or more. */
	twins: Set<string>;
	/** Lowercased link target to the ids linking it. */
	sources: Map<string, Set<string>>;
	/** Ids whose last read threw. Logged once, and read again at the next
	    build, since whether a body is too deep can depend on the stack depth
	    of the read. */
	unreadable: Set<string>;
}

export const emptyIndex = (): LinkIndex => ({
	readings: new Map(),
	pos: new Map(),
	byTitle: new Map(),
	twins: new Set(),
	sources: new Map(),
	unreadable: new Set()
});

/**
 * The corpus is written before this runs, so one unreadable body must not
 * throw.
 */
function read(idx: LinkIndex, n: Note): string[] {
	const body = n.body;
	if (typeof body !== 'string' || !body.includes('[[')) {
		idx.unreadable.delete(n.id);
		return [];
	}
	const seen = new Set<string>();
	try {
		for (const t of wikilinkTitles(body)) seen.add(t.toLowerCase());
	} catch (err) {
		if (!idx.unreadable.has(n.id)) {
			idx.unreadable.add(n.id);
			recordError(`links unreadable in note ${n.id}`, err);
		}
		return [];
	}
	idx.unreadable.delete(n.id);
	return [...seen];
}

function bucket(m: Map<string, Set<string>>, key: string): Set<string> {
	let s = m.get(key);
	if (s === undefined) {
		s = new Set();
		m.set(key, s);
	}
	return s;
}

/** A draft's label isn't a title. */
function add(idx: LinkIndex, id: string, r: Reading) {
	if (r.note.titled !== false) {
		const owners = bucket(idx.byTitle, r.note.title.toLowerCase());
		owners.add(id);
		if (owners.size > 1) for (const twin of owners) idx.twins.add(twin);
	}
	if (r.titles !== null) for (const t of r.titles) bucket(idx.sources, t).add(id);
}

function drop(idx: LinkIndex, id: string, r: Reading) {
	const own = r.note.title.toLowerCase();
	const owners = idx.byTitle.get(own);
	if (owners?.delete(id) === true) {
		idx.twins.delete(id);
		if (owners.size === 1) for (const last of owners) idx.twins.delete(last);
		if (owners.size === 0) idx.byTitle.delete(own);
	}
	if (r.titles === null) return;
	for (const t of r.titles) {
		const srcs = idx.sources.get(t);
		if (srcs?.delete(id) === true && srcs.size === 0) idx.sources.delete(t);
	}
}

/** Doesn't read a body, so `byTitle` is complete after this alone. */
export function buildIndex(next: Note[], prev: LinkIndex): LinkIndex {
	const idx = emptyIndex();
	for (const id of prev.unreadable) idx.unreadable.add(id);
	for (let i = 0; i < next.length; i++) {
		const n = next[i]!;
		const id = n.id;
		let r = prev.readings.get(id);
		if (r === undefined) r = { note: n, titles: null };
		else if (r.note !== n) {
			if (r.note.body === n.body) r.note = n;
			else {
				idx.unreadable.delete(id);
				r = { note: n, titles: null };
			}
		}
		idx.readings.set(id, r);
		idx.pos.set(id, next.length - 1 - i);
		add(idx, id, r);
	}
	for (const id of idx.unreadable) {
		const r = idx.readings.get(id);
		if (r === undefined) idx.unreadable.delete(id);
		else r.titles = null;
	}
	return idx;
}

/** `backlinksOf` requires every body read; `byTitle` never does. */
export function settleLinks(idx: LinkIndex) {
	for (const [id, r] of idx.readings) {
		if (r.titles !== null) continue;
		r.titles = read(idx, r.note);
		for (const t of r.titles) bucket(idx.sources, t).add(id);
	}
}

/** `all` must be the corpus the index was last built or prepended from. */
export function place(idx: LinkIndex, all: Note[], id: string): number | undefined {
	const p = idx.pos.get(id);
	return p === undefined ? undefined : all.length - 1 - p;
}

/** Assumes the corpus only grew at the front, by `all.length - pos.size` notes, so a
    delete together with a prepend gives a wrong index. False means rebuild. */
export function prependIndex(idx: LinkIndex, all: Note[]): boolean {
	const added = all.length - idx.pos.size;
	if (added < 0) return false;
	for (let i = 0; i < added; i++) {
		const n = all[i]!;
		if (idx.pos.has(n.id)) return false;
		const r: Reading = { note: n, titles: null };
		idx.readings.set(n.id, r);
		idx.pos.set(n.id, all.length - 1 - i);
		add(idx, n.id, r);
	}
	return true;
}

/**
 * For a write that replaced one note in place and left every position
 * alone. False means the corpus moved and the index requires a rebuild.
 */
export function patchIndex(idx: LinkIndex, all: Note[], id: string): boolean {
	const i = place(idx, all, id);
	// not in the corpus, so nothing to patch
	if (i === undefined) return true;
	const n = all[i];
	if (n?.id !== id) return false;
	const was = idx.readings.get(id);
	let r: Reading;
	if (was === undefined) r = { note: n, titles: null };
	else {
		drop(idx, id, was);
		if (was.note.body === n.body) r = was;
		else {
			idx.unreadable.delete(id);
			r = { note: n, titles: null };
		}
	}
	r.note = n;
	idx.readings.set(id, r);
	add(idx, id, r);
	return true;
}
