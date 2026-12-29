// Body, tag and title writes made while a note's doc wasn't ready. A body
// write is stored with the log seq of the body it started from, and sent as
// CRDT ops built on a state of the doc at or after that seq. For an
// encrypted note none of the three goes over REST, since the request would
// have the text.

import { ApiError, Unanswered } from '$lib/api/client';
import { dropRejection, surfaceError } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';
import { WriteQueue } from '$lib/app/writes';
import { track } from '$lib/auth/session.svelte';

import {
	acquireDoc,
	applyLocal,
	applyUpdates,
	commitTitle,
	docContains,
	docSettled,
	goneDoc,
	keptAs,
	localState,
	offlineEdit,
	pullDoc,
	spliceBody,
	syncedState,
	writeTags,
	writeTyping,
	type NoteDocHandle
} from './docs-chunk';
import { setSaveReader, type SaveRecord } from './docs-shared.svelte';
import { enlist, listed } from './listed';
import { isMinted, markMinted, mintedGone, newNoteId } from './minted';
import { recordedOn } from './recorded';
import { notes, Waits } from './store.svelte';
import { tagsEqual } from './tags';
import type { Form, NotePatch } from './types';
import { adopt } from './undelivered';
import {
	BrokenUpdate,
	decodeUpdate,
	encodeUpdate,
	forgetUnsynced,
	notifySaves,
	saveEdit,
	savedNotes,
	savesChanged,
	storedSaves,
	storedTags,
	storedTitles,
	storeSave,
	storeTags,
	storeTitle,
	taggedNotes,
	titledNotes,
	unsentDocs,
	type Save,
	type SaveEdit,
	type TagSave,
	type TitleSave
} from './unsynced';

/** The server also returns 404 for a minted note it hasn't created yet. */
function refused(id: string, err: unknown): err is ApiError {
	return err instanceof ApiError && (err.status === 403 || err.status === 404) && !isMinted(id);
}

/** A request the server will reject however often it's sent. A 401 waits
    for sign-in. A 423 is never final; the note is encrypted, and the write
    goes into its doc. */
function rejected(err: unknown): err is ApiError {
	return (
		err instanceof ApiError &&
		err.status >= 400 &&
		err.status < 500 &&
		![401, 403, 404, 408, 423, 429].includes(err.status)
	);
}

/** The plaintext route returned 423, and the row that the store then
    fetched isn't plaintext either. The caller retries the write with that
    row's form. */
const turned = (note: string, err: unknown): boolean =>
	err instanceof ApiError && err.status === 423 && notes.form(note) !== 'plain';

const encryptedHere = (note: string): boolean =>
	notes.form(note) === 'encrypted' && (notes.byId(note) !== undefined || isMinted(note));

/** A note this device has as encrypted fails as a 404, with no request,
    since the plaintext route would get its text. Callers only reach that for
    a deleted note. */
function sendPlain(note: string, patch: NotePatch): Promise<unknown> {
	const gone = notes.form(note) === 'encrypted';
	return gone ? Promise.reject(new ApiError(404, 'the note is gone')) : notes.update(note, patch);
}

/** The proxy in front of our server returns these 5xx statuses when the
    server doesn't respond. */
function unanswered(err: unknown): boolean {
	return (
		err instanceof Unanswered || (err instanceof ApiError && [502, 503, 504].includes(err.status))
	);
}

const titleOf = (id: string) => notes.byId(id)?.title;

export function keptNotice(status: number, about: string | undefined): string {
	if (about === undefined)
		return status === 403
			? 'You can no longer edit that note. Your offline edit was saved as a private draft.'
			: 'A note was deleted before your offline edit arrived. Your edit was saved as a private draft.';
	return status === 403
		? 'You can no longer edit {title}. Your offline edit was saved as a private draft.'
		: '{title} was deleted before your offline edit arrived. Your edit was saved as a private draft.';
}

export function tagsNotice(status: number, about: string | undefined): string {
	if (about === undefined)
		return status === 403
			? 'You can no longer edit that note. Your tag change was not saved.'
			: 'A note was deleted before your tag change arrived.';
	return status === 403
		? 'You can no longer edit {title}. Your tag change was not saved.'
		: '{title} was deleted before your tag change arrived.';
}

