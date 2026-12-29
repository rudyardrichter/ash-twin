// The transport of an encrypted note. The server keeps a numbered log of
// entries that it can't read. Typing only queues an update here; it never
// waits for a request, a key or an encryption.

import { recordError } from '$lib/report/errors';
import type { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { base64, unbase64 } from '$lib/api/base64';
import {
	ApiError,
	Unanswered,
	type LogEntry,
	type LogPost,
	type Pulled,
	type Stored
} from '$lib/api/client';
import { BACKOFF_MS } from '$lib/api/feed';
import { dropRejection } from '$lib/app/errors';
import { decrypt, encrypt, headKey, keyIdOf, noteKey } from '$lib/keys/aead';
import { text, type Bytes } from '$lib/keys/encode';

import { LogUnsent } from './log-unsent';
import { raiseMark, readRepair, writeRepair } from './mark';
import { ahead, FIELD, type Transport } from './transport';
import { Delivery } from './unsynced';

/** A snapshot's head: the row that the lists show. */
export interface Head {
	title: string;
	titled: boolean;
	tags: string[];
	body: string;
	images: Record<string, string>;
}

export interface LogApi {
	pull(id: string, after: number, tag: string | null): Promise<Pulled>;
	post(id: string, post: LogPost): Promise<Stored>;
}

export interface UserKey {
	id: string;
	key: CryptoKey;
}

export interface LogKeys {
	/** The key that the device encrypts with, or null while it can't send. */
	current(): Promise<UserKey | null>;
	get(id: string): Promise<CryptoKey | null>;
	/** Whether the device has read a record with that key id. */
	known(id: string): Promise<boolean>;
	/** False when the read failed. */
	read(): Promise<boolean>;
	/** The device's known-answer test failed at startup. */
	broken(): Promise<boolean>;
}

/** `plain` means the server's note isn't encrypted, `gone` that the server has
    no such note, and `deleted` that the id of a note that this device creates
    was deleted on another device. */
export type Stop = 'plain' | 'gone' | 'deleted';
export type LogNotice = 'hole' | 'large';

type Life = 'runs' | 'paused' | 'stopped' | 'destroyed';

/** `blocked` means the device can't send, and `mute` means no post until a
    reload. */
type Posts = 'yes' | 'blocked' | 'mute';

type Compared = 'owed' | 'bare' | 'done';

export interface LogHooks {
	/** The device minted the id, and the server hasn't confirmed the note. */
	minted(): boolean;
	/** The row's fields, with the values that the doc gives the store. */
	head(): Head;
	/** The doc has what the log had: after a comparison, or after the
	    IndexedDB load of a note that this device creates. */
	synced(): void;
	/** `connected` changed. */
	status(): void;
	/** The doc's database has a mark that this transport wrote. */
	marked(): void;
	stopped(why: Stop): void;
	/** Called at each hole or oversized post that the transport finds, not once
	    per note. */
	notice(what: LogNotice): void;
	/** Keeps the doc open until the returned function is called. */
	keep(): () => void;
}

export interface LogStart {
	id: string;
	doc: Y.Doc;
	idb: IndexeddbPersistence;
	api: LogApi;
	keys: LogKeys;
	hooks: LogHooks;
	/** The `seq` of the note's row, when the store has an encrypted row that
	    isn't refused. */
	seq: number | null;
}

/** A push goes out `push` ms after the first update of a quiet queue, and a
    snapshot `snapshot` ms after the last push. Specs shorten them. */
export const PACE = {
	push: 500,
	snapshot: 2_000,
	backoff: BACKOFF_MS as readonly number[],
	/** A tab waits this long before it sends what another tab listed as
	    unsent; that tab sends it itself while it's open. */
	leave: 3_000,
	/** The id leaves the unsent list once the doc hasn't changed for this long. */
	quiet: 1_000
};

/** The step can't finish yet but a later try can: a read of the keys got no
    answer, or the key changed while the step encrypted. */
class Later extends Error {}
/** After this many snapshots in a row that another tab's or device's post
    overtook, the next try waits. */
const OVERTAKEN = 3;

const UNREAD = Symbol('an entry that this device cannot read yet');
const FORGED = Symbol('an update that no device with its key made');
type Opened = Bytes | typeof UNREAD | typeof FORGED;

const status = (err: unknown): number | null => (err instanceof ApiError ? err.status : null);

const says = (err: unknown, field: string): boolean =>
	err instanceof ApiError && err.status === 409 && field in err.said;

function equal(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

class NoteKeys {
	readonly #note: string;
	readonly #keys: LogKeys;
	#noteKeys = new Map<string, Promise<CryptoKey>>();
	#headKeys = new Map<string, Promise<CryptoKey>>();

	constructor(note: string, keys: LogKeys) {
		this.#note = note;
		this.#keys = keys;
	}

	note(id: string, key: CryptoKey): Promise<CryptoKey> {
		const made = this.#noteKeys.get(id) ?? noteKey(key, this.#note);
		this.#noteKeys.set(id, made);
		return made;
	}

	head(id: string, key: CryptoKey): Promise<CryptoKey> {
		const made = this.#headKeys.get(id) ?? headKey(key);
		this.#headKeys.set(id, made);
		return made;
	}

	async readFor(blobs: (Uint8Array | null)[]): Promise<void> {
		for (const blob of blobs) {
			const id = blob && keyIdOf(blob);
			if (!id || (await this.#keys.get(id)) || (await this.#keys.known(id))) continue;
			if (!(await this.#keys.read())) throw new Later();
			return;
		}
	}

	/**
	 * `UNREAD` for an entry under a user key that the device doesn't have, or
	 * of a format that it can't parse; another device, or a later build, can
	 * read it. `FORGED` for an update whose tag fails under a key that the
	 * device has, unless the device's known-answer test failed; no device can
	 * read it, so the next snapshot may replace it. A snapshot that fails in
	 * that way is `UNREAD`, since the entries that it replaced are gone.
	 */
	async open(entry: LogEntry, blob: Bytes | null): Promise<Opened> {
		const id = blob && keyIdOf(blob);
		const userKey = id ? await this.#keys.get(id) : null;
		if (!blob || !id || !userKey) return UNREAD;
		const what =
			entry.through === null
				? ({ kind: 'update', note: this.#note } as const)
				: ({ kind: 'state', note: this.#note, through: entry.through } as const);
		const plain = await decrypt(await this.note(id, userKey), what, blob);
		if (plain) return plain;
		if (entry.through !== null || (await this.#keys.broken())) return UNREAD;
		recordError(`entry ${entry.seq} of note ${this.#note} is not a value under its user key`);
		return FORGED;
	}
}

/** A note's log as one update, without the entries that the device can't read. */
export async function logState(id: string, api: LogApi, keys: LogKeys): Promise<Uint8Array> {
	const answer = await api.pull(id, -1, null);
	if ('reset' in answer) throw new Error('a pull of the whole log answered reset');
	const noteKeys = new NoteKeys(id, keys);
	const blobs = answer.entries.map((e) => unbase64(e.blob));
	await noteKeys.readFor(blobs);
	const opened = await Promise.all(answer.entries.map((e, i) => noteKeys.open(e, blobs[i]!)));
	return Y.mergeUpdates(opened.filter((o) => o instanceof Uint8Array));
}

export class LogTransport implements Transport {
	readonly origin = this;
	/** An encrypted note has one reader, so no peer's text arrives as it's typed. */
	readonly live = false;
	readonly delivery: Delivery;
	readonly #id: string;
	readonly #doc: Y.Doc;
	readonly #idb: IndexeddbPersistence;
	readonly #api: LogApi;
	readonly #keys: LogKeys;
	readonly #hooks: LogHooks;
	readonly #noteKeys: NoteKeys;

	/** The entry that the next pull starts after: one that this device pulled,
	    or its own snapshot. A push's answer doesn't move it. */
	#cursor = -1;
	#tag: string | null = null;
	/** The log's last `seq` in the newest answer, only to detect an owed pull. */
	#told = -1;
	#queue: Uint8Array[] = [];
	/** The queue has the person's typing. */
	#edit = false;
	#compared: Compared = 'owed';
	#synced = false;
	/** The server has the note, whatever the minted list says. */
	#exists = false;
	#owesPull = false;
	#owesSnapshot = false;
	#pushAt = 0;
	#snapshotAt = 0;
	#pushed = 0;
	/** The log has an entry that this device can't read or apply, as the last
	    pull of the whole log, or a pull after it, found. */
	#unread = false;
	#hole = false;
	#resyncedForHole = false;
	#noSnapshot = false;
	#posts: Posts = 'yes';
	#life: Life = 'runs';
	#released = false;
	connected: boolean | null = null;
	#busy = false;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#failures = 0;
	#retryAt = 0;
	#overtaken = 0;
	#repair: { seq: number; done: (settled: boolean) => void } | null = null;
	#pulls: ((ok: boolean) => void)[] = [];
	#sends: { mark: number; done: (sent: boolean) => void }[] = [];
	#answers = 0;
	#faults = 0;
	readonly #unsent: LogUnsent;
	#kept: (() => void) | null = null;
	#raised = -Infinity;

	constructor(start: LogStart) {
		this.#id = start.id;
		this.#doc = start.doc;
		this.#idb = start.idb;
		this.#api = start.api;
		this.#keys = start.keys;
		this.#hooks = start.hooks;
		this.#noteKeys = new NoteKeys(start.id, start.keys);
		this.#unsent = new LogUnsent({
			id: start.id,
			idb: start.idb,
			pace: PACE,
			delivered: () => this.delivered,
			ended: () => this.#destroyed,
			released: () => this.#released,
			keep: () => start.hooks.keep()
		});
		this.delivery = new Delivery(
			() => ({ wsconnected: !this.#ended && this.#posts !== 'mute', synced: this.resynced }),
			() => {
				this.#pushAt = 0;
				this.#wake();
			}
		);
		if (start.hooks.minted()) this.#raise(-1);
		else if (start.seq !== null) this.#raise(start.seq);
		// Most entries are under the current key, so its note key is derived
		// while the first request is on its way.
		void start.keys
			.current()
			.then((key) => key && this.#noteKeys.note(key.id, key.key))
			.catch(dropRejection('the first entry derives the key'));
		this.#wake();
	}

	get synced(): boolean {
		return this.#synced;
	}

	get cursor(): number {
		return this.#cursor;
	}

	/** With a hole the device uploads no snapshot, and must not delete the note
	    as empty; another device may read what this one can't. */
	get hole(): boolean {
		return this.#hole;
	}

	get #live(): boolean {
		return this.#life === 'runs';
	}

	get #ended(): boolean {
		return this.#life === 'stopped' || this.#life === 'destroyed';
	}

	get #destroyed(): boolean {
		return this.#life === 'destroyed';
	}

	/** A resync or a create's post finished since the transport started or
	    last restarted. A doc of a create is `synced` before that. */
	get resynced(): boolean {
		return this.#compared === 'done';
	}

	/** The transport posts nothing more in this page load. */
	get silent(): boolean {
		return this.#posts === 'mute';
	}

	get progress(): number {
		return this.#answers;
	}

	get faults(): number {
		return this.#faults;
	}

	/** The server has stored all that the doc made, and a comparison is done.
	    An owed snapshot doesn't count. */
	get delivered(): boolean {
		return this.delivery.done;
	}

	made(update: Uint8Array, origin: unknown): void {
		if (origin === this) return;
		const loaded = origin === this.#idb;
		// What IndexedDB loaded before a comparison is in that comparison.
		if (loaded && this.#compared === 'owed') return;
		const quiet = this.#queue.length === 0;
		if (quiet) this.#pushAt = Date.now() + PACE.push;
		this.#queue.push(update);
		this.delivery.made();
		if (loaded) this.#unsent.loaded();
		else {
			if (origin !== FIELD) this.#edit = true;
			this.#unsent.changed();
		}
		// A queue that wasn't quiet has its timer, or a push on its way.
		if (quiet) this.#wake();
	}

	/** A row of the note entered the store, encrypted and not refused. A `seq`
	    other than the last one the server returned means that the log moved
	    without this device. */
	row(seq: number): void {
		if (seq === this.#told) return;
		this.#owesPull = true;
		this.#wake();
	}

	/** The device can send again. */
	sends(): void {
		if (this.#posts === 'blocked') this.#posts = 'yes';
		this.#restart();
		this.#wake();
	}

	/** A call before `resynced` does nothing, so what IndexedDB loads during a
	    `bare` resync is queued. */
	#restart(): void {
		if (this.#compared !== 'done') return;
		this.#compared = 'owed';
		this.#notSent();
	}

	/** True once the server has stored a post with all that the queue had at
	    the call. False when the transport stops, restarts, or goes silent. */
	whenSent(): Promise<boolean> {
		if (this.#ended || this.silent) return Promise.resolve(false);
		const mark = this.delivery.mark;
		if (this.resynced && this.delivery.has(mark)) return Promise.resolve(true);
		return new Promise((done) => this.#sends.push({ mark, done }));
	}

	/** Call after each `delivery.answered`. */
	#sent(): void {
		if (this.#sends.length === 0 || !this.resynced) return;
		const waiting = this.#sends;
		this.#sends = [];
		for (const w of waiting)
			if (this.delivery.has(w.mark)) w.done(true);
			else this.#sends.push(w);
	}

	#notSent(): void {
		for (const w of this.#sends.splice(0)) w.done(false);
	}

	#mute(): void {
		this.#posts = 'mute';
		this.#faults++;
		this.#notSent();
	}

	/** Pulls from the cursor at the next step. False when the pull didn't
	    happen or failed. */
	pulled(): Promise<boolean> {
		if (!this.#live || !this.resynced) return Promise.resolve(false);
		return new Promise((resolve) => {
			this.#pulls.push(resolve);
			this.#owesPull = true;
			this.#wake();
		});
	}

	/** For a row whose head lacks typing that the log has. Uploads a snapshot
	    though this device pushed nothing. True when the snapshot is stored or
	    can't be; in the second case no repair runs for the note until its row
	    has another `seq`. False when a later try could succeed. */
	async repair(seq: number): Promise<boolean> {
		await this.#idb.whenSynced;
		if ((await readRepair(this.#idb)) === seq) return true;
		if (!this.#live) return false;
		return new Promise((done) => {
			this.#repair = { seq, done };
			this.#owesSnapshot = true;
			this.#snapshotAt = 0;
			this.#wake();
		});
	}

	/** `cannot`: no second try changes the outcome while the row has this `seq`. */
	#repaired(outcome: 'stored' | 'cannot' | 'later'): void {
		const repair = this.#repair;
		if (!repair) return;
		this.#repair = null;
		const written = outcome === 'cannot' ? writeRepair(this.#idb, repair.seq) : Promise.resolve();
		void written
			.catch(dropRejection('the next listing repairs the head again'))
			.then(() => repair.done(outcome !== 'later'));
	}

	pause(): void {
		if (this.#life === 'runs') this.#life = 'paused';
		this.#faults++;
	}

	resume(): void {
		if (this.#life === 'paused') this.#life = 'runs';
		// A pull that the lost session refused is owed again.
		this.#owesPull = true;
		this.retry();
	}

	/** Ends the wait between two tries, when the network is back. */
	retry(): void {
		this.#retryAt = 0;
		this.#wake();
	}

	release(): void {
		this.#released = true;
		this.#hold();
	}

	/** Another tab changed the list of unsent docs. */
	listChanged(): void {
		this.#unsent.listChanged();
	}

	destroy(): void {
		this.#life = 'destroyed';
		this.#end();
	}

	#end(): void {
		if (this.#timer !== null) clearTimeout(this.#timer);
		this.#timer = null;
		this.#unsent.end();
		this.#repair?.done(false);
		this.#repair = null;
		for (const resolve of this.#pulls.splice(0)) resolve(false);
		this.#notSent();
		this.#hold();
	}

	/** The doc stays open while a snapshot is owed and can be made. A doc that
	    closes after its push leaves a head without the typing, until a repair. */
	#hold(): void {
		const cannot = this.#hole || this.#noSnapshot || this.#posts !== 'yes' || this.#released;
		if (this.#owesSnapshot && this.#live && !cannot) this.#kept ??= this.#hooks.keep();
		else {
			const drop = this.#kept;
			this.#kept = null;
			drop?.();
		}
	}

	#stop(why: Stop): void {
		this.#faults++;
		if (!this.#destroyed) this.#life = 'stopped';
		this.#end();
		this.#hooks.stopped(why);
	}

	/** The stored mark never goes down, so a number that isn't above the last
	    one that this transport wrote doesn't require a transaction. */
	#raise(seq: number): void {
		if (!Number.isSafeInteger(seq) || seq <= this.#raised) return;
		const was = this.#raised;
		this.#raised = seq;
		raiseMark(this.#idb, seq).then(
			() => {
				if (!this.#ended) this.#hooks.marked();
			},
			() => {
				// The next pull or post writes it.
				if (this.#raised === seq) this.#raised = was;
			}
		);
	}

	#answered(): void {
		this.#answers++;
		this.#failures = 0;
		this.#retryAt = 0;
		if (this.connected === true) return;
		this.connected = true;
		this.#hooks.status();
	}

	/** The next try pulls first; the request that failed can be a pull, which
	    nothing else repeats. */
	#backOff(): void {
		this.#faults++;
		const wait = PACE.backoff[Math.min(this.#failures, PACE.backoff.length - 1)]!;
		this.#failures++;
		this.#retryAt = Date.now() + wait;
		this.#owesPull = true;
	}

	/** A request to make now, the time of the next step, or null when nothing
	    is owed. */
	#step(now: number): (() => Promise<void>) | number | null {
		if (now < this.#retryAt) return this.#retryAt;
		if (!this.resynced) {
			const creates = this.#hooks.minted() && !this.#exists;
			if (!creates || !this.#synced) return () => this.#resync();
			// A note that this device creates has no log to pull; its resync is
			// the post that creates it, once the doc has something.
			const waits = this.#posts !== 'yes' || this.#doc.store.clients.size === 0;
			if (waits) return null;
			return this.#queue.length > 0 && now < this.#pushAt ? this.#pushAt : () => this.#resync();
		}
		if (this.#owesPull) return () => this.#pull();
		if (this.#posts !== 'yes') return null;
		if (this.#queue.length > 0) return now >= this.#pushAt ? () => this.#push() : this.#pushAt;
		const snapshots = this.#owesSnapshot && !this.#hole && !this.#noSnapshot;
		if (!snapshots) return null;
		return now >= this.#snapshotAt ? () => this.#snapshot() : this.#snapshotAt;
	}

	#wake(): void {
		this.#hold();
		if (this.#busy || !this.#live) return;
		if (this.#timer !== null) clearTimeout(this.#timer);
		this.#timer = null;
		if (this.#hole || this.#noSnapshot || this.#posts === 'mute') this.#repaired('cannot');
		else if (this.#posts === 'blocked') this.#repaired('later');
		const now = Date.now();
		const step = this.#step(now);
		if (step === null) return;
		if (typeof step === 'number') {
			this.#timer = setTimeout(() => {
				this.#timer = null;
				this.#wake();
			}, step - now);
			return;
		}
		this.#busy = true;
		void step()
			.catch((err: unknown) => this.#failed(err))
			.then(() => {
				this.#busy = false;
				this.#unsent.leaveSoon();
				this.#wake();
			});
	}

	/** What a request's failure means when its step has no rule of its own. */
	#failed(err: unknown, waits = false): void {
		for (const resolve of this.#pulls.splice(0)) resolve(false);
		this.#repaired('later');
		if (this.#destroyed) return;
		const code = status(err);
		if (err instanceof Later) return this.#backOff();
		if (err instanceof Unanswered) {
			if (this.connected !== false) {
				this.connected = false;
				this.#hooks.status();
			}
			return this.#backOff();
		}
		if (code === null) {
			recordError(`the log transport of note ${this.#id} failed`, err);
			if (waits) return this.#backOff();
			return this.#mute();
		}
		this.#answered();
		// The sign-in resumes every transport.
		if (code === 401) return this.pause();
		if (code === 423) return this.#stop('plain');
		if (code === 404) {
			if (!this.#hooks.minted()) return this.#stop('gone');
			// The server lost the note that this device created.
			this.#exists = false;
			this.#restart();
			return this.#backOff();
		}
		if (code >= 500 || code === 408 || code === 429) return this.#backOff();
		recordError(`the server refused a request for the log of note ${this.#id}`, err);
		if (waits) return this.#backOff();
		this.#mute();
	}

	async #apply(entries: LogEntry[], log?: Y.Doc): Promise<void> {
		const blobs = entries.map((e) => unbase64(e.blob));
		await this.#noteKeys.readFor(blobs);
		const opened = await Promise.all(entries.map((e, i) => this.#noteKeys.open(e, blobs[i]!)));
		if (this.#destroyed) return;
		for (const plain of opened) {
			if (plain === FORGED) continue;
			if (plain === UNREAD) {
				this.#unread = true;
				continue;
			}
			try {
				Y.applyUpdate(this.#doc, plain, this);
				if (log) Y.applyUpdate(log, plain);
			} catch (err) {
				recordError(`an entry of note ${this.#id} decrypts and does not apply`, err);
				this.#unread = true;
			}
		}
	}

	/** When the doc is ahead of the log by what an earlier page, tab or socket
	    left unsent, that difference replaces the queue and a snapshot is owed. */
	#compare(log: Y.Doc): void {
		if (ahead(this.#doc, log)) {
			// It has all that was queued.
			this.#queue = [Y.encodeStateAsUpdate(this.#doc, Y.encodeStateVector(log))];
			this.#pushAt = 0;
			this.delivery.made();
			this.#owesSnapshot = true;
			this.#unsent.mark();
		}
		log.destroy();
	}

	/** Call after each pull. An update that the log lacks gets one resync. A
	    hole that remains stops snapshots but not pulls and pushes. */
	#holes(): void {
		const missing = this.#doc.store.pendingStructs !== null;
		if (missing && !this.#resyncedForHole) {
			this.#resyncedForHole = true;
			this.#restart();
			return;
		}
		this.#hole = missing || this.#unread;
		if (this.#hole) this.#hooks.notice('hole');
	}

	#took(answer: { seq: number; entries: LogEntry[] }): void {
		const last = answer.entries.at(-1);
		if (last) {
			this.#cursor = last.seq;
			this.#tag = last.tag;
		}
		this.#told = answer.seq;
		this.#raise(answer.seq);
	}

	#finished(): void {
		this.#compared = 'done';
		if (this.#synced) return;
		this.#synced = true;
		this.#hooks.synced();
	}

	async #resync(): Promise<void> {
		const creates = this.#hooks.minted() && !this.#exists;
		// The pull goes out while IndexedDB loads, but its answer is applied
		// after the load, so the comparison has all that the device stored.
		const pulled = creates ? null : this.#api.pull(this.#id, -1, null);
		pulled?.catch(dropRejection('the await below takes the failure'));
		await this.#idb.whenSynced;
		if (this.#destroyed) return;
		if (!pulled) return this.#create();
		// `#step` repeats this pull at once, so a fault in it backs off. A mute
		// would keep the typing unsent even after a pull that works.
		return this.#compareWith(pulled).catch((err: unknown) => this.#failed(err, true));
	}

	async #compareWith(pulled: Promise<Pulled>): Promise<void> {
		this.#owesPull = false;
		const answer = await pulled;
		this.#answered();
		if ('reset' in answer) throw new Error('a pull of the whole log answered reset');
		this.#unread = false;
		// A doc with nothing in it isn't ahead of any log. What the person
		// types from here is in the queue, and so is what IndexedDB loads.
		const { store } = this.#doc;
		const bare = store.clients.size === 0 && !store.pendingStructs && !store.pendingDs;
		this.#compared = bare ? 'bare' : 'owed';
		const log = bare ? undefined : new Y.Doc();
		await this.#apply(answer.entries, log);
		if (this.#destroyed) return;
		this.#took(answer);
		if (log) this.#compare(log);
		this.#finished();
		this.#holes();
		// An empty queue after a comparison means that the log has all of the doc.
		if (this.#queue.length === 0) this.delivery.answered(this.delivery.mark);
		this.#sent();
	}

	/** True when the pull is done, and false when a resync follows, as after a
	    reset (the server lost commits). */
	async #pulling(): Promise<boolean> {
		this.#owesPull = false;
		const answer = await this.#api.pull(this.#id, this.#cursor, this.#tag);
		this.#answered();
		if ('reset' in answer) {
			this.#restart();
			return false;
		}
		// A snapshot deleted every entry before it, so an answer that starts
		// with one is the whole log.
		const whole = answer.entries.length > 0 && answer.entries[0]!.through !== null;
		const log = whole ? new Y.Doc() : undefined;
		if (whole) this.#unread = false;
		await this.#apply(answer.entries, log);
		if (this.#destroyed) return false;
		this.#took(answer);
		if (log) this.#compare(log);
		this.#holes();
		return this.resynced;
	}

	async #pull(): Promise<void> {
		const waiting = this.#pulls.splice(0);
		let ok = false;
		try {
			ok = await this.#pulling();
		} finally {
			for (const resolve of waiting) resolve(ok);
		}
	}

	/** True when the server refused the post because it wasn't under the
	    person's newest user key. */
	async #keyRefused(err: unknown, used: string): Promise<boolean> {
		if (!says(err, 'key')) return false;
		const read = await this.#keys.read();
		const now = await this.#keys.current();
		if (read && now === null) this.#block();
		else if (!read || now?.id === used) this.#backOff();
		return true;
	}

	#block(): void {
		this.#faults++;
		if (this.#posts === 'yes') this.#posts = 'blocked';
	}

	/** Throws `Later` when the current key changed while the step encrypted. */
	async #post(post: LogPost, key: UserKey): Promise<Stored> {
		if ((await this.#keys.current())?.id !== key.id) throw new Later();
		return this.#api.post(this.#id, post);
	}

	async #push(): Promise<void> {
		if (this.#hooks.minted() && !this.#exists) return this.#create();
		const key = await this.#keys.current();
		if (!key) return this.#block();
		const count = this.#queue.length;
		const through = this.delivery.mark;
		const edit = this.#edit;
		this.#edit = false;
		this.#pushed = Date.now();
		const update = count === 1 ? this.#queue[0]! : Y.mergeUpdates(this.#queue.slice(0, count));
		const what = { kind: 'update', note: this.#id } as const;
		let stored: Stored;
		try {
			const noteKey = await this.#noteKeys.note(key.id, key.key);
			const blob = await encrypt(noteKey, key.id, what, update as Bytes);
			stored = await this.#post({ blob: base64(blob), edit }, key);
		} catch (err) {
			this.#edit ||= edit;
			this.delivery.closed();
			if (await this.#keyRefused(err, key.id)) return;
			if (status(err) === 413) return this.#tooLarge();
			throw err;
		}
		this.#answered();
		this.#queue.splice(0, count);
		if (this.#queue.length > 0) this.#pushAt = this.#pushed + PACE.push;
		// Another tab or device posted first.
		if (stored.seq !== this.#told + 1) this.#owesPull = true;
		this.#told = stored.seq;
		this.#raise(stored.seq);
		this.#owesSnapshot = true;
		this.#snapshotAt = Date.now() + PACE.snapshot;
		this.delivery.answered(through);
		this.#sent();
	}

	/** No second try of the same bytes passes a limit, and a later update that
	    went out alone would be a hole on every other device. */
	#tooLarge(): void {
		this.#mute();
		this.#hooks.notice('large');
	}

	/** Null when the head or the state doesn't decrypt to what was encrypted.
	    A snapshot makes the server delete the entries before it, so a state
	    that no device can read is a hole for good. */
	async #seal(key: UserKey, through: number): Promise<{ head: string; blob: string } | null> {
		const head = text(JSON.stringify(this.#hooks.head()));
		const state = Y.encodeStateAsUpdate(this.#doc) as Bytes;
		const headKey = await this.#noteKeys.head(key.id, key.key);
		const noteKey = await this.#noteKeys.note(key.id, key.key);
		const headIs = { kind: 'head', note: this.#id, through } as const;
		const stateIs = { kind: 'state', note: this.#id, through } as const;
		const [sealedHead, sealedState] = await Promise.all([
			encrypt(headKey, key.id, headIs, head),
			encrypt(noteKey, key.id, stateIs, state)
		]);
		const [readHead, readState] = await Promise.all([
			decrypt(headKey, headIs, sealedHead),
			decrypt(noteKey, stateIs, sealedState)
		]);
		if (!readHead || !readState || !equal(readHead, head) || !equal(readState, state)) {
			recordError(`a snapshot of note ${this.#id} does not decrypt to what was encrypted`);
			this.#noSnapshot = true;
			return null;
		}
		return { head: base64(sealedHead), blob: base64(sealedState) };
	}

	/** The first post of a note that this device creates: a snapshot of the
	    doc. A 200 counts as its resync. */
	async #create(): Promise<void> {
		if (!this.#synced) {
			this.#synced = true;
			this.#hooks.synced();
		}
		if (this.#doc.store.clients.size === 0) return;
		const key = await this.#keys.current();
		if (!key) return this.#block();
		const count = this.#queue.length;
		const through = this.delivery.mark;
		const sealed = await this.#seal(key, -1);
		if (!sealed) return this.#mute();
		let stored: Stored;
		try {
			stored = await this.#post({ through: -1, ...sealed, create: true }, key);
		} catch (err) {
			this.delivery.closed();
			if (await this.#keyRefused(err, key.id)) return;
			if (status(err) === 413) return this.#tooLarge();
			// The note exists already, and a pull compares the doc with its log.
			if (says(err, 'seq')) return void (this.#exists = true);
			if (status(err) === 410) return this.#stop('deleted');
			throw err;
		}
		this.#answered();
		this.#exists = true;
		this.#queue.splice(0, count);
		this.#edit = false;
		this.#cursor = stored.seq;
		this.#tag = stored.tag;
		this.#told = stored.seq;
		this.#raise(stored.seq);
		this.#compared = 'done';
		this.delivery.answered(through);
		this.#sent();
	}

	/** Each try starts with a pull, so `through` is the log's last `seq`, and
	    the snapshot has every entry that it replaces. */
	async #snapshot(): Promise<void> {
		if (!(await this.#pulling())) return;
		if (this.#hole || this.#queue.length > 0) return;
		const key = await this.#keys.current();
		if (!key) return this.#block();
		const through = this.#cursor;
		const sealed = await this.#seal(key, through);
		if (!sealed) return;
		let stored: Stored;
		try {
			stored = await this.#post({ through, ...sealed }, key);
		} catch (err) {
			if (await this.#keyRefused(err, key.id)) return;
			if (says(err, 'seq')) {
				// Another tab or device posted after the pull.
				this.#answered();
				if (++this.#overtaken >= OVERTAKEN) this.#backOff();
				return;
			}
			if (status(err) === 413) {
				// Not again until the doc changes; the text is in the log as updates.
				this.#answered();
				this.#owesSnapshot = false;
				return this.#repaired('cannot');
			}
			throw err;
		}
		this.#answered();
		this.#overtaken = 0;
		// The device's snapshot is then the whole log.
		this.#cursor = stored.seq;
		this.#tag = stored.tag;
		this.#told = stored.seq;
		this.#raise(stored.seq);
		this.#owesSnapshot = false;
		this.#repaired('stored');
	}
}
