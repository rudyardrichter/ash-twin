// A pass never uploads plain bytes for a line alone, and never for a note
// that the device has as encrypted or as waiting to be encrypted.

import { recordError } from '$lib/report/errors';
import { ApiError } from '$lib/api/client';
import { parseSaid } from '$lib/api/parse';
import { ENCRYPTION, onKeys } from '$lib/keys/state.svelte';
import { outboxDoc, type OutboxDoc } from '$lib/notes/docs.svelte';
import { listedNow } from '$lib/notes/listed';
import type { UserKey } from '$lib/notes/log-transport';
import { mintedNow } from '$lib/notes/minted';
import { recordedOn } from '$lib/notes/recorded';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Transport } from '$lib/notes/transport';
import type { Note } from '$lib/notes/types';
import { isUnsynced } from '$lib/notes/unsynced';

import { BLOB_ROUTE, seedCache } from './cache';
import { imageKeyOf, makeField, readFields } from './fields';
import { duePlain, formOf, has, type Form } from './has';
import { IMAGES_DB, readItem, readItems, type Answers, type Item } from './images-db';
import { noPlain, seenOf, serverHas, takeOut, type Seen } from './items';
import { encryptedName, hasImageLine, parseBlobName } from './name';
import { work } from './work';

/** A spec shortens them. */
export const PACE = {
	/** A wait for a note's entry ends after this long with no progress. */
	quiet: 120_000,
	poll: 50,
	/** The line of a paste can take this long to reach the doc. */
	line: 60_000,
	/** A request with no deadline would keep every later pass waiting. */
	put: 120_000
};

/** A note that moves under the pass this often is left for a minute. */
const BEGINS = 4;

export interface Scope {
	/** With true, every note that an item has, and every item. */
	all: boolean;
	notes: ReadonlySet<string>;
	items: ReadonlySet<string>;
}

/** What a pass takes again a minute later. */
export interface Again {
	all: boolean;
	notes: Set<string>;
	items: Set<string>;
}

/**
 * `out`: the note left the item. `wait`: it waits for something that starts a
 * pass when it changes. `again`: a pass takes it a minute later. `fault`: it
 * waits until the page loads again. `moved`: the item changed under the pass,
 * which begins on the note again.
 */
type Outcome = 'out' | 'wait' | 'again' | 'fault' | 'moved';

/** An item that has the note, as the pass read it when it began on the note. */
interface Having {
	item: Item;
	seen: Seen;
	answers: Answers;
}

type Line = 'found' | 'none' | Outcome;
type Sealed = 'field' | Outcome;
type Stored = 'stored' | Outcome;

type Found =
	| { form: Exclude<Form, 'gone'>; row: Note | null; listed: boolean }
	| { form: 'gone'; listed: boolean }
	/** A minted id that the server doesn't have yet, and that the device doesn't
	    have as encrypted, so the note waits for its create. */
	| { form: 'create' }
	| { form: 'unknown'; outcome: Outcome };

const ok = (status: number | null): boolean => status !== null && status >= 200 && status < 300;

/** A 4xx other than 401 is a fault in this device's code. */
function failed(status: number | null, what: string): Outcome {
	if (status === null || status >= 500) return 'again';
	if (status === 401) return 'wait';
	recordError(`images: ${what} got a ${status}, and waits until the page loads again`);
	return 'fault';
}

const same = (a: Answers | undefined, b: Answers): boolean =>
	a?.pasted === b.pasted &&
	a.plain === b.plain &&
	(a.deleted === null) === (b.deleted === null) &&
	a.deleted?.listed === b.deleted?.listed;

async function sendKey(): Promise<UserKey | null> {
	if (!ENCRYPTION) return null;
	return (await import('$lib/keys/sync')).currentKey();
}

async function readKeys(): Promise<boolean> {
	const sync = await import('$lib/keys/sync');
	await sync.readKeys();
	return (await sync.chain().catch(() => null))?.reached === true;
}

function shuffled<T>(all: T[]): T[] {
	const out = [...all];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}

export class Outbox {
	/** The form that the newest fetch of a pass gave each note. */
	readonly forms: Map<string, Form | 'create'>;
	/** Called after each effect of a pass, with its name, so that a spec can
	    stop the pass there. */
	at: ((effect: string) => void | Promise<void>) | null = null;
	/** The uploads that got a 2xx in this page load. Each records what the
	    server stored, so no change of a note or of an item invalidates it. */
	readonly #plain = new Set<string>();
	readonly #sealed = new Map<string, string>();
	/** Notes, and items of a build before this one, that wait until the page
	    loads again. */
	readonly #faulted = new Set<string>();
	/** Notes whose encrypted upload requires a user key that the device lacks. */
	readonly #keyless = new Set<string>();
	readonly #locks = new Set<() => void>();
	#dead = false;