export function brokeNotice(about: string | undefined): string {
	const to = about === undefined ? 'that note' : '{title}';
	return `Your offline edit to ${to} could not be applied. It was saved as a private draft.`;
}

const RETRY_MS = 2_000;
const RETRY_MAX_MS = 60_000;

/** A doc that never syncs or settles must not block every other save. */
const WAIT_MS = 10_000;

function within<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('the doc did not sync')), ms);
		void p.then((v) => {
			clearTimeout(timer);
			resolve(v);
		});
	});
}

async function settle(settled: () => boolean): Promise<void> {
	for (let waited = 0; !settled(); waited += 100) {
		if (waited >= WAIT_MS) throw new Error('the doc did not deliver');
		await new Promise((r) => setTimeout(r, 100));
	}
}

export interface Live {
	/** Keeps the note's doc open; resolves once its transport has synced. */
	hold(note: string): Promise<void>;
	release(note: string): void;
	/** A mark for `settled`, or null when the doc hasn't synced or lacks an
	    item that the updates build on. */
	apply(note: string, updates: Uint8Array[], save: SaveEdit): number | null;
	/** Resolves once the doc's transport has pulled what the doc lacks, or
	    can't. */
	pull(note: string): Promise<void>;
	/** The server has every edit the doc made up to `through`. */
	settled(note: string, through: number): boolean;
	/** Runs `then` with the doc open and loaded, which for a note this device
	    made doesn't require a socket. */
	whenReady(note: string, then: () => void): Promise<void>;
	/** False when the doc isn't ready. */
	writeTags(note: string, tags: string[]): boolean;
	/** Commits the title. False when the doc isn't ready. */
	writeTitle(note: string, title: string): boolean;
	/** The doc's state as one update, or null when it isn't ready here. */
	localState(note: string): Uint8Array | null;
	/** As `localState`, and null unless the doc's transport has delivered all
	    of it and the doc has each of `updates`. */
	syncedState(note: string, updates: readonly string[]): Uint8Array | null;
	/** Only pass updates built on `localState`, which don't require a socket.
	    False when the doc isn't ready or lacks an item that they build on. */
	applyLocal(note: string, updates: Uint8Array[], save: SaveEdit): boolean;
}

function liveDocs(): Live {
	const held = new Map<string, NoteDocHandle>();
	return {
		hold(note) {
			let handle = held.get(note);
			if (!handle) held.set(note, (handle = acquireDoc(note)));
			return handle.whenReady.then((doc) => doc.whenSynced);
		},
		release(note) {
			held.get(note)?.release();
			held.delete(note);
		},
		apply: applyUpdates,
		pull: pullDoc,
		settled: docSettled,
		async whenReady(note, then) {
			const handle = acquireDoc(note);
			try {
				await within(handle.whenReady, WAIT_MS);
				then();
			} finally {
				handle.release();
			}
		},
		writeTags,
		writeTitle: (note, title) => writeTyping(note, title) && commitTitle(note),
		localState,
		syncedState,
		applyLocal
	};
}

/**
 * Storage is the record, which every page reads fresh; a page's queue only
 * has the keys of saves to send. An edit on top of a pending body extends
 * that save, and a page that never showed that body starts its own save.
 */
