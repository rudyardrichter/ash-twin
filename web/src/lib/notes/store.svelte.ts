import { recordError } from '$lib/report/errors';
import {
	ApiError,
	createApiSource,
	noteState,
	readers,
	retake,
	setReaders,
	Unreadable,
	type Readers,
	type ReadersState
} from '$lib/api/client';
import { dropRejection, messageOf } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';
import { remembered } from '$lib/auth/remembered';
import { onKeys } from '$lib/keys/state.svelte';

import { docSynced, dropDoc, emptyAt, logState, repairHeads } from './docs-chunk';
import { bodyApplier } from './docs-shared.svelte';
import { listed, onListed } from './listed';
import {
	buildIndex,
	emptyIndex,
	type LinkState,
	linkState,
	patchIndex,
	place,
	prependIndex,
	settleLinks
} from './links';
import { wikilinkTitles } from './md';
import { DOC_FIELDS, keep, type DocField } from './merge';
import { forgetGone, forgetMinted, isMinted, mintedPrivate } from './minted';
import {
	forgetSaves,
	forgetUnsynced,
	storedSaves,
	storedTags,
	type Save,
	type TagSave
} from './unsynced';
import { carriesAll, classify, freeText, isOwn, type Query, tagsOf } from './query';
import { tagsEqual } from './tags';
import type { Taken } from './title';
import type {
	Delta,
	Form,
	Listing,
	Neighbors,
	NewNote,
	Note,
	NotePatch,
	NotesSource,
	Person,
	Stub,
	TitleMatch,
	TitlesAnswer,
	WriteKind
} from './types';
import { type Build, WordIndex } from './word-index';

/** A local `updated_at`, in the server's fixed-precision RFC 3339 shape so
    it sorts as a string against the server's stamps. */
function nowStamp(): string {
	return new Date().toISOString();
}

/** A row that doesn't parse doesn't show that the server has its note. */
const parsedOnly = ({
	unreadable = [],
	malformed = []
}: Pick<Listing, 'unreadable' | 'malformed'>) => unreadable.filter((id) => !malformed.includes(id));

/** Descending byte order, the collation of fixed-shape ASCII stamps and ids. */
const desc = (x: string, y: string) => (x < y ? 1 : x > y ? -1 : 0);

/** Replaced whole and never mutated, so `$state.raw` makes it reactive. */
function snapshot<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
	return new Map(entries);
}

/** How long after the last edit a fresh link is looked up, when the edit
    didn't close a link. */
const FRESH_MS = 300;
/** The most titles one GET /api/titles takes. */
const MAX_TITLES = 50;

function linkedTitles(body: string): string[] {
	if (!body.includes('[[')) return [];
	try {
		return wikilinkTitles(body);
	} catch {
		// too deep to read; the link index reports it
		return [];
	}
}

function closers(s: string): number {
	let n = 0;
	for (let i = s.indexOf(']]'); i !== -1; i = s.indexOf(']]', i + 2)) n++;
	return n;
}

/** What the link index owes the corpus: every position ('all'), the ids
    replaced in place or put in front, or only the bodies it hasn't read
    ('links'). */
type Owed = 'none' | 'links' | 'all' | Set<string>;

/** A body or tag save not yet sent is what this device shows. Read both
    `before` maps ahead of the fetch; a save that the server takes during it
    can be missing from what the fetch returns. */
function withSaves(
	before: Record<string, Save>,
	tagsBefore: Record<string, TagSave>
): (n: Note) => Note {
	const bodies = new Map(
		[...Object.values(before), ...Object.values(storedSaves())].map((s) => [s.note, s.body])
	);
	const tagged = { ...tagsBefore, ...storedTags() };
	return (n) => {
		const body = bodies.get(n.id) ?? n.body;
		const tags = tagged[n.id]?.tags ?? n.tags;
		return body === n.body && tags === n.tags ? n : { ...n, body, tags };
	};
}

function sameImages(a: Note['images'], b: Note['images']): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const names = Object.keys(a);
	return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
}

/** Age after which the store repairs a row whose head lacks typing that the
    log has. A device can push updates and close before its snapshot. */
const HEAD_STALE_MS = 60_000;

const behind = (n: Note): boolean =>
	n.encrypted === true &&
	n.refused === undefined &&
	n.head_seq !== undefined &&
	typeof n.seq === 'number' &&
	n.seq > n.head_seq;

const staleHead = (n: Note, now: number): boolean =>
	behind(n) && now - Date.parse(n.updated_at) > HEAD_STALE_MS;

const KEYS_AGAIN_MS = 60_000;

export const UNCONFIRMED =
	"{title} shows as shared, but this device can't confirm that you shared it. Your edits are still saved locally. Make the note private to sync them.";

/** Thrown before anything is sent, by a request for a note whose form is
    `'waits'`, and by `update` for any note that isn't `'plain'`. */
export class Waits extends Error {
	constructor() {
		super('the note waits for this device to read it');
	}
}

/** One listing or delta request. At its start, `owed` is the notes with a
    pending PUT or a queued save, and `owedTags` those with a queued tag list.
    The other three are what the store did during the request. */
interface Fetch {
	owed: ReadonlySet<string>;
	owedTags: ReadonlySet<string>;
	found: Set<string>;
	written: Set<string>;
	reached: Set<string>;
}

export class NotesStore {
	/** Plain, because a teardown reads `$state` as it was before its batch's writes; an
	    index settled on that corpus is stale, and a write made from it undoes the batch. */
	#corpus: Note[] = [];
	/** Read to subscribe, never for its value. */
	#written = $state.raw<Note[]>([]);

