// Nothing waits on a pass and nothing shows it; once a paste is written, the
// image is as durable as a keystroke.

import { recordError } from '$lib/report/errors';
import { dropRejection } from '$lib/app/errors';
import { onKeys, type KeyEvent } from '$lib/keys/state.svelte';
import { isMinted, onMintedForgotten } from '$lib/notes/minted';
import { recordedOn } from '$lib/notes/recorded';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { onUnsyncedChange, onUnsyncedElsewhere, unsyncedIds } from '$lib/notes/unsynced';

import { has, storeForm, type Form } from './has';
import { items, itemsNow, readItems } from './images-db';
import { deletedHere, lined, moveOld, unplain } from './items';
import type { Again, Outbox, Scope } from './pass';

/** Tests shorten these. */
export const PACE = {
	/** A pass retries what failed in the pass before, this long after it. */
	again: 60_000,
	/** A pass for typed image lines starts this long after the note's last one. */
	typed: 1_000
};

type Want = { all: boolean; notes: Set<string>; items: Set<string> };

const nothing = (): Want => ({ all: false, notes: new Set(), items: new Set() });

function add(to: Want, more: Scope): void {
	to.all ||= more.all;
	for (const note of more.notes) to.notes.add(note);
	for (const name of more.items) to.items.add(name);
}

const EVERY: Scope = { all: true, notes: new Set(), items: new Set() };

/** The form that the newest fetch of a pass gave each note. */
const forms = new Map<string, Form | 'create'>();
let outbox: Promise<Outbox> | null = null;

function page(): Promise<Outbox> {
	const made = (outbox ??= import('./pass').then((m) => new m.Outbox(forms)));
	made.catch(() => (outbox = null));
	return made;
}

interface Next {
	want: Want;
	done: Promise<void>;
	resolve: () => void;
}

let next: Next | null = null;
let busy = false;
const owed = nothing();
let retry: ReturnType<typeof setTimeout> | null = null;

/** One pass runs at a time. The requests during a pass get one pass after
    it, however many there are. Resolves when a pass that began after the call
    has ended. Never rejects. */
function request(scope: Scope): Promise<void> {
	if (!next) {
		let resolve!: () => void;
		const done = new Promise<void>((r) => (resolve = r));
		next = { want: nothing(), done, resolve };
	}
	add(next.want, scope);
	const { done } = next;
	if (!busy) void run();
	return done;
}

async function run(): Promise<void> {
	busy = true;
	while (next) {
		const { want, resolve } = next;
		next = null;
		let again: Again = { ...nothing(), all: true };
		try {
			// No pass for an empty outbox, so most page loads never load the chunk.
			const empty = (await readItems()).length === 0;
			again = empty ? nothing() : await (await page()).pass(want);
		} catch (err) {
			recordError('images: a pass failed', err);
		}
		later(again);
		const named = reached();
		if (named) look(named);
		resolve();
	}
	busy = false;
}

function later(again: Again): void {
	add(owed, again);
	if (retry !== null || !(owed.all || owed.notes.size > 0 || owed.items.size > 0)) return;
	retry = setTimeout(() => {
		retry = null;
		const want = { all: owed.all, notes: new Set(owed.notes), items: new Set(owed.items) };
		Object.assign(owed, nothing());
		void request(want);
	}, PACE.again);
}

export function drain(): Promise<void> {
	return request(EVERY);
}

/** The pass runs even if `unplain` fails, since a pass checks again before an
    upload. */
function lookAll(): void {
	void unplain((note) => has(note) !== 'plain')
		.catch(dropRejection('the pass looks again'))
		.then(drain);
}

/** A failed load doesn't start a pass, since each pass ends with a load and
    the two would loop with no delay. */
function load(): void {
	items().then(lookAll, () => later({ ...nothing(), all: true }));
}

/** Null while the tab's copy of the items isn't loaded, as after a wipe
    closed the database. */