	constructor(forms = new Map<string, Form | 'create'>()) {
		this.forms = forms;
		onKeys((event) => {
			if (event === 'key') this.#keyless.clear();
		});
	}

	/** A spec calls this to simulate a page that died. */
	kill(): void {
		this.#dead = true;
		for (const release of this.#locks) release();
		this.#locks.clear();
	}

	async #alive(): Promise<void> {
		if (this.#dead) await new Promise(() => {});
	}

	async #do<T>(effect: string, run: () => Promise<T>): Promise<T> {
		await this.#alive();
		try {
			return await run();
		} finally {
			await this.#alive();
			await this.at?.(effect);
		}
	}

	/** False when the entry's transport stops trying for now, or after
	    `PACE.quiet` with no progress. */
	async #until(done: () => boolean, doc: OutboxDoc): Promise<boolean> {
		let on = doc.transport();
		let faults = doc.faults();
		let last = doc.progress();
		let moved = Date.now();
		while (!done()) {
			await this.#alive();
			const transport = doc.transport();
			// A transport that stopped leaves the entry with none.
			if (transport === null) return false;
			if (transport !== on) [on, faults] = [transport, doc.faults()];
			if (doc.faults() !== faults) return false;
			const now = doc.progress();
			if (now !== last) [last, moved] = [now, Date.now()];
			if (Date.now() - moved >= PACE.quiet) return false;
			await new Promise((r) => setTimeout(r, PACE.poll));
		}
		return true;
	}

	async #within<T>(wait: Promise<T>): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), PACE.quiet)));
		try {
			return await Promise.race([wait.then(() => true as const), late]);
		} finally {
			clearTimeout(timer);
		}
	}

	#lock(name: string): Promise<(() => void) | null> {
		const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
		if (!locks) return Promise.resolve(() => {});
		return new Promise((resolve) => {
			void locks.request(`${IMAGES_DB}:${name}`, { ifAvailable: true }, (lock) => {
				if (!lock) return resolve(null);
				return new Promise<void>((free) => {
					const release = () => {
						this.#locks.delete(release);
						free();
					};
					this.#locks.add(release);
					resolve(release);
				});
			});
		});
	}

	/** `key`: the body of a 409 has the newest key. Null when no response came. */
	async #put(name: string, body: Blob): Promise<{ status: number; key: boolean } | null> {
		return this.#do('put', async () => {
			try {
				const res = await fetch(`${BLOB_ROUTE}${name}`, {
					method: 'PUT',
					body,
					signal: AbortSignal.timeout(PACE.put)
				});
				const said = res.status === 409 ? parseSaid(await res.json().catch(() => null)) : null;
				return { status: res.status, key: said?.key !== undefined };
			} catch {
				return null;
			}
		});
	}

	async pass(scope: Scope): Promise<Again> {
		const again: Again = { all: false, notes: new Set(), items: new Set() };
		let all: Item[];
		try {
			all = await this.#do('items', () => readItems());
		} catch {
			again.all = true;
			return again;
		}
		const named = (item: Item) => scope.all || scope.items.has(item.name);
		const notesOf = (item: Item) =>
			Object.keys(item.notes).filter((note) => named(item) || scope.notes.has(note));
		const owes = (item: Item) => named(item) && item.old && !item.server;
		const taken = shuffled(all.filter((item) => notesOf(item).length > 0 || owes(item)));
		// Not by the names, since the order of two names is the order of two plain hashes.
		taken.sort((a, b) => a.made - b.made);
		const having = new Map<string, Item[]>();
		for (const item of taken)
			for (const note of notesOf(item).sort())
				having.set(note, [...(having.get(note) ?? []), item]);
		const left = new Map(taken.map((item) => [item.name, notesOf(item).length]));
		const held = new Map<string, (() => void) | null>();
		const take = async (item: Item): Promise<boolean> => {
			if (!held.has(item.name)) {
				const release = await this.#do('lock', () => this.#lock(item.name));
				held.set(item.name, release);
				if (!release) again.items.add(item.name);
				else if (owes(item)) await this.#old(item, again);
			}
			return held.get(item.name) !== null;
		};
		const done = (item: Item) => {
			const rest = (left.get(item.name) ?? 0) - 1;
			left.set(item.name, rest);
			if (rest <= 0) held.get(item.name)?.();
		};
		try {
			for (const [note, items] of having) {
				const names: string[] = [];
				for (const item of items) if (await take(item)) names.push(item.name);
				if (names.length > 0 && !this.#faulted.has(note)) {
					const outcome = await this.#note(note, names).catch((err: unknown) => {
						recordError(`images: the pass left note ${note}`, err);
						return 'again' as const;
					});
					if (outcome === 'again') again.notes.add(note);
					if (outcome === 'fault') this.#faulted.add(note);
				}
				for (const item of items) done(item);
			}
			for (const item of taken) if (notesOf(item).length === 0 && (await take(item))) done(item);
		} finally {
			for (const release of held.values()) release?.();
		}
		return again;
	}

	/** The plain upload that a build before this one owed for each image it
	    kept, with no fetch of a note's row. */
	async #old(item: Item, again: Again): Promise<void> {
		const key = `old\n${item.name}`;
		if (this.#faulted.has(key)) return;
		try {
			const sent = await this.#store(item.name);
			if (sent === 'again') again.items.add(item.name);
			if (sent === 'fault') this.#faulted.add(key);
		} catch (err) {
			recordError(`images: the upload of ${item.name} failed`, err);
			again.items.add(item.name);
		}
	}

	/** `allowed` is called after the read of the bytes, in the task of the
	    request, since a row can come during that read. */
	async #store(
		name: string,
		allowed: () => Promise<boolean> = () => Promise.resolve(true)
	): Promise<Outcome | 'ok'> {
		const blob = await this.#do('own', () => work('own', name));
		if (!blob) {
			recordError(`images: the item of ${name} has no bytes`);
			return 'fault';
		}
		if (!(await allowed())) return 'wait';
		if (!this.#plain.has(name)) {
			const answer = await this.#put(name, blob);
			if (!ok(answer?.status ?? null))
				return failed(answer?.status ?? null, `the upload of ${name}`);
			this.#plain.add(name);
		}
		await this.#do('server', () => serverHas(name));
		try {
			await this.#do('cache', () => seedCache(name, blob));
		} catch {
			// The server has the image, so a failed cache write loses nothing.
		}
		return 'ok';
	}

	async #note(note: string, names: string[]): Promise<Outcome> {
		let worst: Outcome = 'out';
		const rank: Outcome[] = ['out', 'wait', 'again', 'fault'];
		for (let begun = 0; names.length > 0; begun++) {
			if (begun === BEGINS) return 'again';
			const outcomes = await this.#begin(note, names);
			names = [];
			for (const [name, outcome] of outcomes) {
				if (outcome === 'moved') names.push(name);
				else if (rank.indexOf(outcome) > rank.indexOf(worst)) worst = outcome;
			}
		}
		return worst;
	}

	/** One time through the steps for a note, with the items that have it now. */
	async #begin(note: string, names: string[]): Promise<Map<string, Outcome>> {
		const outcomes = new Map<string, Outcome>();
		const having: Having[] = [];
		for (const name of names) {
			const item = await this.#do('item', () => readItem(name));
			const answers = item?.notes[note];
			if (item && answers) having.push({ item, answers, seen: seenOf(item) });
		}
		const here = having.filter((h) => h.answers.deleted === null);
		// Whether the device had sent what it has of the note before the fetch.
		const sent = !mintedNow(note) && !isUnsynced(note) && !saves.writes(note);
		const found = here.length > 0 ? await this.#form(note) : null;
		if (found?.form === 'unknown') this.forms.delete(note);
		else if (found) this.forms.set(note, found.form);
		let doc: OutboxDoc | null = null;
		const entry = () => (doc ??= outboxDoc(note));
		try {
			// A note that the person deleted here is gone, with no fetch.
			for (const h of having)
				if (h.answers.deleted !== null)
					outcomes.set(h.item.name, await this.#gone(note, h, h.answers.deleted.listed));
			if (!found) return outcomes;
			const strict =
				found.form === 'encrypted' ||
				found.form === 'refused' ||
				found.form === 'waiting' ||
				(found.form === 'gone' && found.listed);
			for (const h of here) {
				if (!strict || !h.answers.plain) continue;
				await this.#do('no plain', () => noPlain(h.item.name, note));
				h.answers = { ...h.answers, plain: false };
			}
			if (found.form === 'encrypted') return await this.#encrypted(note, here, entry, outcomes);
			const stored: Having[] = [];
			for (const h of here) {
				let outcome: Stored;
				if (found.form === 'unknown') outcome = found.outcome;
				else if (found.form === 'gone') outcome = await this.#gone(note, h, found.listed);
				else if (found.form === 'plain') outcome = await this.#plainNote(note, h, entry);
				// Refused, waiting to be encrypted, or waiting for its create.
				else outcome = 'wait';
				if (outcome === 'stored') stored.push(h);
				else outcomes.set(h.item.name, outcome);
			}
			if (stored.length === 0 || found.form !== 'plain' || !found.row) return outcomes;
			// The fetch in `#form` came after the upload and the send only if both
			// had happened when the pass began on the note.
			const fresh = sent && stored.every((h) => h.item.server);
			const done = await this.#done(note, fresh ? found.row : null);
			for (const h of stored)
				outcomes.set(h.item.name, done === 'out' ? await this.#out(note, h) : done);
			return outcomes;
		} finally {
			(doc as OutboxDoc | null)?.release();
		}
	}

	/** The form by a fetch of the row, and not by the store, which can be
	    behind. Both lists and the record of `on` are read before the fetch. */
	async #form(note: string): Promise<Found> {
		const minted = mintedNow(note);
		const listed = listedNow(note);
		try {
			const on = await recordedOn();
			const row = await this.#do('row', () => notes.refetch(note));
			return { form: formOf(row, on), row, listed };
		} catch (err) {
			const status = err instanceof ApiError ? err.status : null;
			if (status === 410) return { form: 'gone', listed };
			if (status !== 404) return { form: 'unknown', outcome: failed(status, `the row of ${note}`) };
			if (!minted) return { form: 'gone', listed };
			// A minted note's 404 doesn't make it gone; another device can have made
			// it private.
			return listed ? { form: 'encrypted', row: null, listed } : { form: 'create' };
		}
	}

	async #out(note: string, h: Having, done = false): Promise<Outcome> {
		const taken = await this.#do('out', () => takeOut(h.item.name, note, h.seen, done));
		return taken === 'moved' ? 'moved' : 'out';
	}

	/** A note that is gone can get one upload: an image pasted into it while it
	    took plain images. */
	async #gone(note: string, h: Having, listed: boolean): Promise<Outcome> {
		if (h.answers.pasted !== null && h.answers.plain && !listed) {
			const stored = await this.#upload(note, h.item.name, h.answers, false);
			if (stored !== 'ok') return stored;
		}
		return this.#out(note, h);
	}

	/** `byStore` is false for a note that is gone. */
	async #upload(
		note: string,
		name: string,
		answers: Answers,
		byStore: boolean
	): Promise<Outcome | 'ok'> {
		const read = async (): Promise<Item | null> => {
			const now = await this.#do('item', () => readItem(name));
			const plain = !byStore || has(note, await recordedOn()) === 'plain';
			return now && same(now.notes[note], answers) && plain ? now : null;
		};
		const now = await read();
		if (!now) return 'wait';
		if (now.server) return 'ok';
		return this.#store(name, async () => (await read()) !== null);
	}

	/** `stored`: the server has the plain bytes for the note. */
	async #plainNote(note: string, h: Having, entry: () => OutboxDoc): Promise<Stored> {
		const { item, answers } = h;
		if (answers.pasted === null) return this.#out(note, h);
		if (!answers.plain && !item.server) {
			const line = await this.#line(note, item.name, entry);
			if (line !== 'found' && line !== 'none') return line;
			if (line === 'none') {
				// A paste writes its item before its line. A paste time later than the
				// device's clock doesn't make the pass try again.
				const age = Date.now() - answers.pasted;
				if (age >= 0 && age < PACE.line) return 'again';
				return this.#out(note, h);
			}
		}
		const stored = await this.#upload(note, item.name, answers, true);
		return stored === 'ok' ? 'stored' : stored;
	}

	/**
	 * For a plain note, once the server has the plain bytes. It requires two more
	 * things, in this order: the device has sent what it has of the note, and a
	 * fetch of the row after that gives a plain note. `row` is the row of the
	 * first fetch when that fetch came after both.
	 */
	async #done(note: string, row: Note | null): Promise<Outcome> {
		if (mintedNow(note) || isUnsynced(note) || saves.writes(note)) return 'wait';
		const last = row ?? (await this.#again(note));
		if (last === null) return 'moved';
		if (last === 'failed') return 'again';
		if (ENCRYPTION && duePlain(last, await recordedOn())) {
			// The person can have turned encryption on from another device.
			if (!(await this.#do('keys', readKeys))) return 'again';
			if (await recordedOn()) return 'wait';
		}
		return 'out';
	}

	async #again(note: string): Promise<Note | null | 'failed'> {
		const found = await this.#form(note);
		if (found.form !== 'unknown') this.forms.set(note, found.form);
		if (found.form === 'unknown') return 'failed';
		return found.form === 'plain' ? found.row : null;
	}

	/**
	 * Whether the doc, as this device and the server have it, has the image
	 * line. A stored write can have the line, or a delete of it, so the note
	 * waits while one is stored.
	 */
	async #line(note: string, name: string, entry: () => OutboxDoc): Promise<Line> {
		if (saves.writes(note)) return 'wait';
		const doc = entry();
		if (!(await this.#within(doc.loaded))) return 'again';
		const socket = () => doc.transport() !== null && !doc.onLog();
		const synced = await this.#until(() => !socket() || doc.synced(), doc);
		// With no socket the store has another form of the note by now.
		if (!socket()) return 'wait';
		if (!synced) return 'again';
		if (saves.writes(note)) return 'wait';
		// Loads another tab's delete or move of the line before the `hasImageLine` check.
		await this.#do('tabs', () => doc.loadTabs());
		if (saves.writes(note)) return 'wait';
		return hasImageLine(doc.text(), name) ? 'found' : 'none';
	}

	async #encrypted(
		note: string,
		having: Having[],
		entry: () => OutboxDoc,
		outcomes: Map<string, Outcome>
	): Promise<Map<string, Outcome>> {
		const all = (outcome: Outcome) => {
			for (const h of having) outcomes.set(h.item.name, outcome);
			return outcomes;
		};
		const key = await sendKey();
		if (!key || this.#keyless.has(note)) return all('wait');
		const doc = entry();
		if (!(await this.#within(doc.loaded))) return all('again');
		const synced = await this.#until(() => doc.silent() || (doc.onLog() && doc.synced()), doc);
		if (doc.silent()) return all('fault');
		const on = doc.transport();
		if (!synced || !on) return all('again');
		await this.#do('tabs', () => doc.loadTabs());
		const { fields } = await readFields(note, Object.entries(doc.images()));
		const fielded: Having[] = [];
		for (const h of having) {
			const hash = parseBlobName(h.item.name)?.hash;
			let outcome: Sealed = 'fault';
			if (fields.some((f) => f.plain === hash)) outcome = 'field';
			else if (hash !== undefined) outcome = await this.#seal(note, h, hash, key, doc, on);
			if (outcome === 'field') fielded.push(h);
			else outcomes.set(h.item.name, outcome);
		}
		if (fielded.length === 0) return outcomes;
		// The server has the field when it has all that the queue has now.
		const sent = await this.#sent(doc);
		const unsent = doc.silent() ? 'fault' : 'again';
		for (const h of fielded)
			outcomes.set(h.item.name, sent ? await this.#out(note, h, true) : unsent);
		return outcomes;
	}

	async #sent(doc: OutboxDoc): Promise<boolean> {
		let answer: boolean | null = null;
		void doc.whenSent().then(
			(sent) => (answer = sent),
			() => (answer = false)
		);
		const answered = await this.#until(() => answer !== null, doc);
		await this.#do('sent', () => Promise.resolve());
		return answered && answer === true;
	}

	async #seal(
		note: string,
		h: Having,
		plain: string,
		key: UserKey,
		doc: OutboxDoc,
		on: Transport
	): Promise<Sealed> {
		const { name } = h.item;
		const record = `${note}\n${name}\n${key.id}`;
		let hash = this.#sealed.get(record);
		if (hash === undefined) {
			const under = await imageKeyOf(key.key);
			const job = { name, from: null, key: under, keyId: key.id };
			const sealed = await this.#do('seal', () => work('seal', job));
			// The device has no copy of the line's image.
			if (!sealed) return this.#out(note, h);
			// The device can have switched to a newer user key during a wait of the pass.
			const current = (await sendKey())?.id === key.id;
			const answer = current ? await this.#put(encryptedName(sealed.hash), sealed.blob) : null;
			if (!ok(answer?.status ?? null)) {
				await work('forgetSealed', sealed.hash);
				if (!current) return 'again';
				if (!answer?.key) return failed(answer?.status ?? null, `the upload of ${name}`);
				// The person has a newer user key than the one of this upload.
				await this.#do('keys', readKeys);
				if (((await sendKey())?.id ?? key.id) === key.id) this.#keyless.add(note);
				return 'wait';
			}
			hash = sealed.hash;
			this.#sealed.set(record, hash);
			try {
				await this.#do('kept', () => work('keepSealed', sealed.hash));
			} catch {
				// The field gives the image again.
			}
		}
		const field = await makeField(note, key, hash, plain);
		// Only on the transport on which the step began, and under the key that
		// the device still encrypts with.
		const still = (await sendKey())?.id === key.id;
		if (!still || !doc.writeField(on, field.name, field.value)) return 'again';
		await this.#do('field', () => Promise.resolve());
		return 'field';
	}
}
