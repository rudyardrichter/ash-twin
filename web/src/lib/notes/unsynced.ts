// Notes with a local edit the server may lack. A closed doc has no socket, so
// without this list an offline edit waits for its note to reopen, and
// sign-out's wipe deletes it. A note whose doc was never ready has its edit in
// a stored save (./saves), and is listed the same way.

import { newImageNames } from '$lib/blobs/name';

import { SharedList } from './shared-list';

// Browser test files share one origin, run side by side and reuse note ids,
// so each module instance there takes its own entry.
const KEY =
	import.meta.env.MODE === 'test' ? `ashtwin:unsynced:${Math.random()}` : 'ashtwin:unsynced';
const SAVES = import.meta.env.MODE === 'test' ? `ashtwin:saves:${Math.random()}` : 'ashtwin:saves';
const TAGS = import.meta.env.MODE === 'test' ? `ashtwin:tags:${Math.random()}` : 'ashtwin:tags';
const TITLES =
	import.meta.env.MODE === 'test' ? `ashtwin:titles:${Math.random()}` : 'ashtwin:titles';

export interface Link {
	wsconnected: boolean;
	synced: boolean;
}

/**
 * Tracks whether the server has stored every update this replica took from
 * anywhere but its socket. y-websocket has no acknowledgement, so this asks
 * the server to echo a token once every earlier frame from this socket is
 * logged. Once `synced` is true, this client has replied to the server's
 * opening sync message with every edit the server lacked, so an ask covers
 * those too.
 */
export class Delivery {
	#link: () => Link;
	#ask: (token: number) => void;
	#made = 0;
	#stored = 0;
	#asked: number | null = null;

	constructor(link: () => Link, ask: (token: number) => void) {
		this.#link = link;
		this.#ask = ask;
	}

	get up(): boolean {
		const link = this.#link();
		return link.wsconnected && link.synced;
	}

	made(): void {
		this.#made++;
	}

	get mark(): number {
		return this.#made;
	}

	/** As `settled()`, but doesn't ask the server for an echo. */
	get done(): boolean {
		return this.up && this.#stored >= this.#made;
	}

	/** Whether the server has stored the updates up to `through`, also while
	    the link is down. */
	has(through: number): boolean {
		return this.#stored >= through;
	}