function reached(): Set<string> | null {
	const all = itemsNow();
	if (!all) {
		load();
		return null;
	}
	const out = new Set<string>();
	for (const item of all.values()) for (const note of Object.keys(item.notes)) out.add(note);
	return out;
}

/** The notes of items whose doc or stored write the device still has to send. */
let unsent = new Set<string>();

/** True when an id that an item refers to was in `ashtwin:unsynced` or
    `ashtwin:minted` or had a stored write, and now has none of them. Also
    drops the `forms` of ids that no item refers to. */
function look(named: Set<string>): boolean {
	const unsynced = new Set(unsyncedIds());
	const writing = saves.writers();
	const holds = (id: string) => unsynced.has(id) || isMinted(id) || writing.has(id);
	const now = new Set([...named].filter(holds));
	const left = [...unsent].some((id) => named.has(id) && !now.has(id));
	unsent = now;
	for (const id of forms.keys()) if (!named.has(id)) forms.delete(id);
	return left;
}

function lists(): void {
	const named = reached();
	if (named && named.size > 0 && look(named)) void drain();
}

function rows(ids: ReadonlySet<string> | null): void {
	const hit = [...(reached() ?? [])].filter((id) => ids === null || ids.has(id));
	if (hit.length === 0) return;
	unplain((note) => hit.includes(note) && has(note) !== 'plain').catch(
		dropRejection('the next pass looks again')
	);
	// After this task, so the pass that fetched the row records its form first.
	setTimeout(() => {
		void recordedOn().then((on) => {
			if (hit.some((id) => forms.get(id) !== storeForm(id, on))) void drain();
		}, dropRejection('the next pass compares again'));
	}, 0);
}

function keysChanged(event: KeyEvent): void {
	const named = reached();
	if (!named || named.size === 0) return;
	if (event === 'on') lookAll();
	else void drain();
}

interface Typed {
	timer: ReturnType<typeof setTimeout> | null;
	wrote: boolean;
}

const typed = new Map<string, Typed>();

/** The person's typing put image lines into a note. For a note that doesn't
    take plain images, the item of each name gets the note, in a transaction
    after the one that put the line into the doc. */
export function linesTyped(note: string, names: readonly string[]): void {
	if (has(note) === 'plain') return;
	const t = typed.get(note) ?? { timer: null, wrote: false };
	typed.set(note, t);
	if (t.timer !== null) clearTimeout(t.timer);
	t.timer = setTimeout(() => {
		t.timer = null;
		typed.delete(note);
		if (t.wrote) void drain();
	}, PACE.typed);
	lined(names, note).then((wrote) => {
		if (wrote && t.timer === null) void drain();
		else t.wrote ||= wrote;
	}, dropRejection('storage refused the item, and the line has none'));
}

/** The person deleted the note on this device. Call it before the delete of
    the doc's database, with whether the note's id is in the list of encrypted
    notes. False when the write failed; the caller then keeps the database. */
export async function noteDropped(note: string, listed: boolean): Promise<boolean> {
	try {
		if (await deletedHere(note, listed)) void drain();
		return true;
	} catch {
		return false;
	}
}

let started = false;

export function startUploads(): void {
	if (started) return;
	started = true;
	// iOS evicts storage that isn't persistent, and the outbox has the bytes
	// until the server has them. Firefox prompts, so only request persistence
	// when it isn't granted.
	void (async () => {
		if (!(await navigator.storage?.persisted?.())) await navigator.storage?.persist?.();
	})().catch(dropRejection('persistence request; the outbox still has the bytes'));
	window.addEventListener('online', () => void drain());
	onKeys(keysChanged);
	notes.onRows(rows);
	onUnsyncedChange(lists);
	onUnsyncedElsewhere(lists);
	onMintedForgotten(lists);
	void moveOld().catch(dropRejection('the next page load moves the rows')).then(load);
}