	get #all(): Note[] {
		void this.#written;
		return this.#corpus;
	}

	set #all(next: Note[]) {
		// Assign `#written` first, so a write that Svelte rejects throws before `#corpus` changes.
		this.#written = next;
		this.#corpus = next;
	}

	#index = emptyIndex();
	/** Writes record here what they changed; the next lookup settles it. */
	#owed: Owed = 'none';

	/** The corpus, replaced and never mutated in place. */
	get all(): Note[] {
		return this.#all;
	}

	set all(next: Note[]) {
		this.#all = next;
		this.#owed = 'all';
		this.#wordIndex.replaced(this);
	}

	/** Only call this for a note replaced in place or put in front, since neither
	    moves an indexed position. */
	#owe(id: string) {
		this.#wordIndex.owe(id);
		if (this.#owed === 'all') return;
		if (this.#owed instanceof Set) this.#owed.add(id);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- index bookkeeping, never rendered
		else this.#owed = new Set([id]);
	}

	/** Updates the index on the first lookup after a write, and parses bodies
	    on the first `backlinksOf` or `outlinkCount` after that. Clears what is
	    owed before the update, so a throw leaves one stale index, not a store
	    that owes forever. */
	#settle(links: boolean) {
		const owed = this.#owed;
		if (owed !== 'none' && owed !== 'links') {
			this.#owed = 'links';
			let patched = owed !== 'all' && prependIndex(this.#index, this.#all);
			if (owed !== 'all') for (const id of owed) patched &&= patchIndex(this.#index, this.#all, id);
			if (!patched) this.#index = buildIndex(this.#all, this.#index);
		}
		if (!links || this.#owed !== 'links') return;
		this.#owed = 'none';
		settleLinks(this.#index);
	}

	/** `self`, or on a device without `self`, the `me` of the latest neighbors
	    answer. */
	me = $state<string | null>(null);
	/** The user of the sign-in and of the device's keys. Unlike `me`, no
	    answer about notes sets it. */
	self = $state<string | null>(null);
	/** By lowercase title. */
	#stubs = $state.raw(snapshot<string, Stub>([]));
	#people = $state.raw(snapshot<string, Person>([]));

	loaded = $state(false);
	/** The corpus is the offline copy, which can lack a note made since. */
	cached = $state(false);
	/** Why the load failed. There's no fallback corpus. */
	error = $state<string | null>(null);

	#source: NotesSource;
	#signedIn: () => string | null;

	/** Only `#owe` and the `all` setter report to it. */
	#wordIndex: WordIndex<Note>;
	#swaps = $state(0);
	#unavailable = false;

	/** The word index doesn't read reactive state, so a view that reads it
	    here runs again after a write and after a swap. */
	get #words(): WordIndex<Note> {
		void this.#all;
		void this.#swaps;
		return this.#wordIndex;
	}

	/** `build` is for a spec that controls when a build ends. `signedIn` gives
	    `self` at the first load. */
	constructor(source: NotesSource, build?: Build, signedIn: () => string | null = () => null) {
		this.#source = source;
		this.#signedIn = signedIn;
		this.#wordIndex = new WordIndex<Note>({
			build,
			onSwap: () => this.#swaps++,
			onFail: () => {
				if (this.#unavailable) return;
				this.#unavailable = true;
				notice.flash('search unavailable');
			}
		});
	}

	/** False while free text has no results yet, when `match` doesn't return
	    any hits. */
	get indexed(): boolean {
		return this.#swaps > 0 || (this.loaded && this.#all.length === 0);
	}

	async load() {
		this.self ??= this.#signedIn();
		void this.#neighbors();
		try {
			const saved = storedSaves();
			const tagged = storedTags();
			const listing = await this.#source.list();
			const { notes: fetched, unreadable = [], cached, cursor } = listing;
			const held = this.#unlanded(listing);
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- read on demand, never rendered
			this.#unreadable = new Set(unreadable);
			this.all = [...held, ...fetched.map(withSaves(saved, tagged))];
			this.cached = cached;
			this.loaded = true;
			this.error = null;
			this.#arrived(fetched);
			this.#entered(null);
			if (!cached) this.#landed(cursor);
		} catch (err) {
			recordError('the notes did not load', err);
			this.error = err instanceof ApiError ? `${err.status} ${err.message}` : messageOf(err);
		}
	}

	/** An id that the server never confirmed is an undelivered create, not a
	    deletion. */
	#unlanded(listing: Listing): Note[] {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const ids = new Set(listing.notes.map((n) => n.id));
		forgetMinted(ids);
		forgetMinted(parsedOnly(listing));
		return this.all.filter((n) => !ids.has(n.id) && isMinted(n.id));
	}

	/** The rows that this device can't decrypt or parse. The note's doc stays,
	    with no transport. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- read on demand, never rendered
	#unreadable = new Set<string>();

	unreadable(id: string): boolean {
		return this.#unreadable.has(id);
	}

	/** Every path that would send a note checks this first (its doc's transport,
	    a stored write, a REST request). With no row, the form comes from
	    `listed`, since a note this device created has no row yet and a server
	    can leave a row out of a listing. */
	form(id: string): Form {
		return this.#formOf(id, this.byId(id));
	}

	/** For a caller that has the row, since `byId` settles the index and a
	    keystroke must not pay for that. */
	#formOf(id: string, row: Note | undefined): Form {
		if (row?.refused !== undefined || this.#unreadable.has(id)) return 'waits';
		if (row?.encrypted === true) return 'encrypted';
		if (listed(id)) return row ? 'waits' : 'encrypted';
		return 'plain';
	}

	unreadableIds(): string[] {
		return [...this.#unreadable];
	}

	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a registry, never rendered
	#rowHooks = new Set<(ids: ReadonlySet<string> | null) => void>();

	/** Calls `f` each time rows from the server enter the store, a note that
	    the server deleted leaves it, or an id enters or leaves the unreadable
	    set: with the ids, or with null for a whole listing. */
	onRows(f: (ids: ReadonlySet<string> | null) => void): () => void {
		this.#rowHooks.add(f);
		return () => void this.#rowHooks.delete(f);
	}

	#entered(ids: ReadonlySet<string> | null) {
		for (const f of this.#rowHooks) f(ids);
	}

	/** Notes whose notice has shown in this page load. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, never rendered
	#told = new Set<string>();
	/** Rows that are only refused because a read of the keys failed. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, never rendered
	#unread = new Set<string>();
	#keysTimer: ReturnType<typeof setTimeout> | null = null;

	#arrived(rows: Note[]) {
		const now = Date.now();
		const stale: string[] = [];
		const young: string[] = [];
		for (const n of rows) {
			if (n.encrypted !== true) continue;
			if (staleHead(n, now)) stale.push(n.id);
			else if (behind(n)) young.push(n.id);
			if (n.refused === 'keys') this.#unread.add(n.id);
			const shared = n.private !== true || n.shared === true;
			if (n.refused !== 'proof' || !shared || this.#told.has(n.id)) continue;
			this.#told.add(n.id);
			notice.flash(UNCONFIRMED, n.title);
		}
		if (stale.length > 0) repairHeads(stale);
		if (this.#unread.size > 0) this.#readKeysLater();
		if (young.length > 0) this.#repairLater(young);
	}

	/** Heads that lack typing, of rows not yet `HEAD_STALE_MS` old. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, never rendered
	#young = new Set<string>();
	#youngTimer: ReturnType<typeof setTimeout> | null = null;

	/** Checks the rows again after `HEAD_STALE_MS`, since the device that pushed
	    can upload its snapshot meanwhile. */
	#repairLater(ids: string[]) {
		for (const id of ids) this.#young.add(id);
		if (this.#youngTimer !== null) return;
		this.#youngTimer = setTimeout(() => {
			this.#youngTimer = null;
			const rows = [...this.#young].flatMap((id) => this.byId(id) ?? []);
			this.#young.clear();
			this.#arrived(rows);
		}, HEAD_STALE_MS + 1_000);
	}

	#readKeysLater() {
		if (this.#keysTimer !== null) return;
		this.#keysTimer = setTimeout(() => {
			this.#keysTimer = null;
			void this.#recheckUnread();
		}, KEYS_AGAIN_MS);
	}

	async #recheckUnread() {
		const { keysRead } = await import('$lib/api/rows');
		if (!(await keysRead())) return this.#readKeysLater();
		const ids = [...this.#unread];
		this.#unread.clear();
		for (const id of ids) if (this.byId(id)?.refused === 'keys') await this.recheck(id);
	}

	/** Checks the store's row of a note again, as a row that enters the store. */
	async recheck(id: string): Promise<void> {
		const n = this.byId(id);
		if (!n || (n.encrypted === true && n.refused === undefined)) return;
		const wire = { ...n };
		delete wire.encrypted;
		delete wire.refused;
		try {
			this.#put(await retake(wire));
		} catch (err) {
			if (err instanceof Unreadable) this.#cannotRead(err);
			else recordError(`the row of note ${id} was not checked again`, err);
		}
	}

	/** `fields` are the doc fields that the store's copy keeps, by default all of
	    them while the note has a live doc or an unsent write. A note that the
	    store lacks stays out, since a tombstone can have removed it. */
	#replace(note: Note, fields?: readonly DocField[]): boolean {
		const mine = this.byId(note.id);
		if (!mine) return false;
		const local = fields !== undefined || docSynced(note.id) || this.#unsent(note.id);
		const tags = this.#unsentTags(note.id) ? keep(note, mine, ['tags']) : note;
		const next = local ? keep(note, mine, fields) : tags;
		this.#all = this.#all.map((n) => (n === mine ? next : n));
		this.#owe(note.id);
		this.#took(note);
		return true;
	}

	#took(note: Note) {
		this.#unreadable.delete(note.id);
		this.#arrived([note]);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a hook argument, not state
		this.#entered(new Set([note.id]));
	}

	#put(note: Note): Note {
		if (this.#replace(note)) return note;
		this.#prepend([note]);
		this.#took(note);
		return note;
	}

	#cannotRead({ id, parsed }: Unreadable) {
		this.#unreadable.add(id);
		if (parsed) forgetMinted([id]);
		if (this.byId(id)) this.all = this.all.filter((n) => n.id !== id);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a hook argument, not state
		this.#entered(new Set([id]));
	}

	#unreadableRow = (err: unknown): never => {
		if (err instanceof Unreadable) this.#cannotRead(err);
		throw err;
	};

	/** Fetches one row and takes it. Null for a row that this device can't
	    read. Rejects as the request does, with a 410 for the viewer's note
	    deleted with content and a 404 for any other note that is gone. */
	async refetch(id: string): Promise<Note | null> {
		try {
			return this.#put(await this.#source.get(id));
		} catch (err) {
			if (!(err instanceof Unreadable)) throw err;
			this.#cannotRead(err);
			return null;
		}
	}

	/** The note's row appears when its doc reaches the server. */
	insertLocal(note: Note) {
		if (!this.byId(note.id)) this.#prepend([note]);
	}

	#prepend(notes: Note[]) {
		this.#all = [...notes, ...this.#all];
		for (const n of notes) this.#owe(n.id);
	}

	byId(id: string): Note | undefined {
		const all = this.#all;
		this.#settle(false);
		const i = place(this.#index, all, id);
		const n = i === undefined ? undefined : all[i];
		// a throw in `#settle` can leave the index one corpus behind
		return n?.id === id ? n : undefined;
	}

	/** Case-insensitive exact match. Reads the corpus whatever the index returns,
	    which subscribes the caller, so a title with no note repaints when a note
	    gets it. The viewer's private note comes before the public one, and
	    another user's private note never matches (the server resolves no link to
	    one). Of two notes in one namespace, the one first in the corpus wins. */
	byTitle(title: string): Note | undefined {
		const all = this.#all;
		this.#settle(false);
		const owners = this.#index.byTitle.get(title.toLowerCase());
		if (owners === undefined) return undefined;
		let at = -1;
		let best = false;
		for (const id of owners) {
			const i = place(this.#index, all, id);
			if (i === undefined) continue;
			const n = all[i]!;
			const priv = n.private === true;
			if (priv && !this.owns(n)) continue;
			if (at < 0 || (priv === best ? i < at : priv)) {
				at = i;
				best = priv;
			}
		}
		return at < 0 ? undefined : all[at];
	}

	/** The note, or else the stub, that has `title` in the namespace of note
	    `except`. Null when `except` is another user's private note, since the
	    viewer's corpus lacks its owner's private notes. */
	holderOf(title: string, except: string): Taken | null {
		const all = this.#all;
		this.#settle(false);
		const at = (id: string): Note | undefined => {
			const i = place(this.#index, all, id);
			return i === undefined ? undefined : all[i];
		};
		const self = at(except);
		// A note that this device minted can have no row until its create reaches the server.
		const priv = self ? self.private === true : listed(except) || mintedPrivate(except);
		if (self && priv && !this.owns(self)) return null;
		for (const id of this.#index.byTitle.get(title.toLowerCase()) ?? []) {
			const n = id === except ? undefined : at(id);
			if (n && (n.private === true) === priv && (!priv || this.owns(n)))
				return { title: n.title, id, owner: n.owner ?? this.me ?? '' };
		}
		const stub = priv ? undefined : this.stubByTitle(title);
		return stub ? { title: stub.title, id: stub.id, owner: stub.owner } : null;
	}

	/** The ids of the titled notes whose title another titled note of the
	    corpus has. */
	twins(): ReadonlySet<string> {
		void this.#all;
		this.#settle(false);
		return this.#index.twins;
	}

	/** Fetches one row without taking it into the store. */
	fetch(id: string): Promise<Note> {
		return this.#source.get(id);
	}

	/** For a minted id whose fetch returned 410. The server deleted the note, and
	    no listing gives its tombstone. */
	lost(id: string) {
		forgetGone([id]);
		if (this.byId(id)) this.all = this.all.filter((n) => n.id !== id);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a hook argument, not state
		this.#entered(new Set([id]));
	}

	/** The doc that a stored save builds its edit on. For an encrypted note that's
	    the state that a pull of its log gives, whatever `seq` says. On a 423 (the
	    note changed form) it refetches the row, so the caller's next try uses it. */
	async state(id: string, seq: number | null): Promise<Uint8Array> {
		const form = this.form(id);
		if (form === 'waits') throw new Waits();
		const from = form === 'encrypted' ? logState(id) : noteState(id, seq);
		return from.catch(async (err: unknown) => {
			if (err instanceof ApiError && err.status === 423)
				await this.refetch(id).catch(dropRejection('the next delta has the row'));
			throw err;
		});
	}

	isDraft(id: string): boolean {
		const all = this.#all;
		this.#settle(false);
		const i = place(this.#index, all, id);
		return i !== undefined && all[i]!.titled === false;
	}

	/** Undefined for a stub whose note is in the corpus. */
	stubByTitle(title: string): Stub | undefined {
		const stub = this.#stubs.get(title.toLowerCase());
		if (stub === undefined) return undefined;
		// subscribes the caller, so the stub disappears when its note arrives
		void this.#all;
		this.#settle(false);
		return this.#index.pos.has(stub.id) ? undefined : stub;
	}

	linkState(title: string): LinkState {
		return linkState(title, this);
	}

	owns(note: Pick<Note, 'owner'>): boolean {
		return isOwn(note, this.self ?? this.me);
	}

	person(id: string): Person | undefined {
		return this.#people.get(id);
	}

	/** Everyone this browser has a handle for, the viewer included. */
	get people(): ReadonlyMap<string, Person> {
		return this.#people;
	}

	backlinksOf(note: Note): Note[] {
		const all = this.#all;
		this.#settle(true);
		const srcs = this.#index.sources.get(note.title.toLowerCase());
		if (srcs === undefined || note.titled === false) return [];
		const at: number[] = [];
		for (const id of srcs) {
			const i = place(this.#index, all, id);
			if (i !== undefined && id !== note.id) at.push(i);
		}
		at.sort((x, y) => x - y);
		return at.map((i) => all[i]!);
	}

	/** How many titles `note` links to, each counted once. */
	outlinkCount(note: Note): number {
		void this.#all;
		this.#settle(true);
		return this.#index.readings.get(note.id)?.titles?.length ?? 0;
	}

	stubsTo(note: Note): Stub[] {
		const stubs = this.#stubs;
		void this.#all;
		this.#settle(false);
		const out: Stub[] = [];
		for (const s of stubs.values())
			if (s.to.includes(note.id) && !this.#index.pos.has(s.id)) out.push(s);
		return out.sort((a, b) =>
			a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1
		);
	}

	/** For a query class with no free text. */
	#test(parsed: Query): ((n: Note) => boolean) | null {
		switch (parsed.kind) {
			case 'all':
				return null;
			case 'reserved':
			case 'free':
				return () => false;
			// no default, so an unhandled class is a type error, not an empty tag run
			// that matches every note
			case 'tag':
			case 'untagged':
			case 'and': {
				const tags = tagsOf(parsed);
				const me = this.me;
				return (n) => carriesAll(n, tags, me);
			}
		}
	}

	#hits(text: string, tags: string[]): Note[] {
		const hits = this.#words.search(text, this);
		if (tags.length === 0) return hits;
		const me = this.me;
		return hits.filter((n) => carriesAll(n, tags, me));
	}

	/** Free text is in the word index's order, and is empty until `indexed`. */
	match(q: string): Note[] {
		const parsed = classify(q);
		const text = freeText(parsed);
		if (text !== null) return this.#hits(text, tagsOf(parsed));
		const test = this.#test(parsed);
		const res = test === null ? [...this.all] : this.all.filter(test);
		// the server's order, `updated_at DESC, id DESC` (core/src/notes.rs)
		return res.sort((a, b) => desc(a.updated_at, b.updated_at) || desc(a.id, b.id));
	}

	/** `match(q).length` with no array or sort where the class allows, or null
	    for free text until `indexed`. */
	count(q: string): number | null {
		const parsed = classify(q);
		const text = freeText(parsed);
		if (text !== null) {
			const tags = tagsOf(parsed);
			// read first; an index with no base starts its build at a read
			const n = tags.length > 0 ? this.#hits(text, tags).length : this.#words.count(text, this);
			return this.indexed ? n : null;
		}
		const test = this.#test(parsed);
		if (test === null) return this.all.length;
		let n = 0;
		for (const note of this.all) if (test(note)) n++;
		return n;
	}

	/** Sends the title in plaintext, so a private create should use
	    `createPrivate`, which mints an encrypted note on a device that has `on`.
	    A title-only create of a taken title returns the page that has it. */
	async create(input: NewNote): Promise<Note> {
		return this.#found(await this.#source.create(input).catch(this.#unreadableRow));
	}

	/** For a note from a response. A refresh that overlapped the request can
	    have added it already, or can return a listing read before the grant. */
	#found(note: Note): Note {
		if (!this.byId(note.id)) {
			this.#prepend([note]);
			this.#took(note);
		}
		this.#fetching?.found.add(note.id);
		this.#greet([note]);
		return note;
	}

	#greet(arrived: Note[]) {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const strangers = new Set<string>();
		for (const { owner } of arrived)
			if (owner !== undefined && owner !== this.me && !this.#people.has(owner))
				strangers.add(owner);
		if (strangers.size > 0) void this.learn([...strangers]);
	}

	async learn(ids: string[]) {
		let found: Person[];
		try {
			found = await this.#source.people(ids);
		} catch {
			// the next neighbors answer has them
			return;
		}
		this.#meet(found);
	}

	#meet(people: Person[]) {
		if (people.length > 0)
			this.#people = snapshot([...this.#people, ...people.map((p) => [p.id, p] as const)]);
	}

	/** Opens the page of the stub titled `title`, through the link from `from`.
	    On a 404 the stub map is stale, so it refetches the map and retries once.
	    Null when there is no stub or both tries fail; a link click never creates
	    a note. */
	discover(title: string, from: string): Promise<Note | null> {
		const key = `${from} ${title.toLowerCase()}`;
		let p = this.#finding.get(key);
		if (p === undefined) {
			p = this.#discover(title, from).finally(() => this.#finding.delete(key));
			this.#finding.set(key, p);
		}
		return p;
	}

	/** Pending `discover` requests by `from` and title, so the click that
	    follows a press joins the press's request. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request bookkeeping, never rendered
	#finding = new Map<string, Promise<Note | null>>();

	async #discover(title: string, from: string): Promise<Note | null> {
		// The title can be one that only an encrypted note of the viewer has.
		if (this.form(from) !== 'plain') return this.#titled(title) ? null : this.discoverTitle(title);
		for (let retried = false; ; retried = true) {
			const stub = this.stubByTitle(title);
			if (stub === undefined) return null;
			try {
				return this.#found(await this.#source.discover(stub.id, from).catch(this.#unreadableRow));
			} catch (err) {
				if (retried || !(err instanceof ApiError && err.status === 404)) return null;
			}
			await this.#neighbors();
		}
	}

	/** Whether a note of the viewer has `title`. Without `self` every note
	    counts, because `me` can be another user. */
	#titled(title: string): boolean {
		const all = this.#all;
		const self = this.self;
		this.#settle(false);
		for (const id of this.#index.byTitle.get(title.toLowerCase()) ?? []) {
			const i = place(this.#index, all, id);
			if (i !== undefined && (self === null || isOwn(all[i]!, self))) return true;
		}
		return false;
	}

	/** The public page that has `title`, which the server opens to the viewer.
	    The request has the title alone, since an encrypted note's id would show
	    the server which note has the link. Null when no public page has the
	    title, or the request fails. */
	async discoverTitle(title: string): Promise<Note | null> {
		try {
			return this.#found(await this.#source.discoverTitle(title).catch(this.#unreadableRow));
		} catch {
			return null;
		}
	}

	#asked = 0;
	#answered = 0;

	/** Replaces the stub map whole and adds to the people map; a failure keeps
	    both. */
	async #neighbors() {
		const ask = ++this.#asked;
		let g: Neighbors;
		try {
			g = await this.#source.neighbors();
		} catch {
			return;
		}
		if (ask < this.#answered) return;
		this.#answered = ask;
		this.me = this.self ?? g.me;
		this.#stubs = snapshot(g.stubs.map((s) => [s.title.toLowerCase(), s] as const));
		// merged, since a person learned for a dateline can be missing from this answer
		this.#people = snapshot([...this.#people, ...g.people.map((p) => [p.id, p] as const)]);
	}

	/** Each note this device edited since the last lookup, and its body before. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- lookup bookkeeping, never rendered
	#edited = new Map<string, string>();
	#lookup: ReturnType<typeof setTimeout> | null = null;

	#editedLinks(id: string, before: string, body: string) {
		if (!this.#edited.has(id)) this.#edited.set(id, before);
		if (this.#lookup !== null) clearTimeout(this.#lookup);
		this.#lookup = null;
		if (closers(body) > closers(before)) void this.#lookFresh(true);
		else this.#lookup = setTimeout(() => void this.#lookFresh(), FRESH_MS);
	}

	/** A fresh link is one that this device's edits added and that reaches no
	    note in the corpus. The server only finds and grants it once the edit
	    reaches the server, so a lookup made when a link closes retries once
	    after `FRESH_MS`; the next refresh catches what both miss. */
	async #lookFresh(early = false) {
		this.#lookup = null;
		const edited = [...this.#edited];
		this.#edited.clear();
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const fresh = new Map<string, string>();
		for (const [id, before] of edited) {
			// The note can have become encrypted since the edit.
			if (this.form(id) !== 'plain') continue;
			const body = this.byId(id)?.body ?? '';
			for (const [key, t] of this.#unreached(linkedTitles(body), linkedTitles(before)))
				fresh.set(key, t);
		}
		const found = await this.lookUp([...fresh.values()]);
		const missed =
			found !== null && (found.titles.length < fresh.size || found.titles.some((m) => !m.visible));
		if (early && missed) {
			// the body before the request is older than any edit made during it
			for (const [id, before] of edited) this.#edited.set(id, before);
			this.#lookup ??= setTimeout(() => void this.#lookFresh(), FRESH_MS);
		}
	}

	#unreached(titles: string[], had: string[] = []): Map<string, string> {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const skip = new Set(had.map((t) => t.toLowerCase()));
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const unreached = new Map<string, string>();
		for (const t of titles) {
			const key = t.toLowerCase();
			if (!skip.has(key) && !this.byTitle(t)) unreached.set(key, t);
		}
		return unreached;
	}

	/** Never joins a pending lookup, whose answer can predate the title this
	    one is for. */
	async lookUp(titles: string[]): Promise<TitlesAnswer | null> {
		const unreached = [...this.#unreached(titles).values()];
		if (unreached.length === 0) return null;
		let found: TitlesAnswer;
		try {
			found = await this.#source.titles(unreached.slice(0, MAX_TITLES));
		} catch {
			return null;
		}
		this.learnTitles(found);
		return found;
	}

	/** Null before the corpus loads, since the load resolves every title. */
	async lookUpLinks(body: string): Promise<TitlesAnswer | null> {
		if (!this.loaded) return null;
		return this.lookUp(linkedTitles(body).filter((t) => !this.stubByTitle(t)));
	}

	learnTitles(found: TitlesAnswer) {
		if (found.titles.length === 0) return;
		for (const match of found.titles) if (match.visible) this.#reach(match);
		this.#stubs = snapshot([
			...this.#stubs,
			...found.titles.map(({ id, title, owner }): [string, Stub] => {
				const held = this.#stubs.get(title.toLowerCase());
				// this answer has no `to`
				return [title.toLowerCase(), { id, title, owner, to: held?.id === id ? held.to : [] }];
			})
		]);
		this.#meet(found.people);
	}

	/** The server doesn't have the title of a note it can't read, so only a
	    plain note is retitled. */
	#reach({ id, title }: TitleMatch) {
		const row = this.byId(id);
		const writable = !docSynced(id) && !this.#unsent(id) && !this.#inFlight.has(id);
		if (!row) void this.#fetchFound(id);
		else if (this.#formOf(id, row) === 'plain' && writable) {
			// a pending listing can predate the title, so the refresh looks it up again
			this.#fetching?.reached.add(title);
			this.patchMeta(id, { title, titled: true }, 'copy');
		}
	}

	async #fetchFound(id: string) {
		try {
			this.#found(await this.#source.get(id).catch(this.#unreadableRow));
		} catch {
			// the next refresh fetches it
		}
	}

	/** Per-note tail of the request chain. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- write bookkeeping, never rendered
	#writes = new Map<string, Promise<unknown>>();
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- write bookkeeping, never rendered
	#inFlight = new Map<string, number>();

	/** Sends one request at a time per note, in call order, because two that
	    overlap can commit at the server in either order. The stored tail never
	    rejects, so a failed request doesn't block the ones behind it. */
	#queue<T>(id: string, send: () => Promise<T>): Promise<T> {
		const run = (this.#writes.get(id) ?? Promise.resolve()).then(send);
		this.#writes.set(id, run.catch(dropRejection('chain tail only; the caller awaits run itself')));
		return run;
	}

	async update(id: string, patch: NotePatch): Promise<Note> {
		// The route takes plaintext.
		if (this.form(id) !== 'plain') throw new Waits();
		this.#fetching?.written.add(id);
		this.#inFlight.set(id, (this.#inFlight.get(id) ?? 0) + 1);
		let note: Note;
		try {
			note = await this.#queue(id, () => this.#source.update(id, patch).catch(this.#unreadableRow));
		} catch (err) {
			// A 423 means the note is encrypted. The caller keeps what it had and
			// retries with the refetched row's form.
			if (err instanceof ApiError && err.status === 423)
				await this.refetch(id).catch(dropRejection('the next delta has the row'));
			throw err;
		} finally {
			const left = (this.#inFlight.get(id) ?? 1) - 1;
			if (left > 0) this.#inFlight.set(id, left);
			else this.#inFlight.delete(id);
		}
		// Callers write the body and tags to the store before the PUT. The echo
		// of an earlier PUT in the chain must not undo a newer local write.
		this.#replace(note, ['body', 'tags']);
		return note;
	}

	/** Queued behind every pending request for the note, so the answer has
	    their changes. */
	readers(id: string): Promise<Readers> {
		return this.#queue(id, async () => {
			const answer = await readers(id);
			this.#meet(answer.people);
			return answer;
		});
	}

	/** `edit` makes the list of handles from the people the server has when the
	    change's turn comes. A list made at the press would undo a pending change
	    from this tab or another device. */
	setReaders(
		id: string,
		state: ReadersState,
		edit?: (have: Person[]) => string[]
	): Promise<Readers> {
		return this.#queue(id, async () => {
			const people = edit?.((await readers(id)).people);
			const answer = await setReaders(id, state, people).catch(this.#unreadableRow);
			this.#replace(answer.note, DOC_FIELDS);
			this.#meet(answer.people);
			return answer;
		});
	}

	async delete(id: string): Promise<void> {
		try {
			await this.#source.delete(id);
		} catch (err) {
			if (!(err instanceof ApiError && err.status === 404)) throw err;
		}
		this.#forget(id);
	}

	/** For an encrypted note the device checks that the note is empty, and the
	    server only deletes at the log's last seq. For any other note the server
	    checks. */
	async discard(id: string, remote: boolean): Promise<boolean> {
		if (remote && this.form(id) !== 'plain') {
			if (!(await emptyAt(id))) return false;
		} else if (remote) {
			try {
				await this.#source.delete(id, true);
			} catch (err) {
				// The note stays, so its writes go out and a minted note gets created.
				if (!(err instanceof ApiError && err.status === 404)) return false;
			}
		}
		this.#forget(id);
		return true;
	}

	/** A minted id stays minted until a corpus fetch returns it, and a reload
	    makes a minted id's local doc a row. */
	#forget(id: string) {
		this.all = this.all.filter((n) => n.id !== id);
		dropDoc(id);
		forgetUnsynced(id);
		forgetSaves(id);
		forgetMinted([id]);
	}

	/** An `'edit'` stamps the note. Opening a note must not restamp it, so a
	    load is a `'copy'`. */
	patchLocal(id: string, body: string, kind: WriteKind) {
		let before: string | undefined;
		let plain = false;
		// Assign `#all`, not `all`, whose setter marks the whole index owed. `map`
		// doesn't move any position, so the index owes one note.
		this.#all = this.#all.map((n) => {
			if (n.id !== id || n.body === body) return n;
			before = n.body;
			plain = this.#formOf(id, n) === 'plain';
			return kind === 'edit' ? { ...n, body, ...this.#touched() } : { ...n, body };
		});
		this.#owe(id);
		// No link title of an encrypted note goes to the server on its own.
		if (kind === 'edit' && before !== undefined && plain) this.#editedLinks(id, before, body);
	}

	#touched(): Pick<Note, 'updated_at' | 'updated_by'> {
		return { updated_at: nowStamp(), updated_by: this.me ?? undefined };
	}

	patchMeta(
		id: string,
		meta: {
			title?: string;
			titled?: boolean;
			tags?: string[];
			/** Null for a doc with no image entry, and absent to keep the row's. */
			images?: Record<string, string> | null;
		},
		kind: WriteKind
	) {
		const n = this.byId(id);
		if (!n) return;
		const title = meta.title ?? n.title;
		const titled = meta.titled ?? n.titled;
		const tags = meta.tags ?? n.tags;
		const images = meta.images === undefined ? n.images : (meta.images ?? undefined);
		const same =
			title === n.title &&
			titled === n.titled &&
			tagsEqual(tags, n.tags) &&
			sameImages(images, n.images);
		// runs on every doc flush, and each new array makes Svelte recompute
		// every derived over the corpus
		if (same) return;
		const next: Note = { ...n, title, titled, tags, ...(kind === 'edit' ? this.#touched() : {}) };
		if (images) next.images = images;
		else delete next.images;
		this.#all = this.#all.map((m) => (m === n ? next : m));
		this.#owe(id);
	}

	#fetching: Fetch | null = null;
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a registry, never rendered
	#queues = new Set<(id: string) => boolean>();
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a registry, never rendered
	#tagQueues = new Set<(id: string) => boolean>();

	/** Registers a save queue, so a refresh doesn't undo a write the server
	    hasn't taken. `holdsTags` is for a queued tag list, which only keeps the
	    row's tags. */
	owedBy(holds: (id: string) => boolean, holdsTags?: (id: string) => boolean): void {
		this.#queues.add(holds);
		if (holdsTags) this.#tagQueues.add(holdsTags);
	}

	#unsent(id: string): boolean {
		for (const holds of this.#queues) if (holds(id)) return true;
		return false;
	}

	#unsentTags(id: string): boolean {
		for (const holds of this.#tagQueues) if (holds(id)) return true;
		return false;
	}

	/** The mirror seq the corpus is complete as of. Null until a listing from
	    the server arrives, since the offline copy's can be any age. */
	#cursor: number | null = null;
	#bell: number | null = null;
	#pulling: Promise<void> | null = null;

	follow(asked?: () => void): () => void {
		return this.#source.follow((cursor) => {
			this.#bell = cursor;
			this.#catchUp();
		}, asked);
	}

	/** Pulls for a `#bell` behind `#cursor` too, since only the server can
	    distinguish a pull that read past the bell from a server restored from a
	    backup. Clear `#bell` before pulling, or the store repeats that pull
	    forever. */
	#catchUp() {
		const since = this.#cursor;
		const bell = this.#bell;
		if (this.#fetching !== null || since === null || bell === null) return;
		this.#bell = null;
		if (bell !== since) {
			const pull = this.#pull(since).finally(() => {
				if (this.#pulling === pull) this.#pulling = null;
			});
			this.#pulling = pull;
		}
	}

	#landed(cursor: number) {
		this.#cursor = cursor;
		this.#catchUp();
	}

	/** Takes the one request slot, which the caller should free in `finally`. A
	    write that completes during the request isn't owed when the rows arrive,
	    and the rows can predate it. */
	#begin(): Fetch {
		this.#fetching = {
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
			owed: new Set([
				...this.#inFlight.keys(),
				...this.all.filter((n) => this.#unsent(n.id)).map((n) => n.id)
			]),
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
			owedTags: new Set(this.all.filter((n) => this.#unsentTags(n.id)).map((n) => n.id)),
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request bookkeeping, never rendered
			found: new Set(),
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request bookkeeping, never rendered
			written: new Set(),
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request bookkeeping, never rendered
			reached: new Set()
		};
		return this.#fetching;
	}

	#take(f: Fetch, n: Note, mine: Note): Note {
		// A live doc is ahead of the server's mirror, and the feed pulls back this tab's typing.
		if (docSynced(n.id) || this.#unsent(n.id) || f.owed.has(n.id) || f.written.has(n.id))
			return keep(n, mine);
		// The same head as the store's row came from has nothing newer, and the
		// store can show typing that this device pushed and no snapshot has yet.
		if (n.encrypted === true && n.head_seq !== undefined && n.head_seq === mine.head_seq)
			return keep(n, mine);
		// Call the applier before the store takes the row, whose stamps then replace
		// the edit's. 'edit' looks up the titles of the row's new links, and no link
		// title of an encrypted note goes to the server.
		if (mine.body !== n.body) bodyApplier()?.(n.id, n.body, n.encrypted === true ? 'copy' : 'edit');
		return this.#unsentTags(n.id) || f.owedTags.has(n.id) ? keep(n, mine, ['tags']) : n;
	}

	/** Drops a listing from the offline copy, since it can only put stale rows
	    back. Only one fetch runs at a time. */
	refresh(): Promise<void> {
		const run = this.#refresh().finally(() => {
			if (this.#refreshing === run) this.#refreshing = null;
		});
		this.#refreshing ??= run;
		return run;
	}

	#refreshing: Promise<void> | null = null;

	async #refresh() {
		// A refresh that returned during a pull would skip the neighbors and run
		// the caller's `then` early.
		while (this.#pulling) await this.#pulling;
		if (this.#fetching !== null) return;
		const f = this.#begin();
		void this.#neighbors();
		let listing: Listing;
		try {
			listing = await this.#source.list();
			if (listing.cached) return;
		} catch {
			// a failed background refresh isn't a load error
			return;
		} finally {
			this.#fetching = null;
		}
		const fetched = listing.notes;
		const unreadable = listing.unreadable ?? [];
		const held = [
			...this.#unlanded(listing),
			...this.all.filter((n) => f.found.has(n.id) && !fetched.some((r) => r.id === n.id))
		];
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const local = new Map(this.all.map((n) => [n.id, n]));
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- read on demand, never rendered
		this.#unreadable = new Set(unreadable);
		this.all = [
			...held,
			...fetched.map((n) => {
				const mine = local.get(n.id);
				return mine ? this.#take(f, n, mine) : n;
			})
		];
		this.cached = false;
		this.#arrived(fetched);
		this.#entered(null);
		void this.lookUp([...f.reached]);
		this.#landed(listing.cursor);
	}

	/** For a device that gets a user key. Fetches the whole listing, not a delta,
	    since the rows it couldn't read are behind its cursor. Waits first for a
	    pending listing, which can have been decrypted before the key came. */
	async reread() {
		if (this.#unreadable.size === 0) return;
		while (this.#pulling) await this.#pulling;
		await this.#refreshing;
		await this.refresh();
	}

	async #pull(since: number) {
		const f = this.#begin();
		let delta: Delta;
		try {
			delta = await this.#source.delta(since);
		} catch {
			// the feed's next frame triggers another pull
			return;
		} finally {
			this.#fetching = null;
		}
		// A server restored from a backup is behind its clients. Don't await the
		// refresh, which waits for this pull to end.
		if (delta.cursor < since) {
			void this.refresh();
			return;
		}
		const unreadable = delta.unreadable ?? [];
		const named = delta.notes.map((n) => n.id);
		// a tombstone means the create reached the server too, and a minted id's
		// doc would create the note again
		forgetMinted([...named, ...parsedOnly(delta)]);
		forgetGone(delta.tombstones);
		for (const n of delta.notes) this.#unreadable.delete(n.id);
		for (const id of delta.tombstones) this.#unreadable.delete(id);
		for (const id of unreadable) this.#unreadable.add(id);
		const all = this.#all;
		this.#settle(false);
		const fresh: Note[] = [];
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const taken = new Map<number, Note>();
		for (const n of delta.notes) {
			const i = place(this.#index, all, n.id);
			if (i === undefined) fresh.push(n);
			else taken.set(i, this.#take(f, n, all[i]!));
		}
		if (taken.size > 0) {
			this.#all = all.map((n, i) => taken.get(i) ?? n);
			for (const n of taken.values()) this.#owe(n.id);
		}
		if (fresh.length > 0) {
			this.#prepend(fresh.sort((a, b) => desc(a.updated_at, b.updated_at) || desc(a.id, b.id)));
			this.#greet(fresh);
		}
		// A row that the device can't read leaves the corpus as a deleted note
		// does, and its doc stays.
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a lookup scratch, not state
		const gone = new Set(
			[...delta.tombstones, ...unreadable].filter((id) => this.#index.pos.has(id))
		);
		// the only change here that moves an indexed position
		if (gone.size > 0) this.all = this.#all.filter((n) => !gone.has(n.id));
		this.#arrived(delta.notes);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a hook argument, not state
		const moved = new Set([...delta.notes.map((n) => n.id), ...delta.tombstones, ...unreadable]);
		if (moved.size > 0) this.#entered(moved);
		void this.lookUp([...f.reached]);
		this.#landed(delta.cursor);
	}
}

// Every sign-out reloads the page, and a sign-in over the running app only admits
// the remembered user.
export const notes = new NotesStore(createApiSource(), undefined, () => remembered()?.id ?? null);

onKeys((event) => {
	if (event === 'key') void notes.reread();
});
// The row that this tab has can be plaintext from before another tab listed the
// note, with the proof of an earlier share.
onListed((ids) => {
	for (const id of ids) void notes.recheck(id);
});