	/** Whether the link is up and the server has stored the updates up to
	    `through`. Asks for an echo while they aren't. */
	settled(through = this.#made): boolean {
		if (this.#stored < through) this.ask();
		return this.up && this.#stored >= through;
	}

	ask(): void {
		if (!this.up || this.#stored === this.#made || this.#asked !== null) return;
		this.#asked = this.#made;
		this.#ask(this.#made);
	}

	/** An echo from an earlier socket still counts, since the server logged
	    that socket's earlier frames before it sent the echo. */
	answered(token: number): void {
		this.#stored = Math.max(this.#stored, token);
		if (this.#asked !== null && token >= this.#asked) this.#asked = null;
	}

	closed(): void {
		this.#asked = null;
	}
}

const listeners = new Set<() => void>();

/** Raised each time this tab takes an id out of the list, and at each change
    that another tab makes to it. A doc that marked its id before then must
    mark it again at its next edit. A clear of storage doesn't raise it. */
let left = 0;

export const unsentLeft = (): number => left;

/** A mark that storage refuses stays in this page, which then keeps the doc
    open and warns at sign-out. */
const list = new SharedList(KEY);

list.onChange(({ removed, own }) => {
	if (!own) return;
	if (removed.length > 0) left++;
	for (const f of listeners) f();
});

export function markUnsynced(id: string): void {
	list.add(id);
}

export function forgetUnsynced(id: string): void {
	list.delete([id]);
}

/** A stored write isn't in this list. */
export function unsentDocs(): string[] {
	return list.ids();
}

export function unsyncedIds(): string[] {
	return [...new Set([...list.ids(), ...savedNotes(), ...taggedNotes(), ...titledNotes()])];
}

/** Whether the list of unsent docs has the id, read from storage now. A
    stored write isn't in that list. */
export function isUnsynced(id: string): boolean {
	return list.hasNow(id);
}

export function hasStored(note: string): boolean {
	return savedNotes().has(note) || taggedNotes().has(note) || titledNotes().has(note);
}

/** The highest seq that a stored write recorded for the note's encrypted row,
    or null when none recorded one. rows.ts takes the larger of this and the
    doc's mark, so a doc whose database the browser evicted still has a mark
    while a write is stored. */
export function storedMark(note: string): number | null {
	if (!hasStored(note)) return null;
	const marks = [
		...Object.values(storedSaves())
			.filter((s) => s.note === note)
			.map((s) => s.mark),
		storedTags()[note]?.mark,
		storedTitles()[note]?.mark
	].filter((m) => m !== undefined);
	return marks.length > 0 ? Math.max(...marks) : null;
}

let notesSaved: Set<string> | null = null;

/** Cached, since a corpus refresh calls this once per note. */
export function savedNotes(): Set<string> {
	return (notesSaved ??= new Set(Object.values(storedSaves()).map((s) => s.note)));
}

let notesTagged: Set<string> | null = null;

/** Cached, since a doc flush calls this on every keystroke. */
export function taggedNotes(): Set<string> {
	return (notesTagged ??= new Set(Object.keys(storedTags())));
}

let notesTitled: Set<string> | null = null;

export function titledNotes(): Set<string> {
	return (notesTitled ??= new Set(Object.keys(storedTitles())));
}

export const savesChanged = (e: StorageEvent) => e.key === SAVES || e.key === null;

/** Listeners for another tab's change to the list of unsent docs, or a clear
    of storage. */
const elsewhere = new Set<() => void>();

export function onUnsyncedElsewhere(f: () => void): () => void {
	elsewhere.add(f);
	return () => void elsewhere.delete(f);
}

if (typeof window !== 'undefined')
	window.addEventListener('storage', (e) => {
		const tags = e.key === TAGS || e.key === null;
		const titles = e.key === TITLES || e.key === null;
		if (savesChanged(e)) {
			notesSaved = null;
			savesSeen++;
		}
		if (tags) notesTagged = null;
		if (titles) notesTitled = null;
		if (tags || titles || savesChanged(e)) for (const f of listeners) f();
		const unsent = e.key === KEY || e.key?.startsWith(`${KEY}/`);
		if (unsent) left++;
		if (unsent || e.key === null) for (const f of elsewhere) f();
	});

let savesSeen = 0;

export const savesVersion = () => savesSeen;

export class BrokenUpdate extends Error {}

export function encodeUpdate(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

export function decodeUpdate(text: string): Uint8Array {
	try {
		return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
	} catch {
		throw new BrokenUpdate('a stored update is not base64');
	}
}

/**
 * Body writes to `note` made while its doc wasn't ready, from `base`. `seq`
 * is the log seq of the row that showed `base`, or null when it had none and
 * the save builds on the doc's current state. `updates` are base64 Yjs
 * updates of the edit so far, made on the doc as of `seq` and stored before
 * they are sent, so a retry or a second page can't write the edit twice.
 * `sent` is the body those updates make, and `body` the latest one written.
 */
export interface Save {
	note: string;
	seq: number | null;
	base: string;
	updates: string[];
	sent: string | null;
	body: string;
	/** The id of the draft that takes `body` when the server refuses it. */
	draft?: string;
	/** The note's title when the save began, for the notice that shows where a
	    refused edit went. The note can be gone from the corpus by then. */
	about?: string;
	/** The note was private at some time while the save was stored. A row that
	    is encrypted or refused counts as private. Once set, it stays. */
	private?: true;
	/** The highest seq of the note's encrypted row while the save was stored,
	    not counting a refused row. */
	mark?: number;
}

/** `own` is true when this page wrote all of the save. */
export interface SaveEdit {
	own: boolean;
	names: readonly string[];
}

export const saveEdit = (save: Pick<Save, 'base' | 'body'>, own: boolean): SaveEdit => ({
	own,
	names: newImageNames(save.base, save.body)
});

const optional = (v: unknown, type: 'string' | 'number'): boolean =>
	v === undefined || typeof v === type;

function isSave(v: unknown): v is Save {
	if (typeof v !== 'object' || v === null) return false;
	const s = v as Record<string, unknown>;
	return (
		typeof s.note === 'string' &&
		(s.seq === null || typeof s.seq === 'number') &&
		typeof s.base === 'string' &&
		Array.isArray(s.updates) &&
		s.updates.every((u) => typeof u === 'string') &&
		(s.sent === null || typeof s.sent === 'string') &&
		typeof s.body === 'string' &&
		optional(s.draft, 'string') &&
		optional(s.about, 'string') &&
		(s.private === undefined || s.private === true) &&
		optional(s.mark, 'number')
	);
}

/** By key, in the order written. Read fresh each time, since every page
    writes here. localStorage is user-writable. */
export function storedSaves(): Record<string, Save> {
	let saved: unknown;
	try {
		saved = JSON.parse(localStorage.getItem(SAVES) || '{}');
	} catch {
		saved = {};
	}
	if (typeof saved !== 'object' || saved === null) return {};
	return Object.fromEntries(Object.entries(saved).filter(([, v]) => isSave(v))) as Record<
		string,
		Save
	>;
}

function writeSaves(change: (all: Record<string, Save>) => boolean): boolean {
	const all = storedSaves();
	if (!change(all)) return true;
	let stored = true;
	try {
		localStorage.setItem(SAVES, JSON.stringify(all));
	} catch {
		stored = false;
	}
	notesSaved = null;
	savesSeen++;
	for (const f of listeners) f();
	return stored;
}

/** False when storage refused the write. */
export function storeSave(key: string, save: Save | null): boolean {
	return writeSaves((all) => {
		if (save) {
			// Last in the order written, so the store's `withSaves` uses it.
			delete all[key];
			all[key] = save;
		} else if (key in all) delete all[key];
		else return false;
		return true;
	});
}

export function forgetSaves(note: string): void {
	writeSaves((all) => {
		const keys = Object.keys(all).filter((k) => all[k]!.note === note);
		for (const k of keys) delete all[k];
		return keys.length > 0;
	});
	storeTags(note, null);
	storeTitle(note, null);
}

/** A tag list written while the note's doc wasn't ready. `before` is the
    list the row showed before the first unsent write, which a refusal puts
    back. */
export interface TagSave {
	tags: string[];
	before: string[];
	/** As in Save. */
	about?: string;
	mark?: number;
}

const strings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((t) => typeof t === 'string');

function isTagSave(v: unknown): v is TagSave {
	if (typeof v !== 'object' || v === null) return false;
	const { tags, before, about, mark } = v as Record<string, unknown>;
	return strings(tags) && strings(before) && optional(about, 'string') && optional(mark, 'number');
}

/** By note. Read fresh each time, as storedSaves is. */
export function storedTags(): Record<string, TagSave> {
	let saved: unknown;
	try {
		saved = JSON.parse(localStorage.getItem(TAGS) || '{}');
	} catch {
		saved = {};
	}
	if (typeof saved !== 'object' || saved === null) return {};
	return Object.fromEntries(Object.entries(saved).filter(([, v]) => isTagSave(v))) as Record<
		string,
		TagSave
	>;
}

/** False when storage refused the write. */
export function storeTags(note: string, save: TagSave | null): boolean {
	const all = storedTags();
	if (save) all[note] = save;
	else if (note in all) delete all[note];
	else return true;
	let stored = true;
	try {
		localStorage.setItem(TAGS, JSON.stringify(all));
	} catch {
		stored = false;
	}
	notesTagged = null;
	for (const f of listeners) f();
	return stored;
}

/** A title typed while the note's doc wasn't ready. */
export interface TitleSave {
	title: string;
	mark?: number;
}

function isTitleSave(v: unknown): v is TitleSave {
	if (typeof v !== 'object' || v === null) return false;
	const { title, mark } = v as Record<string, unknown>;
	return typeof title === 'string' && optional(mark, 'number');
}

export function storedTitles(): Record<string, TitleSave> {
	let saved: unknown;
	try {
		saved = JSON.parse(localStorage.getItem(TITLES) || '{}');
	} catch {
		saved = {};
	}
	if (typeof saved !== 'object' || saved === null) return {};
	return Object.fromEntries(Object.entries(saved).filter(([, v]) => isTitleSave(v))) as Record<
		string,
		TitleSave
	>;
}

/** False when storage refused the write. */
export function storeTitle(note: string, save: TitleSave | null): boolean {
	const all = storedTitles();
	if (save) all[note] = save;
	else if (note in all) delete all[note];
	else return true;
	let stored = true;
	try {
		localStorage.setItem(TITLES, JSON.stringify(all));
	} catch {
		stored = false;
	}
	notesTitled = null;
	for (const f of listeners) f();
	return stored;
}

export function onUnsyncedChange(f: () => void): () => void {
	listeners.add(f);
	return () => void listeners.delete(f);
}

export function notifySaves(): void {
	savesSeen++;
	for (const f of listeners) f();
}

/** Settle checks wait this long after an edit, so a typing burst costs one. */
const SETTLE_MS = 1000;

/**
 * A keystroke writes nothing to storage once the id is marked. A check that
 * finds the link unsettled marks the id again, in case another tab removed
 * it; a check that finds the link down waits for the next sync to re-arm.
 */
export class UnsyncedDoc {
	#id: string;
	#delivery: Pick<Delivery, 'up' | 'settled'>;
	#later: (f: () => void) => void;
	#armed = false;
	/** `left` when this tab marked the id, or null once the id settled. */
	#marked: number | null = null;
	/** While set, a settle check doesn't ask for an echo. */
	#typing = false;
	#released = false;

	constructor(
		id: string,
		delivery: Pick<Delivery, 'up' | 'settled'>,
		later: (f: () => void) => void = (f) => void setTimeout(f, SETTLE_MS)
	) {
		this.#id = id;
		this.#delivery = delivery;
		this.#later = later;
	}

	edited(): void {
		if (this.#marked !== left) markUnsynced(this.#id);
		this.#marked = left;
		this.#typing = true;
		this.#arm();
	}

	synced(): void {
		this.#arm();
	}

	/** For writing being thrown away. A settle check after this doesn't mark
	    or forget the id. */
	release(): void {
		this.#released = true;
	}

	#arm(): void {
		if (this.#armed) return;
		this.#armed = true;
		this.#later(() => {
			this.#armed = false;
			if (this.#released) return;
			const typing = this.#typing;
			this.#typing = false;
			if (!typing && this.#delivery.settled()) {
				forgetUnsynced(this.#id);
				this.#marked = null;
				return;
			}
			markUnsynced(this.#id);
			this.#marked = left;
			if (this.#delivery.up) this.#arm();
		});
	}
}