export class Saves {
	#live: Live;
	#queue = new WriteQueue<string, null>((key) => this.#locked(key), {
		sent: () => this.#sent(),
		failed: (_key, err) => this.#failed(err, "couldn't save note")
	});
	/** By note. Two pages sending one list send the same PUT, so no lock. */
	#tagQueue = new WriteQueue<string, null>((note) => this.#sendTags(note), {
		sent: () => this.#sent(),
		failed: (_note, err) => this.#failed(err, "couldn't save tags")
	});
	#titleQueue = new WriteQueue<string, null>((note) => this.#sendTitle(note), {
		sent: () => this.#sent(),
		failed: (_note, err) => this.#failed(err, "couldn't save title")
	});
	#backoff = 0;
	#told = false;
	#quiet: (() => boolean) | null = null;
	#retry: ReturnType<typeof setTimeout> | undefined;
	/** Saves that storage refused, which only this page has. */
	#unstored = new Map<string, Save>();
	/** Saves that this page delivered or kept while storage refused to delete
	    them. Their stored copy would make a second draft. */
	#dropped = new Set<string>();
	#unstoredTags = new Map<string, TagSave>();
	#unstoredTitles = new Map<string, TitleSave>();
	/** The form of each note with a stored write, as the last row showed it. */
	#forms = new Map<string, Form>();
	#keys = new Map<string, string>();
	/** Saves this page created or extended. */
	#mine = new Set<string>();
	/** The body this page last wrote to each save it created. */
	#wrote = new Map<string, string>();

	constructor(live: Live = liveDocs()) {
		this.#live = live;
	}

	/** A save delivered before its row exists leaves the row showing the stored
	    body. */
	deliver() {
		if (!notes.loaded) return;
		for (const key of this.#dropped) if (storeSave(key, null)) this.#dropped.delete(key);
		for (const [key, save] of Object.entries(this.#all())) this.#want(key, save.note);
		for (const note of Object.keys(this.#allTags())) this.#tagQueue.set(note, null);
		for (const note of Object.keys(this.#allTitles())) this.#titleQueue.set(note, null);
		// A write that another page stored goes again when its row changes form.
		for (const note of [
			...this.#keys.values(),
			...this.#tagQueue.keys(),
			...this.#titleQueue.keys()
		])
			if (!this.#forms.has(note)) this.#forms.set(note, notes.form(note));
		void this.drain();
	}

	/**
	 * The note's id goes into the list of encrypted notes first, so a row that
	 * is later plaintext is checked against the seq recorded here before the
	 * write is sent. Null when storage refused the id; the write then stays
	 * with this page.
	 */
	#facts(note: string): { mark?: number } | null {
		const n = notes.byId(note);
		this.#forms.set(note, notes.form(note));
		if (n?.encrypted !== true) return {};
		if (!enlist(note)) return null;
		return n.refused === undefined && typeof n.seq === 'number' ? { mark: n.seq } : {};
	}

	/**
	 * A save records that its note was private, because the row can be gone
	 * when the save is kept as a draft. A write goes again when the form of its
	 * row changed.
	 */
	rows(ids: ReadonlySet<string> | null) {
		if (ids !== null || !notes.cached) for (const note of unsentDocs()) this.#gone(note, ids);
		const stored = savedNotes().size + taggedNotes().size + titledNotes().size;
		const here = this.#unstored.size + this.#unstoredTags.size + this.#unstoredTitles.size;
		if (stored + here === 0) return;
		const hit = (note: string) => (ids === null || ids.has(note)) && notes.byId(note) !== undefined;
		let moved = false;
		const see = (note: string): { mark?: number } => {
			const was = this.#forms.get(note);
			const facts = this.#facts(note) ?? {};
			moved ||= was !== undefined && was !== this.#forms.get(note);
			return facts;
		};
		for (const [key, save] of Object.entries(this.#all())) {
			if (!hit(save.note)) continue;
			const mark = raised(save.mark, see(save.note).mark);
			const priv = save.private === true || isPrivate(save.note);
			if (mark === save.mark && priv === (save.private === true)) continue;
			this.#put(key, {
				...save,
				...(mark !== undefined && { mark }),
				...(priv && { private: true })
			});
		}
		for (const [note, save] of Object.entries(this.#allTags())) {
			if (!hit(note)) continue;
			const mark = raised(save.mark, see(note).mark);
			if (mark !== save.mark) this.#putTags(note, { ...save, mark });
		}
		for (const [note, save] of Object.entries(this.#allTitles())) {
			if (!hit(note)) continue;
			const mark = raised(save.mark, see(note).mark);
			if (mark !== save.mark) this.#putTitle(note, { ...save, mark });
		}
		if (moved) this.deliver();
	}

	/** The server's rows leave out a note whose doc has an unsent mark; the
	    server deleted the note, or revoked this person's access. */
	#gone(note: string, ids: ReadonlySet<string> | null) {
		const left = (ids === null || ids.has(note)) && notes.byId(note) === undefined;
		if (left && !isMinted(note) && !notes.unreadable(note))
			void this.#keepGone(note).catch(dropRejection('the next listing keeps it'));
	}

	/**
	 * The save is keyed by its note, so each tab writes the same one. Its `base`
	 * is its `body`, so a note that the server has after all doesn't get its
	 * own text twice. The doc's unsent mark stays until a read of the doc finds
	 * nothing that the draft lacks.
	 */
	async #keepGone(note: string) {
		const doc = await goneDoc(note);
		if (!doc || doc.kept === doc.body) return forgetUnsynced(note);
		const { body, about, draft } = doc;
		const save: Save = { note, seq: null, base: body, updates: [], sent: null, body, about, draft };
		this.#put(note, listed(note) ? { ...save, private: true } : save);
		this.#want(note, note);
		void this.drain();
	}

	setTags(note: string, tags: string[]) {
		const n = notes.byId(note);
		if (!n || tagsEqual(n.tags, tags)) return;
		const before = this.#tagsOf(note)?.before ?? n.tags;
		notes.patchMeta(note, { tags }, 'edit');
		// A stored list left behind would later overwrite this newer one.
		if (this.#live.writeTags(note, tags)) return this.#putTags(note, null);
		const facts = this.#facts(note);
		this.#putTags(note, { tags, before, about: n.title, ...facts }, facts === null);
		this.#tagQueue.set(note, null);
		void this.#tagQueue.drain();
	}

	/** A title typed while the note's doc wasn't ready. It's stored before
	    anything is sent, since the mobile note page commits a title as it
	    closes and the response can arrive after the page is gone. */
	setTitle(note: string, title: string) {
		if (!notes.byId(note)) return;
		const facts = this.#facts(note);
		this.#putTitle(note, { title, ...facts }, facts === null);
		this.#titleQueue.set(note, null);
		void this.#titleQueue.drain();
	}

	/** `base` is the body the edit started from. Pass `fresh` when `base` can
	    be newer than the row's seq, as a ready doc's text is. */
	set(note: string, base: string, body: string, fresh = false) {
		const facts = this.#facts(note);
		const found = Object.entries(this.#all())
			.reverse()
			.find(([, s]) => s.note === note && s.body === base);
		// Storage refused the id, so this write stays with the page, as a save of
		// its own; extending a stored save would take that save out of storage.
		const alone = facts === null && found !== undefined && !this.#unstored.has(found[0]);
		const under = alone ? undefined : found;
		const key = under?.[0] ?? newNoteId();
		// before the write, since the doc layer reads `mine` when the write notifies it
		this.#mine.add(key);
		if (!under || this.#wrote.get(key) === under[1].body) this.#wrote.set(key, body);
		else this.#wrote.delete(key);
		const was = { ...facts, ...(isPrivate(note) && { private: true as const }) };
		if (under) this.#put(key, { ...under[1], body, ...was }, facts === null);
		else {
			// A row that no listing returned has no seq, so the save builds on the
			// current doc. A null seq means no doc yet; the server seeds one at
			// seq 0 from the row's body.
			const seq = notes.byId(note)?.seq;
			const save: Save = {
				note,
				seq: fresh || seq === undefined ? null : (seq ?? 0),
				about: titleOf(note),
				base,
				updates: [],
				sent: null,
				body,
				...was
			};
			this.#put(key, save, facts === null);
		}
		this.#want(key, note);
	}

	records(): SaveRecord[] {
		return Object.entries(this.#all()).map(([key, save]) => ({
			key,
			save,
			mine: this.#mine.has(key),
			own: this.#own(key, save)
		}));
	}

	#own(key: string, save: Save): boolean {
		return this.#wrote.get(key) === save.body;
	}

	has(note: string): boolean {
		return [...this.#keys.values()].includes(note);
	}

	/** Whether the note has an undelivered save, this page's or another's. */
	holds(note: string): boolean {
		return savedNotes().has(note) || [...this.#unstored.values()].some((s) => s.note === note);
	}

	/** Whether the note has an undelivered tag list, this page's or another's. */
	holdsTags(note: string): boolean {
		return this.#tagsOf(note) !== undefined;
	}

	/** Whether a save, a tag list or a title of the note isn't in its doc yet,
	    by current storage. Another page's write can still be on its way. */
	writes(note: string): boolean {
		const saved = Object.values(this.#all()).some((s) => s.note === note);
		return saved || this.#tagsOf(note) !== undefined || this.#titleOf(note) !== undefined;
	}

	/** The notes that `writes` is true for, from cached sets that are only
	    read from storage again after it changes. */
	writers(): Set<string> {
		const here = [...this.#unstored.values()].map((s) => s.note);
		const meta = [...this.#unstoredTags.keys(), ...this.#unstoredTitles.keys()];
		return new Set([...savedNotes(), ...taggedNotes(), ...titledNotes(), ...here, ...meta]);
	}

	get settled(): boolean {
		return this.#queue.settled && this.#tagQueue.settled && this.#titleQueue.settled;
	}

	drain(): Promise<void> {
		const queues = [this.#queue, this.#tagQueue, this.#titleQueue];
		return Promise.all(queues.map((q) => q.drain())).then(() => {});
	}

	/** Only call this from a surface that shows "offline". While `quiet()` is true,
	    a failed save doesn't get a notice, nor does the first unanswered
	    failure of a run, since "offline" shows a moment later. */
	quietWhile(quiet: () => boolean): () => void {
		this.#quiet = quiet;
		return () => (this.#quiet = null);
	}

	#sent() {
		this.#backoff = 0;
		this.#told = false;
	}

	/** Retries on a timer, since the only open doc can be a deleted note's,
	    whose socket never reconnects. */
	#failed(err: unknown, msg: string) {
		const unsaid =
			this.#quiet !== null && (this.#quiet() || (this.#backoff === 0 && unanswered(err)));
		if (!this.#told && !unsaid) {
			this.#told = true;
			surfaceError(msg)(err);
		}
		this.#backoff = Math.min(Math.max(this.#backoff * 2, RETRY_MS), RETRY_MAX_MS);
		clearTimeout(this.#retry);
		this.#retry = setTimeout(() => this.deliver(), this.#backoff);
	}

	#all(): Record<string, Save> {
		const all = { ...storedSaves(), ...Object.fromEntries(this.#unstored) };
		for (const key of this.#dropped) delete all[key];
		return all;
	}

	#get(key: string): Save | undefined {
		return this.#dropped.has(key) ? undefined : (this.#unstored.get(key) ?? storedSaves()[key]);
	}

	#allTags(): Record<string, TagSave> {
		return { ...storedTags(), ...Object.fromEntries(this.#unstoredTags) };
	}

	#tagsOf(note: string): TagSave | undefined {
		return this.#unstoredTags.get(note) ?? storedTags()[note];
	}

	/** With `here`, the list stays with this page and isn't stored. */
	#putTags(note: string, save: TagSave | null, here = false) {
		if (!save || (!here && storeTags(note, save))) {
			if (!save) storeTags(note, null);
			this.#unstoredTags.delete(note);
			return;
		}
		this.#unstoredTags.set(note, save);
		storeTags(note, null);
	}

	#allTitles(): Record<string, TitleSave> {
		return { ...storedTitles(), ...Object.fromEntries(this.#unstoredTitles) };
	}

	#titleOf(note: string): TitleSave | undefined {
		return this.#unstoredTitles.get(note) ?? storedTitles()[note];
	}

	#putTitle(note: string, save: TitleSave | null, here = false) {
		if (!save || (!here && storeTitle(note, save))) {
			if (!save) storeTitle(note, null);
			this.#unstoredTitles.delete(note);
			return;
		}
		this.#unstoredTitles.set(note, save);
		storeTitle(note, null);
	}

	/** The doc of an encrypted note has synced at the first comparison with its
	    log (for a minted one, at the start of the post that creates it). */
	async #intoDoc(note: string, write: () => boolean) {
		try {
			await within(this.#live.hold(note), WAIT_MS);
			if (!write()) throw new Error('the doc did not load');
		} finally {
			if (!this.has(note)) this.#live.release(note);
		}
	}

	async #sendTitle(note: string) {
		const save = this.#titleOf(note);
		if (!save || notes.form(note) === 'waits') return;
		const write = () => this.#live.writeTitle(note, save.title);
		if (!write() && encryptedHere(note)) await this.#intoDoc(note, write);
		else if (!write()) {
			try {
				await sendPlain(note, { title: save.title.trim() });
			} catch (err) {
				if (err instanceof Waits || turned(note, err)) return;
				if (!refused(note, err) && !rejected(err)) throw err;
				this.#putTitle(note, null);
				return surfaceError("couldn't save title")(err);
			}
		}
		if (this.#titleOf(note)?.title === save.title) this.#putTitle(note, null);
	}

	/**
	 * A stored entry gone means another page delivered it. A refusal puts
	 * back the list the row showed before the first unsent write.
	 */
	async #sendTags(note: string) {
		const save = this.#tagsOf(note);
		if (!save || notes.form(note) === 'waits') return;
		const written = this.#live.writeTags(note, save.tags);
		if (!written && encryptedHere(note) && !isMinted(note)) {
			await this.#intoDoc(note, () => this.#live.writeTags(note, save.tags));
		} else if (!written && isMinted(note)) {
			await this.#live.whenReady(note, () => {
				if (!this.#tagsOf(note) || !notes.byId(note)) return;
				// A refresh unmarks an id whose doc was empty, and an unminted id is
				// never created.
				if (!markMinted(note, isPrivate(note))) throw new Error('storage refused the note');
				if (!this.#live.writeTags(note, save.tags)) throw new Error('the doc did not load');
			});
		} else if (!written) {
			try {
				await sendPlain(note, { tags: save.tags });
			} catch (err) {
				if (err instanceof Waits || turned(note, err)) return;
				if (!refused(note, err) && !rejected(err)) throw err;
				// A list written since may correct it; the queue sends it next.
				const cur = this.#tagsOf(note);
				if (!refused(note, err) && cur && !tagsEqual(cur.tags, save.tags))
					return surfaceError("couldn't save tags")(err);
				this.#putTags(note, null);
				notes.patchMeta(note, { tags: save.before }, 'copy');
				const about = save.about ?? titleOf(note);
				if (refused(note, err)) notice.flash(tagsNotice(err.status, about), about);
				else surfaceError("couldn't save tags")(err);
				return;
			}
		}
		const cur = this.#tagsOf(note);
		if (cur && tagsEqual(cur.tags, save.tags)) this.#putTags(note, null);
		else if (cur) this.#putTags(note, { ...cur, before: save.tags });
	}

	/** A write that storage refuses leaves the save with this page alone; from
	    an older stored copy, another page would build its own updates for the
	    same edit. */
	#put(key: string, save: Save | null, here = false) {
		if (save) this.#dropped.delete(key);
		if (!save || (!here && storeSave(key, save))) {
			if (!save && !storeSave(key, null)) this.#dropped.add(key);
			if (this.#unstored.delete(key)) notifySaves();
			return;
		}
		this.#unstored.set(key, save);
		storeSave(key, null);
		notifySaves();
	}

	#want(key: string, note: string) {
		this.#queue.set(key, null);
		const held = this.has(note);
		this.#keys.set(key, note);
		if (!held) void this.#live.hold(note).then(() => void this.drain());
	}

	#done(key: string) {
		const note = this.#keys.get(key);
		this.#keys.delete(key);
		if (note !== undefined && !this.has(note)) this.#live.release(note);
	}

	/** Two pages sending one save would each build updates for it. */
	#locked(key: string): Promise<void> {
		const send = () =>
			this.#send(key).catch(async (err: unknown) => {
				const note = this.#get(key)?.note;
				// The save stays stored. It goes again when the row changes form.
				if (err instanceof Waits) return this.#done(key);
				if (note !== undefined && turned(note, err)) return this.#queue.set(key, null);
				if (!(err instanceof BrokenUpdate)) throw err;
				await this.#rescue(key, brokeNotice);
				if (!this.#get(key)) this.#done(key);
			});
		const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
		return locks ? locks.request(`ashtwin:save:${key}`, send) : send();
	}

	/**
	 * A stored entry gone means another page delivered it, or its note was
	 * deleted.
	 */
	async #send(key: string) {
		const save = this.#get(key);
		if (save && notes.form(save.note) === 'waits') throw new Waits();
		if (save && save.sent !== save.body) await this.#extend(key, save);
		const cur = this.#get(key);
		if (!cur) return this.#done(key);
		const updates = cur.updates.map(decodeUpdate);
		const edit = saveEdit(cur, this.#own(key, cur));
		// Built on the doc here, so the server can create the note from it.
		if (updates.length > 0 && isMinted(cur.note)) this.#live.applyLocal(cur.note, updates, edit);
		if (updates.length > 0 && (await this.#held(key, cur))) {
			const apply = () => this.#live.apply(cur.note, updates, edit);
			const pull = () => within(this.#live.pull(cur.note), WAIT_MS);
			// A synced doc can lack an entry that the save's pull had.
			const through = apply() ?? (await pull().catch(dropRejection('the apply tells')).then(apply));
			// A note deleted elsewhere stops its log transport, and only a server
			// read distinguishes that from a doc that lacks an entry. A socket that
			// the server refuses doesn't deliver the save either.
			if (through !== null)
				await settle(() => this.#live.settled(cur.note, through)).catch((err: unknown) =>
					this.#unless(key, cur, err)
				);
			else await this.#unless(key, cur, new Error('the doc did not take the save'));
		}
		const left = this.#get(key);
		if (left && left.body !== left.sent) return this.#queue.set(key, null);
		this.#put(key, null);
		this.#done(key);
	}

	/** False when the server refuses the note, once the save is kept. */
	async #held(key: string, save: Save): Promise<boolean> {
		try {
			await within(this.#live.hold(save.note), WAIT_MS);
			return true;
		} catch (err) {
			await this.#unless(key, save, err);
			return false;
		}
	}

	/** Throws unless the server refuses the note. */
	async #unless(key: string, save: Save, err: unknown) {
		if (await this.#state(key, save, null)) throw err;
	}

	/** If another page added an update to the save first, its update is stored
	    and this one is dropped. */
	async #extend(key: string, save: Save, local = false) {
		const state =
			local || isMinted(save.note)
				? await this.#localState(save.note)
				: (this.#live.syncedState(save.note, save.updates) ?? (await this.#state(key, save)));
		if (!state) return;
		const update = await offlineEdit(
			state,
			save.updates.map(decodeUpdate),
			save.sent ?? save.base,
			save.body,
			notes.form(save.note) === 'encrypted'
		);
		const cur = this.#get(key);
		if (cur?.updates.length !== save.updates.length) return;
		const updates = update ? [...cur.updates, encodeUpdate(update)] : cur.updates;
		this.#put(key, { ...cur, updates, sent: save.body });
	}

	/** Undefined when the server refused the note, once the save is kept as a
	    draft. */
	async #state(key: string, save: Save, seq = save.seq): Promise<Uint8Array | undefined> {
		try {
			return await notes.state(save.note, seq).catch((err: unknown) => {
				// The server returns 409 for a seq from before this user's access to
				// someone else's note; build on the current doc instead.
				if (!(err instanceof ApiError && err.status === 409) || seq === null) throw err;
				return notes.state(save.note, null);
			});
		} catch (err) {
			if (!refused(save.note, err)) throw err;
			await this.#refused(key, err.status);
		}
		return undefined;
	}

	/** When the note's doc contains the save's first update, the whole save
	    goes into the doc and the doc is kept, so one draft has both. The unsent
	    rest of the body is stored as an update first, so a second try doesn't
	    write it twice. */
	async #refused(key: string, status: number) {
		const save = this.#get(key);
		const first = save?.updates.slice(0, 1).map(decodeUpdate) ?? [];
		if (save && key !== save.note && first.length > 0 && docContains(save.note, first)) {
			if (save.sent !== save.body) await this.#extend(key, save, true);
			const cur = this.#get(key) ?? save;
			const edit = saveEdit(cur, this.#own(key, cur));
			if (this.#live.applyLocal(cur.note, cur.updates.map(decodeUpdate), edit)) {
				await this.#keepGone(cur.note);
				if (this.#get(key)?.body === cur.body) this.#put(key, null);
				return;
			}
		}
		await this.#rescue(key, (about) => keptNotice(status, about));
	}

	async #localState(note: string): Promise<Uint8Array> {
		let state = this.#live.localState(note);
		if (!state) await this.#live.whenReady(note, () => (state = this.#live.localState(note)));
		if (!state) throw new Error('the doc did not load');
		return state;
	}

	async #rescue(key: string, say: (about: string | undefined) => string) {
		const save = this.#get(key);
		const kept = await this.#keep(key);
		if (save && kept?.added) {
			const about = save.about ?? titleOf(save.note);
			notice.flash(say(about), about);
		}
		if (save?.note !== key) {
			if (kept && this.#get(key)?.body === kept.body) this.#put(key, null);
			return;
		}
		// The doc has the text of a gone note; its save only refers to the doc.
		this.#put(key, null);
		await this.#keepGone(key);
	}

	/** The id is stored first, so a retry rewrites the same draft. A gone doc is
	    read again here, in the save's lock, since another tab can have typed
	    into it, or kept it. */
	async #keep(key: string): Promise<{ body: string; added: boolean } | undefined> {
		const save = this.#get(key);
		const gone = save?.note === key ? await goneDoc(key) : undefined;
		if (!save || gone === null) return undefined;
		const named = gone?.draft ?? save.draft;
		// The person deleted that draft on another device.
		const draft = named !== undefined && !mintedGone(named) ? named : newNoteId();
		if (save.draft !== draft) this.#put(key, { ...save, draft });
		const body = gone?.body ?? save.body;
		// The device can't determine whether the note is private now. An encrypted
		// draft is listed before it's minted, so that no socket starts for it.
		// Minting a draft that the server has makes its transport request creation.
		const sealed = notes.form(save.note) !== 'plain';
		const encrypted = (sealed || save.private === true) && (await recordedOn());
		if (sealed && !encrypted) throw new Error('the keychain has no record of on');
		const onServer = notes.byId(draft) !== undefined && !isMinted(draft);
		if (!onServer && ((encrypted && !enlist(draft)) || !markMinted(draft, true)))
			throw new Error('storage refused the draft');
		const handle = acquireDoc(draft);
		try {
			const doc = await within(handle.whenReady, WAIT_MS);
			// The draft of a gone doc can have its text from an earlier keep, and the
			// person's edits since, so only splice in the change since that keep.
			const earlier = gone && (gone.kept !== undefined || doc.content.length > 0);
			const from = earlier ? (gone.kept ?? body) : undefined;
			const was = doc.content.toString();
			if (!spliceBody(draft, body, from, false, saveEdit(save, false).names))
				throw new Error('the draft did not take the text');
			adopt(draft, doc);
			if (gone) await keptAs(key, draft, body);
			return { body, added: doc.content.toString() !== was };
		} finally {
			handle.release();
		}
	}
}

/** A row that is encrypted or refused counts as private, whatever the server
    reports. */
function isPrivate(note: string): boolean {
	const n = notes.byId(note);
	return n?.private === true || n?.encrypted === true;
}

const raised = (was: number | undefined, now: number | undefined): number | undefined =>
	was === undefined || (now !== undefined && now > was) ? now : was;

export const saves = new Saves();
notes.owedBy(
	(id) => saves.holds(id),
	(id) => saves.holdsTags(id)
);
notes.onRows((ids) => saves.rows(ids));
setSaveReader(() => saves.records());
if (typeof window !== 'undefined')
	window.addEventListener('storage', (e) => {
		if (savesChanged(e)) saves.deliver();
	});

/** The page must also call `saves.deliver()` once its corpus loads, since a
    delivery before then sends nothing. */
export function deliverSaves(): () => void {
	saves.deliver();
	return track({ pending: () => !saves.settled, retry: () => saves.deliver() });
}
