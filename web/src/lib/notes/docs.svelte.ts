// Every doc change reaches the notes store through `syncStore`.
//
// A doc starts empty, and one that the server may have must not be written
// or shown until it's `ready`; seeding it from the REST body would duplicate
// the text against the server's items at the first sync.

import { recordError } from '$lib/report/errors';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { clearDocument, fetchUpdates, IndexeddbPersistence } from 'y-indexeddb';
import { Awareness, removeAwarenessStates } from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import { messageSync, WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { ApiError, deleteAt, postLog, pullLog } from '$lib/api/client';
import { BACKOFF_MS, syncUrl } from '$lib/api/feed';
import { dropRejection } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';
import { serverAhead } from '$lib/app/pwa';
import { onWipeElsewhere, session, setSyncPause, track, watchSync } from '$lib/auth/session.svelte';
import { linesPut } from '$lib/blobs/lines';
import { IMAGE_ENTRY } from '$lib/blobs/name';
import { linesTyped, noteDropped } from '$lib/blobs/upload';
import { ENCRYPTION, onKeys } from '$lib/keys/state.svelte';

import { selfUser } from './author';
import {
	appEarlyEdits,
	bodyApplier,
	heldWrites,
	readSaves,
	sync,
	type SaveRecord
} from './docs-shared.svelte';
import { watchInk } from './ink';
import { enlist, listed, onListed, unlist } from './listed';
import {
	LogTransport,
	logState as stateOfLog,
	type Head,
	type LogApi,
	type LogKeys,
	type LogNotice,
	type Stop
} from './log-transport';
import { forgetMinted, isMinted, mintedAt, mintedPrivate, newNoteId } from './minted';
import { applyEdits, editsOnto } from './diff';
import { type Hand, HandMap, readHands } from './hands';
import { EDIT, NoteHistory } from './history';
import { readMark } from './mark';
import { notes } from './store.svelte';
import { docTags, tagsEqual } from './tags';
import { clientId, FIELD, SaveWrite, scrub, TrackedSaveWrite, type Transport } from './transport';
import {
	BrokenUpdate,
	decodeUpdate,
	Delivery,
	encodeUpdate,
	isUnsynced,
	markUnsynced,
	onUnsyncedChange,
	unsentLeft,
	onUnsyncedElsewhere,
	saveEdit,
	savesVersion,
	taggedNotes,
	UnsyncedDoc,
	type SaveEdit
} from './unsynced';
import { barredBy, heldTitle } from './taken.svelte';
import {
	cleanTitle,
	deriveTitle,
	heldLabel,
	docTitle,
	docTitled,
	linkLine,
	liveTaken,
	type Taken
} from './title';
import type { Note } from './types';

export { diffSplice } from './splice';

/** Must equal CONTENT and META in core/src/docs.rs. */
export const CONTENT = 'content';
export const META = 'meta';

/** Must equal MSG_FOUND in core/src/docs.rs. */
export const MESSAGE_FOUND = 64;

/** Must equal MSG_ANSWERED in core/src/docs.rs. */
export const MESSAGE_ANSWERED = 65;

/** Must equal MSG_STORED in core/src/docs.rs. A server without it never
    replies, so web and server deploy together. */
export const MESSAGE_STORED = 66;

/** Must equal MSG_HANDS in core/src/docs.rs. */
export const MESSAGE_HANDS = 67;

/** The link grammar this code reads and writes. Must equal GRAMMAR in
    core/src/links.rs. */
export const GRAMMAR = '3';

/** A server on a newer grammar closes the socket with this code. */
export const CLOSE_GRAMMAR = 4001;

/** Reconnect a refused provider after this delay, in case the server rolled back. */
const REFUSED_RETRY_MS = 60_000;

/** y-websocket calls this handler with the decoder already past the message type. */
function hearFound(_reply: unknown, decoder: decoding.Decoder) {
	notes.learnTitles(JSON.parse(decoding.readVarString(decoder)));
}

function hearAnswered(_reply: unknown, decoder: decoding.Decoder) {
	void notes.lookUp([decoding.readVarString(decoder)]);
}

function hearHands(e: Entry, decoder: decoding.Decoder) {
	const users = e.hands.hear(readHands(decoder));
	const strangers = [...users].filter((user) => user !== notes.me && !notes.person(user));
	if (strangers.length > 0) void notes.learn(strangers);
}

/** Transaction origin for writes that the note's history doesn't keep. A
    user's edit should use EDIT instead. */
const LOCAL = 'ashtwin-local';

export interface NoteDoc {
	readonly content: Y.Text;
	readonly meta: Y.Map<unknown>;
	readonly awareness: Awareness;
	readonly history: NoteHistory;
	readonly ready: boolean;
	/** True when the doc is ready and has no pending save. Only then does it
	    take body writes. */
	readonly writable: boolean;
	readonly whenReady: Promise<void>;
	/** Resolves the first time a transport syncs: a socket's handshake, the
	    comparison of the doc with an encrypted note's log, or the start of the
	    post that creates an encrypted note this device minted. */
	readonly whenSynced: Promise<void>;
	release(): void;
}

/** `none` means the device sends nothing of the note. `stopped` means the
    server replied that the note changed form, and the refetched row sets the
    kind. */
type Kind = 'socket' | 'log' | 'none' | 'stopped';

interface Entry {
	id: string;
	ydoc: Y.Doc;
	content: Y.Text;
	meta: Y.Map<unknown>;
	history: NoteHistory;
	/** No transport sends it for an encrypted note. */
	awareness: Awareness;
	kind: Kind;
	transport: Transport | null;
	idb: IndexeddbPersistence;
	ready: boolean;
	whenReady: Promise<void>;
	resolveReady: () => void;
	whenSynced: Promise<void>;
	resolveSynced: (() => void) | null;
	/** The store's title when this device last committed one, which the row
	    keeps if the new one is held. */
	before: Pick<Note, 'title' | 'titled'> | null;
	rereading: boolean;
	/** Trailing coalesce for syncStore; a flush per keystroke makes typing O(corpus). */
	syncTimer: ReturnType<typeof setTimeout> | null;
	/** Whether an update since the last store flush was an edit made on this
	    device, not replication (the IndexedDB load, a transport). Only an edit
	    bumps the row's `updated_at`. */
	edited: boolean;
	/** `unsentLeft()` when the entry last listed the id as unsent, which it
	    does itself while it has no transport. */
	marked: number | null;
	/** Handles that the entry's transport has on the doc. */
	kept: number;
	/** Replies in a row that the note isn't encrypted, with no sync since. */
	turns: number;
	refs: number;
	/** The note is deleted, so the last release deletes its IndexedDB copy too. */
	dropped: boolean;
	discarded: boolean;
	linger: ReturnType<typeof setTimeout> | null;
	savesAtOpen: Set<string>;
	/** A state-vector check would miss an update that only deletes, because it
	    doesn't add structs. */
	applied: Set<string>;
	savePending: boolean;
	/** Whether this page's early edits become one undo step. */
	early: boolean | null;
	hands: HandMap;
}

// eslint-disable-next-line svelte/prefer-svelte-reactivity -- registry bookkeeping, deliberately not reactive state
const open = new Map<string, Entry>();

/** By note, for the life of the page, so a note opened again offline keeps the
    authors that its socket reported. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- read on demand, never rendered
const handMaps = new Map<string, HandMap>();

// The server rereads a socket's hue when the color in its `user` field
// changes, so a new hue reaches the server's stamp through this effect.
if (typeof window !== 'undefined')
	$effect.root(() => {
		$effect(() => {
			const user = selfUser();
			for (const e of open.values()) if (e.refs > 0) e.awareness.setLocalStateField('user', user);
		});
	});

const wentOffline = watchSync();

// `syncStore` skips the doc's tags while a stored list is in `taggedNotes()`,
// and the doc may not flush again after the list leaves it.
onUnsyncedChange(() => {
	for (const e of open.values())
		if (e.ready && !taggedNotes().has(e.id))
			notes.patchMeta(e.id, { tags: docTags(e.meta.get('tags')) }, 'copy');
});

setSyncPause((paused) => {
	for (const e of open.values()) {
		if (paused) e.transport?.pause();
		else e.transport?.resume();
	}
});

function recomputeOffline() {
	// A doc mid-handshake counts for neither side, so a cold load never flashes "offline".
	const states = [...open.values()].filter((e) => e.refs > 0).map((e) => e.transport?.connected);
	sync.offline = !states.includes(true) && states.includes(false);
	wentOffline(sync.offline);
}

const isSynced = (e: Entry): boolean => e.transport?.synced === true;

const logOf = (e: Entry | undefined): LogTransport | null =>
	e?.transport instanceof LogTransport ? e.transport : null;

const KINDS = { plain: 'socket', encrypted: 'log', waits: 'none' } as const;

/** Another tab started a wipe. No doc of this page starts a transport until
    this page's `closeAll`. */
let ended = false;

const wanted = (id: string): Kind => (ended ? 'none' : KINDS[notes.form(id)]);

/** A static import would load the keys module with the first doc of every page, even
    with encryption off. */
const liveKeys: LogKeys = {
	current: async () => (ENCRYPTION ? (await import('$lib/keys/sync')).currentKey() : null),
	get: async (id) => (ENCRYPTION ? (await import('$lib/keys/sync')).keyFor(id) : null),
	known: async (id) =>
		ENCRYPTION && (await (await import('$lib/keys/sync')).chain())?.recordOf(id) !== undefined,
	read: async () => {
		if (!ENCRYPTION) return false;
		const sync = await import('$lib/keys/sync');
		await sync.readKeys();
		return (await sync.chain())?.reached ?? false;
	},
	broken: async () =>
		!ENCRYPTION || ((await (await import('$lib/keys/sync')).chain())?.broken ?? true)
};

const liveLog: LogApi = { pull: pullLog, post: postLog };

const NOTICES: Record<LogNotice, string> = {
	hole: "This note hasn't fully synced to this device.",
	large:
		'{title} is too large to sync. Your edits are still saved locally. Split it into smaller notes.'
};

const told: Record<LogNotice, Set<string>> = { hole: new Set(), large: new Set() };

/** The note that a stale-head repair has open. With no other handle it isn't
    on screen. */
let repairing: string | null = null;

function tell(e: Entry, what: LogNotice) {
	const unseen = repairing === e.id && e.refs - e.kept <= 1;
	if (unseen || told[what].has(e.id)) return;
	told[what].add(e.id);
	notice.flash(NOTICES[what], notes.byId(e.id)?.title);
}

/** A doc on the log transport has a client id that the entry made. So does a
    doc on a socket after it was on the log transport. */
function newClientId(e: Entry) {
	const state = e.awareness.getLocalState();
	e.awareness.setLocalState(null);
	e.ydoc.clientID = clientId();
	// The provider of a later socket encodes the local state by the doc's id.
	e.awareness.clientID = e.ydoc.clientID;
	e.awareness.setLocalState(state);
}

function logTransport(e: Entry): Transport {
	const row = notes.byId(e.id);
	const transport = new LogTransport({
		id: e.id,
		doc: e.ydoc,
		idb: e.idb,
		api: liveLog,
		keys: liveKeys,
		seq: row?.encrypted === true && row.refused === undefined ? (row.seq ?? null) : null,
		hooks: {
			minted: () => isMinted(e.id),
			head: () => headOf(e),
			synced: () => caughtUp(e),
			status: recomputeOffline,
			// A check in another tab that ran before the mark was stored can
			// have taken the id out of the list.
			marked: () => void enlist(e.id),
			stopped: (why) => stopped(e, why),
			notice: (what) => tell(e, what),
			keep: () => {
				const doc = acquireDoc(e.id);
				e.kept++;
				return () => {
					e.kept--;
					doc.release();
				};
			}
		}
	});
	if (session.required) transport.pause();
	return transport;
}

/** For a note that changed form, the refetched row sets which transport the
    entry starts. */
function stopped(e: Entry, why: Stop) {
	if (open.get(e.id) !== e) return;
	e.transport = null;
	recomputeOffline();
	if (why === 'deleted') forgetMinted([e.id]);
	if (why !== 'plain') return;
	e.kind = 'stopped';
	const fetchRow = () => {
		if (open.get(e.id) !== e || e.kind !== 'stopped') return;
		notes.refetch(e.id).catch(dropRejection('the next delta has the row'));
	};
	// A server that replies 423 but sends the row as encrypted would otherwise
	// get the fetch and the log's first pull again at once, without end.
	const wait = [0, ...BACKOFF_MS][Math.min(e.turns++, BACKOFF_MS.length)]!;
	if (wait === 0) fetchRow();
	else setTimeout(fetchRow, wait);
}

/** `swap`: the doc had another transport, or none, before this one. Every
    transport starts with its doc undelivered, so after a swap the id is in
    the list of unsent docs until the new transport has delivered the doc. */
function start(e: Entry, kind: Kind, swap: boolean) {
	e.kind = kind;
	e.transport = null;
	if (kind === 'socket') {
		// Must run in the same task as the provider's start, whose handshake
		// sends whatever the server lacks.
		e.history.clear();
		scrub(e.ydoc);
		e.transport = socketTransport(e, swap);
	} else {
		// A socket can have sent the doc's current client id.
		if (swap) newClientId(e);
		if (kind === 'log' && enlist(e.id)) e.transport = logTransport(e);
	}
	if (!e.transport) return;
	e.marked = null;
	if (swap && e.ydoc.store.clients.size > 0) markUnsynced(e.id);
}

function follow(e: Entry) {
	const kind = wanted(e.id);
	const row = notes.byId(e.id);
	if (kind === e.kind) {
		if (kind === 'log' && typeof row?.seq === 'number') logOf(e)?.row(row.seq);
		return;
	}
	// Null first, so the old transport's last status doesn't count as offline.
	const old = e.transport;
	e.transport = null;
	old?.destroy();
	start(e, kind, true);
	recomputeOffline();
}

/** With no transport, the entry keeps the id in the list of unsent docs. The
    typing waits there until the device can read the note's row. */
function keepUnsent(e: Entry) {
	if (e.marked === unsentLeft() || e.discarded) return;
	e.marked = unsentLeft();
	markUnsynced(e.id);
}

notes.onRows((ids) => {
	for (const e of open.values()) if (ids === null || ids.has(e.id)) follow(e);
});

// A listed id means another tab of the device has the note as encrypted, so
// the note's socket stops in the same task.
onListed((ids) => {
	for (const id of ids) {
		const e = open.get(id);
		if (e?.kind === 'socket') follow(e);
	}
});

onKeys((event) => {
	if (event === 'on') return;
	for (const e of open.values()) {
		const log = logOf(e);
		if (!log) continue;
		// A removed device has read the client ids in the entries it pulled.
		if (event === 'key') newClientId(e);
		// With a new key the device can read entries it couldn't before; after
		// `send` it can post again.
		log.sends();
	}
});

// The wipe removes the list of encrypted notes, and a transport that started after
// that would treat an encrypted note as a plain one.
onWipeElsewhere(() => {
	void closeAll().catch(dropRejection('the page loads again'));
	// After the call, because closeAll clears it.
	ended = true;
});

onUnsyncedElsewhere(() => {
	for (const e of open.values()) {
		logOf(e)?.listChanged();
		if (!e.transport && e.marked !== null && !e.discarded && !isUnsynced(e.id)) markUnsynced(e.id);
	}
});

// A socket reconnects by itself.
const again = () => {
	for (const e of open.values()) logOf(e)?.retry();
};
track({ pending: () => false, retry: again });
if (typeof window !== 'undefined') window.addEventListener('online', again);

/** Another page's later save shows nowhere on this page, so no write here
    can copy its edit into the doc. */
const counts = (e: Entry, r: SaveRecord) =>
	r.save.note === e.id && (r.mine || e.savesAtOpen.has(r.key));

const lacks = (e: Entry, r: SaveRecord) =>
	r.save.sent !== r.save.body || r.save.updates.some((u) => !e.applied.has(u));

/** With `later`, the doc only becomes writable after the app command that
    wrote the save has recorded its own edit. */
function setPending(e: Entry, all = readSaves(), later = false) {
	const was = e.savePending;
	// What another page adds to its save once this doc has the edit shows
	// nowhere here either.
	for (const r of all)
		if (!r.mine && e.savesAtOpen.has(r.key) && !lacks(e, r)) e.savesAtOpen.delete(r.key);
	const pending = heldWrites.has(e.id) || all.some((r) => counts(e, r) && lacks(e, r));
	if (was && !pending && e.ready && later)
		return queueMicrotask(() => {
			if (open.get(e.id) === e) setPending(e);
		});
	e.savePending = pending;
	if (!was || pending || !e.ready) return;
	settle(e);
	syncStore(e);
}

/** One undo step over more early edits than this would take back a whole
    offline session, and the next edit would clear its redo. */
const EARLY_STEPS = 3;

/** Only a save that this page wrote all of joins the step; the doc doesn't
    take a body write or binding until settle. */
function earlyStep(e: Entry): boolean {
	if (e.early !== null) return e.early;
	const app = appEarlyEdits()?.early(e.id);
	if (app?.bound) recordError(`a session is bound to ${e.id} while a save is pending`);
	e.early = !!app && !app.bound && app.steps <= EARLY_STEPS;
	if (e.early) e.history.step(true);
	return e.early;
}

/** Call in the task that makes the doc writable; after it, the line tree's
    lines can differ from the doc's text. An edit between pieces or an ending
    session can add a node after `earlyStep` counted the nodes. */
function settle(e: Entry) {
	if (e.early) {
		const app = appEarlyEdits();
		const steps = app?.early(e.id)?.steps ?? 0;
		if (steps < 1 || steps > EARLY_STEPS) e.history.forget();
		else {
			const land = app?.land(e.id);
			if (e.history.made && land != null) e.history.mark({ land });
			e.history.step();
		}
	}
	e.early = null;
	appEarlyEdits()?.dropTree(e.id);
}

export function recheckWritable(id: string) {
	const e = open.get(id);
	if (e) setPending(e);
}

let savesSeen = -1;
onUnsyncedChange(() => {
	if (!open.size || savesSeen === savesVersion()) return;
	savesSeen = savesVersion();
	const all = readSaves();
	for (const e of open.values()) setPending(e, all, true);
});

/** No-ops on equality, so our own store-first writers don't loop through
    here. While a save is pending, the store keeps its body, which shows the
    edit the doc lacks. */
function syncStore(e: Entry) {
	if (!e.ready) return;
	const kind = e.edited ? 'edit' : 'copy';
	e.edited = false;
	const n = notes.byId(e.id);
	if (!n) return;
	const body = e.savePending ? n.body : e.content.toString();
	if (body !== n.body) {
		const apply = bodyApplier();
		if (apply) apply(e.id, body, kind);
		else notes.patchLocal(e.id, body, kind);
	}
	notes.patchMeta(
		e.id,
		{
			...titleOf(e, n, body),
			// The doc lacks a stored tag list until the server takes it.
			tags: taggedNotes().has(e.id) ? undefined : docTags(e.meta.get('tags')),
			images: docImages(e.meta)
		},
		kind
	);
}

/** No server writes a marker into an encrypted note, so there the corpus
    shows whether a title is held. */
function titleOf(e: Entry, n: Note, body: string): Pick<Partial<Note>, 'title' | 'titled'> {
	const marked = isSynced(e) && !n.shared && n.encrypted !== true;
	const held = heldTitle(e.meta, marked, e.id);
	if (held) return rowTitle(e, n, held, body);
	// The server derives the same title. Leaving the store's copy alone would
	// freeze a capture's title at its first keystroke until the next corpus fetch.
	return { title: docTitle(e.meta.get('title'), body), titled: docTitled(e.meta.get('title')) };
}

/** A held title never reaches the row: a titled row keeps its own, and any
    other is a draft under its label. Once the store has shown the held title,
    which of the two the row is comes from the server. An encrypted note's row
    comes from its devices, so it keeps what it shows. */
function rowTitle(
	e: Entry,
	n: Note,
	held: Taken,
	body: string
): Pick<Partial<Note>, 'title' | 'titled'> {
	const draft = { title: heldLabel(body, e.meta.get('title')), titled: false };
	const shown = n.titled !== false && n.title.toLowerCase() === held.title.toLowerCase();
	if (!shown) return n.titled === false ? draft : {};
	if (n.encrypted === true) return {};
	void reread(e, held);
	if (!e.before) return {};
	return e.before.titled === false ? draft : e.before;
}

function docImages(meta: Y.Map<unknown>): Record<string, string> | null {
	let images: Record<string, string> | null = null;
	for (const [name, value] of meta) {
		const digits = IMAGE_ENTRY.exec(name)?.[1];
		if (digits !== undefined && typeof value === 'string') (images ??= {})[digits] = value;
	}
	return images;
}

/** A snapshot's head is what `syncStore` would give the store for the current doc. */
function headOf(e: Entry): Head {
	const n = notes.byId(e.id);
	const body = e.content.toString();
	const given = e.meta.get('title');
	const row = { title: docTitle(given, body), titled: docTitled(given) };
	const title = n ? { title: n.title, titled: n.titled !== false, ...titleOf(e, n, body) } : row;
	return {
		title: title.title,
		titled: title.titled !== false,
		tags: docTags(e.meta.get('tags')) ?? [],
		body,
		images: docImages(e.meta) ?? {}
	};
}

function caughtUp(e: Entry) {
	e.turns = 0;
	markReady(e);
	applyPendingSaves(e);
	e.resolveSynced?.();
	e.resolveSynced = null;
	syncStore(e);
}

async function reread(e: Entry, held: Taken) {
	if (e.rereading) return;
	e.rereading = true;
	try {
		const row = await notes.fetch(e.id);
		// Skip when a title was committed since; that commit's sync rereads the row.
		if (liveTaken(e.meta)?.title === held.title)
			notes.patchMeta(e.id, { title: row.title, titled: row.titled }, 'copy');
	} catch {
		// the next refresh fetches the row
	} finally {
		e.rereading = false;
	}
}

function markReady(e: Entry) {
	if (e.ready) return;
	e.ready = true;
	e.resolveReady();
	syncStore(e);
}

function askStored(p: WebsocketProvider, token: number): void {
	const payload = encoding.createEncoder();
	encoding.writeVarUint(payload, token);
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, MESSAGE_STORED);
	encoding.writeVarUint8Array(encoder, encoding.toUint8Array(payload));
	p.ws?.send(encoding.toUint8Array(encoder));
}

function readToken(decoder: decoding.Decoder): number {
	return decoding.readVarUint(decoding.createDecoder(decoding.readVarUint8Array(decoder)));
}

/** A down socket sends the update in its next handshake instead. */
function sendUpdate(p: WebsocketProvider, update: Uint8Array): void {
	if (!p.wsconnected) return;
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, messageSync);
	syncProtocol.writeUpdate(encoder, update);
	p.ws?.send(encoding.toUint8Array(encoder));
}

/** Only a socket has peers. With the socket gone, their carets would stay
    until the awareness timed them out. */
function forgetPeers(e: Entry) {
	const peers = [...e.awareness.getStates().keys()].filter((c) => c !== e.awareness.clientID);
	removeAwarenessStates(e.awareness, peers, 'no socket');
}

/**
 * At a swap the whole doc counts as unsent, as the IndexedDB load does at an
 * open, so the doc is delivered at the server's echo.
 */
function socketTransport(e: Entry, swap: boolean): Transport {
	const provider = new WebsocketProvider(syncUrl(), e.id, e.ydoc, {
		connect: !session.required,
		awareness: e.awareness,
		params: socketParams(e.id)
	});
	const delivery = new Delivery(
		() => provider,
		(token) => askStored(provider, token)
	);
	const unsynced = new UnsyncedDoc(e.id, delivery);
	if (swap && e.ydoc.store.clients.size > 0) delivery.made();
	// y-websocket only sends another tab's edit to the server from this socket in its next
	// handshake, and that tab can close before its own frame reaches the server.
	let fromTab = false;
	let retry: ReturnType<typeof setTimeout> | null = null;
	const transport = {
		origin: provider,
		synced: false,
		connected: null as boolean | null,
		delivery,
		progress: 0,
		faults: 0,
		get live() {
			return provider.synced;
		},
		made(update: Uint8Array, origin: unknown) {
			// A connecting tab sends its whole doc; only send the part new to this doc.
			if (fromTab) sendUpdate(provider, update);
			if (origin !== provider || fromTab) delivery.made();
			if (origin !== e.idb && origin !== provider) unsynced.edited();
		},
		pause: () => provider.disconnect(),
		resume: () => provider.connect(),
		release: () => unsynced.release(),
		destroy() {
			if (retry !== null) clearTimeout(retry);
			provider.destroy();
			forgetPeers(e);
		}
	};
	provider.messageHandlers[MESSAGE_FOUND] = hearFound;
	provider.messageHandlers[MESSAGE_ANSWERED] = hearAnswered;
	provider.messageHandlers[MESSAGE_STORED] = (_reply, decoder) =>
		delivery.answered(readToken(decoder));
	provider.messageHandlers[MESSAGE_HANDS] = (_reply, decoder) => hearHands(e, decoder);
	const sync = provider.messageHandlers[messageSync]!;
	provider.messageHandlers[messageSync] = (encoder, decoder, from, emitSynced, type) => {
		transport.progress++;
		fromTab = !emitSynced;
		// Only the server's sync-step-1 lists ids the server has; another tab's lists its own.
		const copy = emitSynced ? decoding.clone(decoder) : null;
		if (copy && decoding.readVarUint(copy) === syncProtocol.messageYjsSyncStep1)
			e.hands.hold(Y.decodeStateVector(decoding.readVarUint8Array(copy)).keys());
		try {
			sync(encoder, decoder, from, emitSynced, type);
		} finally {
			fromTab = false;
		}
	};
	provider.on('sync', (synced: boolean) => {
		if (!synced) return;
		markReady(e);
		delivery.ask();
		unsynced.synced();
		// A note titled while this socket was closed sent it no push.
		void notes.lookUpLinks(e.content.toString());
		// From here held titles come from the marker alone, not the corpus, except
		// in a shared note.
		transport.synced = true;
		caughtUp(e);
	});
	provider.on('status', ({ status }: { status: string }) => {
		transport.connected = status === 'connected';
		if (!transport.connected) delivery.closed();
		if (status === 'disconnected') transport.faults++;
		recomputeOffline();
	});
	// A socket that never connected closes with no status event.
	provider.on('connection-close', (event: CloseEvent | null) => {
		// A capture can mint its id again after a refresh forgot it as empty.
		provider.params = socketParams(e.id);
		transport.connected = false;
		transport.faults++;
		recomputeOffline();
		if (event?.code !== CLOSE_GRAMMAR) return;
		// The refused socket had opened, which resets y-websocket's backoff, so
		// its own retry would come within 100 ms, without end.
		provider.shouldConnect = false;
		serverAhead();
		if (retry !== null) clearTimeout(retry);
		retry = setTimeout(() => {
			retry = null;
			if (e.transport === transport && !session.required) provider.connect();
		}, REFUSED_RETRY_MS);
	});
	return transport;
}

function createEntry(id: string): Entry {
	const ydoc = new Y.Doc();
	const kind = wanted(id);
	// Before the doc changes, while no socket has sent this id.
	if (kind !== 'socket') ydoc.clientID = clientId();
	const minted = isMinted(id);
	let resolveReady!: () => void;
	const whenReady = new Promise<void>((resolve) => (resolveReady = resolve));
	let resolveSynced!: () => void;
	const whenSynced = new Promise<void>((resolve) => (resolveSynced = resolve));
	const e: Entry = {
		id,
		ydoc,
		content: ydoc.getText(CONTENT),
		meta: ydoc.getMap(META),
		history: new NoteHistory(ydoc.getText(CONTENT)),
		awareness: new Awareness(ydoc),
		kind,
		transport: null,
		idb: new IndexeddbPersistence(dbName(id), ydoc),
		ready: false,
		whenReady,
		resolveReady,
		whenSynced,
		resolveSynced,
		before: null,
		rereading: false,
		syncTimer: null,
		edited: false,
		marked: null,
		kept: 0,
		turns: 0,
		refs: 0,
		dropped: false,
		discarded: false,
		linger: null,
		savesAtOpen: new Set(),
		applied: new Set(),
		savePending: false,
		early: null,
		hands: handMaps.get(id) ?? new HandMap()
	};
	handMaps.set(id, e.hands);
	const all = readSaves();
	for (const r of all) if (r.save.note === id) e.savesAtOpen.add(r.key);
	setPending(e, all);
	// The server stamps its own copy over this one. Only another tab of this
	// browser, over BroadcastChannel, reads it unstamped.
	e.awareness.setLocalStateField('user', selfUser());
	watchInk(e.content, e.awareness, () => e.transport?.live === true);
	start(e, kind, false);
	void e.idb.whenSynced.then(() => {
		// A doc with any CRDT state came from IndexedDB and is a valid merge base. A
		// minted doc has nothing on the server to duplicate, and capture must never
		// wait on a socket.
		if (minted || e.ydoc.store.clients.size > 0) markReady(e);
	});
	ydoc.on('update', (update: Uint8Array, origin: unknown) => {
		const transport = e.transport;
		const remote = transport !== null && origin === transport.origin;
		transport?.made(update, origin);
		if (origin !== e.idb && !remote) {
			if (origin !== FIELD) e.edited = true;
			if (!transport) keepUnsent(e);
		}
		e.syncTimer ??= setTimeout(() => {
			e.syncTimer = null;
			syncStore(e);
		}, SYNC_COALESCE_MS);
		// A peer's edit reaches the store before the next key or click; an edit
		// built from a store without it can drop or misplace it.
		if (remote) queueMicrotask(() => flush(e));
	});
	// A typed `]` may close a link, whose owner's ink is looked up once the
	// store has the body, so that flush skips the coalesce. A microtask, as the
	// update can arrive inside an editor's dispatch.
	e.content.observe((ev, txn) => {
		if (txn.origin === e.idb || txn.origin === e.transport?.origin) return;
		// Typing can add a line that refers to an image the note doesn't have
		// yet. A save's write lists those images itself.
		const save = txn.origin instanceof SaveWrite ? txn.origin.names : null;
		const names = save ?? linesPut(txn, e.content);
		if (names.length > 0) linesTyped(e.id, names);
		if (!ev.delta.some((op) => typeof op.insert === 'string' && op.insert.includes(']'))) return;
		queueMicrotask(() => flush(e));
	});
	return e;
}

/** For an id that this client minted and the server hasn't confirmed, the
    socket must pass `create`, or the server replies 404 forever. A socket of
    an id that isn't minted must not pass it. */
function socketParams(id: string): Record<string, string> {
	if (!isMinted(id)) return { grammar: GRAMMAR };
	return { grammar: GRAMMAR, create: '1', ...(mintedPrivate(id) && { private: '1' }) };
}

const SYNC_COALESCE_MS = 80;

function flush(e: Entry) {
	if (e.syncTimer === null) return;
	clearTimeout(e.syncTimer);
	e.syncTimer = null;
	syncStore(e);
}

export function flushStore(id: string) {
	const e = open.get(id);
	if (e) flush(e);
}

/** Who wrote under `client` in an open note's doc, or null until the server
    reports it. The server doesn't report the client ids of an encrypted
    note, which only its owner writes. */
export function handOf(id: string, client: number): Hand | null {
	const e = open.get(id);
	const n = notes.byId(id);
	if (e && n?.encrypted === true) return { kind: 'owner' };
	return e ? e.hands.of(client, e.ydoc, n ? (n.owner ?? notes.me) : null) : null;
}

/** The doc's IndexedDB copy outlives its teardown. */
export function acquireDoc(id: string): NoteDoc {
	let e = open.get(id);
	if (!e) {
		e = createEntry(id);
		open.set(id, e);
		recomputeOffline();
	}
	const reheld = e.linger !== null;
	if (e.linger !== null) {
		clearTimeout(e.linger);
		e.linger = null;
		// release() nulled the local state, and setLocalStateField does nothing on null
		e.awareness.setLocalState({ user: selfUser() });
	}
	const entry = e;
	entry.refs++;
	if (reheld) recomputeOffline();
	let released = false;
	return {
		content: entry.content,
		meta: entry.meta,
		awareness: entry.awareness,
		history: entry.history,
		whenReady: entry.whenReady,
		whenSynced: entry.whenSynced,
		get ready() {
			return entry.ready;
		},
		get writable() {
			return entry.ready && !entry.savePending;
		},
		release() {
			if (released) return;
			released = true;
			if (--entry.refs > 0) return;
			const steps = entry.history.canUndo || entry.history.canRedo;
			if (entry.dropped || entry.discarded || !steps) return teardown(entry);
			entry.awareness.setLocalState(null);
			entry.linger = setTimeout(() => teardown(entry), LINGER_MS);
			recomputeOffline();
		}
	};
}

/** For an id that this page just minted. The title is in the doc before the
    doc is ready, or the row would show the label of an empty doc. */
export function mintedDoc(id: string, title: string): NoteDoc {
	const fresh = !open.has(id);
	const doc = acquireDoc(id);
	const e = open.get(id);
	if (fresh && e && title !== '') e.ydoc.transact(() => e.meta.set('title', title), LOCAL);
	return doc;
}

const LINGER_MS = 600_000;

export interface OutboxDoc {
	/** Resolves when the doc's copy in IndexedDB has loaded. */
	readonly loaded: Promise<void>;
	/** Loads what other tabs stored in the doc's database. Call it after `loaded`. */
	loadTabs(): Promise<void>;
	/** The entry's transport now. A step that began on one should compare it
	    with this. */
	transport(): Transport | null;
	onLog(): boolean;
	/** A socket is connected and has synced. A log transport has finished a
	    resync since it started, and since the device could last send again. */
	synced(): boolean;
	/** The transport posts nothing more in this page load. */
	silent(): boolean;
	/** Rises with each reply to a request of the transport, and with each sync
	    message of a socket. A rise during a wait means something is on its way. */
	progress(): number;
	/** Rises each time the transport stops trying for now. A rise during a wait
	    means nothing is on its way. */
	faults(): number;
	/** True when the server has all that the log transport's queue had at the
	    call. False when the transport stopped, started its log again, or posts
	    nothing more in this page load. */
	whenSent(): Promise<boolean>;
	text(): string;
	/** Each image entry of the doc whose value is a string, by the digits of
	    its name. */
	images(): Record<string, string>;
	/** Writes an image entry if the entry is on the transport `on`, else
	    returns false and writes nothing. */
	writeField(on: Transport, name: string, value: string): boolean;
	release(): void;
}

export function outboxDoc(id: string): OutboxDoc {
	const doc = acquireDoc(id);
	const e = open.get(id);
	if (!e) throw new Error(`no entry for note ${id}`);
	const transport = () => (open.get(id) === e ? e.transport : null);
	return {
		loaded: e.idb.whenSynced.then(() => undefined),
		loadTabs: () => fetchUpdates(e.idb).then(() => undefined),
		transport,
		onLog: () => transport() instanceof LogTransport,
		synced() {
			const t = transport();
			if (t instanceof LogTransport) return t.resynced;
			return t !== null && t.connected === true && t.live;
		},
		silent() {
			const t = transport();
			return t instanceof LogTransport && t.silent;
		},
		progress: () => transport()?.progress ?? 0,
		faults: () => transport()?.faults ?? 0,
		whenSent() {
			const t = transport();
			return t instanceof LogTransport ? t.whenSent() : Promise.resolve(false);
		},
		text: () => e.content.toString(),
		images: () => docImages(e.meta) ?? {},
		writeField(on, name, value) {
			if (transport() !== on) return false;
			e.ydoc.transact(() => e.meta.set(name, value), FIELD);
			return true;
		},
		release: () => doc.release()
	};
}

function teardown(e: Entry) {
	if (e.linger !== null) clearTimeout(e.linger);
	e.linger = null;
	open.delete(e.id);
	flush(e);
	e.transport?.destroy();
	e.transport = null;
	void e.idb.destroy().then(() => {
		if (e.dropped) clearDb(e.id);
	});
	e.ydoc.destroy();
	recomputeOffline();
}

/** settled() also asks the server for an echo, so call it on every doc;
    every() would stop at the first unsettled one. A doc with no transport is
    in the list of unsent docs while it has typing to send. */
export function delivered(): boolean {
	const held = [...open.values()].filter((e) => e.refs > 0);
	return held.filter((e) => e.transport?.delivery.settled() === false).length === 0;
}

/** An open connection blocks deleting its IndexedDB database, so this
    closes every doc's connection first. */
export async function closeAll(): Promise<void> {
	ended = false;
	const all = [...open.values()];
	open.clear();
	for (const e of all) if (e.linger !== null) clearTimeout(e.linger);
	for (const e of all) {
		if (e.syncTimer !== null) clearTimeout(e.syncTimer);
		e.transport?.destroy();
		e.transport = null;
		e.ydoc.destroy();
	}
	await Promise.all(all.map((e) => e.idb.destroy()));
}

/** For a doc whose writing is being thrown away. Its pending settle check
    must not mark the id unsynced again, whoever still has the doc. */
export function discardDoc(id: string): void {
	const e = open.get(id);
	if (!e) return;
	e.transport?.release();
	e.discarded = true;
	if (e.refs === 0) teardown(e);
}

/** For a deleted note. A doc that a pane still has open would write its
    IndexedDB copy back, so the copy is deleted at the last release instead. */
export function dropDoc(id: string): void {
	const e = open.get(id);
	// set before discardDoc, whose teardown of a lingering doc reads `dropped`
	if (e) e.dropped = true;
	// `listed(id)` is read now, since the id leaves the list of encrypted notes
	// when the database is gone.
	dropWrites.set(id, noteDropped(id, listed(id)));
	discardDoc(id);
	if (!e) clearDb(id);
}

/** Whether the image outbox took the delete of each note. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, never rendered
const dropWrites = new Map<string, Promise<boolean>>();

const dbName = (id: string) => `ashtwin:note:${id}`;

async function has(idb: IndexeddbPersistence, ydoc: Y.Doc) {
	await idb.whenSynced;
	return { mark: await readMark(idb), empty: ydoc.store.clients.size === 0 };
}

/**
 * A bare `indexedDB.open` of a missing database would make one with no
 * stores, and y-indexeddb then wouldn't keep a copy of the doc.
 */
async function inDb<T>(id: string, f: (idb: IndexeddbPersistence, ydoc: Y.Doc) => Promise<T>) {
	const e = open.get(id);
	if (e) return f(e.idb, e.ydoc);
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(dbName(id), ydoc);
	try {
		return await f(idb, ydoc);
	} finally {
		await idb.destroy();
		ydoc.destroy();
	}
}

export function docHas(id: string): Promise<{ mark: number | null; empty: boolean }> {
	return inDb(id, has);
}

export interface GoneDoc {
	body: string;
	about: string;
	/** The same id at each call and in each tab. */
	draft: string;
	/** The text of this doc that the draft has from its last keep. */
	kept?: string;
}

const KEPT = 'kept';

/** A typed title is the first line of the text, because a draft has no title
    of its own. */
export function goneDoc(id: string): Promise<GoneDoc | null> {
	return inDb(id, async (idb, ydoc) => {
		await idb.whenSynced;
		const kept = await keptOf(idb);
		// This page's copy can lack another tab's typing, which IndexedDB has.
		await fetchUpdates(idb);
		const content = ydoc.getText(CONTENT).toString();
		const given = ydoc.getMap(META).get('title');
		const typed = docTitled(given) && given !== deriveTitle(content);
		const body = typed ? `${given}\n${content}` : content;
		if (body.trim() === '') return null;
		return { body, about: docTitle(given, content), ...kept };
	});
}

/** IndexedDB is user-writable. */
function readKept(value: unknown): Pick<GoneDoc, 'draft' | 'kept'> | null {
	let kept: unknown;
	try {
		kept = typeof value === 'string' ? JSON.parse(value) : null;
	} catch {
		return null;
	}
	const { draft, text } = (kept ?? {}) as Record<string, unknown>;
	if (typeof draft !== 'string' || mintedAt(draft) === null) return null;
	return typeof text === 'string' ? { draft, kept: text } : { draft };
}

/** One transaction reads and writes, so two tabs get the same draft. */
async function keptOf(idb: IndexeddbPersistence): Promise<Pick<GoneDoc, 'draft' | 'kept'>> {
	const db = await idb._db;
	return new Promise((resolve, reject) => {
		const txn = db.transaction('custom', 'readwrite');
		const store = txn.objectStore('custom');
		const was = store.get(KEPT);
		let got: Pick<GoneDoc, 'draft' | 'kept'> = { draft: '' };
		was.onsuccess = () => {
			const rec = readKept(was.result);
			// A draft that has text of this doc and is neither minted nor in the store
			// was deleted. No keep creates it again, and a new draft only gets the text
			// added since the last keep.
			const live =
				rec?.kept === undefined || isMinted(rec.draft) || notes.byId(rec.draft) !== undefined;
			got = rec && live ? rec : { ...rec, draft: newNoteId() };
			if (got !== rec) store.put(JSON.stringify({ draft: got.draft, text: got.kept }), KEPT);
		};
		txn.oncomplete = () => resolve(got);
		txn.onabort = () => reject(txn.error ?? new Error('the draft was not stored'));
	});
}

export function keptAs(id: string, draft: string, text: string): Promise<void> {
	return inDb(id, async (idb) => {
		await idb.set(KEPT, JSON.stringify({ draft, text }));
	});
}

/** y-indexeddb's clearData drops this promise unhandled. The id only
    leaves the list of encrypted notes when the database is gone; until then
    another tab can have the doc open, with the note's text in it. */
function clearDb(id: string): void {
	const wrote = dropWrites.get(id) ?? Promise.resolve(true);
	dropWrites.delete(id);
	void wrote.then((took) => {
		// With that write refused, the database and the id stay, as for a note
		// that was deleted on another device.
		if (!took) return;
		clearDocument(dbName(id)).then(() => unlist(id), dropRejection('sign-out still clears it'));
	});
}

const EMPTY_TRIES = 3;

/**
 * Deletes an encrypted note that's empty, which only a device can check. The
 * server only deletes while the log's last seq is the one this device pulled,
 * so another device's typing isn't deleted unread. False when the note stays.
 */
export async function emptyAt(id: string): Promise<boolean> {
	if (!open.has(id)) return false;
	// The pane that closes releases its handle while the requests run.
	const doc = acquireDoc(id);
	try {
		for (let tries = 0; tries < EMPTY_TRIES; tries++) {
			const log = logOf(open.get(id));
			// With a hole, another device may read what this one can't.
			if (!log || !(await log.pulled()) || log.hole || !docEmpty(id)) return false;
			try {
				await deleteAt(id, log.cursor);
				return true;
			} catch (err) {
				const status = err instanceof ApiError ? err.status : null;
				if (status === 404) return true;
				if (status !== 409) return false;
			}
		}
		return false;
	} finally {
		doc.release();
	}
}

export function logState(id: string): Promise<Uint8Array> {
	return stateOfLog(id, liveLog, liveKeys);
}

const stale: string[] = [];
let repairs: Promise<void> | null = null;
/** The row's seq at each repair that stored a snapshot or can't store one.
    For one that can't, the doc's database also has the seq for the next page
    load, and reading it there opens the doc. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, never rendered
const repaired = new Map<string, number>();

const idle = (): Promise<void> =>
	new Promise((resolve) => {
		if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve());
		else setTimeout(resolve, 200);
	});

/**
 * Uploads a snapshot for each note whose row has a head that lacks typing
 * that the log has. One note at a time, while the page is idle, because a
 * repair opens the note's doc and pulls its log.
 */
export function repairHeads(ids: string[]): void {
	for (const id of ids) if (!stale.includes(id)) stale.push(id);
	repairs ??= repairAll().finally(() => (repairs = null));
}

async function repairAll(): Promise<void> {
	for (let id = stale.shift(); id !== undefined; id = stale.shift()) {
		await idle();
		await repair(id).catch(dropRejection('the next listing repairs the head again'));
	}
}

async function repair(id: string): Promise<void> {
	const row = notes.byId(id);
	const seq = row?.encrypted === true && row.refused === undefined ? row.seq : undefined;
	if (typeof seq !== 'number' || row?.head_seq === undefined || seq <= row.head_seq) return;
	// A device that can't send uploads no snapshot.
	if (repaired.get(id) === seq || !(await liveKeys.current())) return;
	const doc = acquireDoc(id);
	repairing = id;
	try {
		if (await logOf(open.get(id))?.repair(seq)) repaired.set(id, seq);
	} finally {
		repairing = null;
		doc.release();
	}
}

/** Must match the emptiness test in the server's `delete_if_empty`. */
export function docEmpty(id: string): boolean {
	const e = writableDoc(id);
	if (!e) return false;
	const title = e.meta.get('title');
	const titled = typeof title === 'string' && cleanTitle(title).title.trim() !== '';
	return !titled && !e.content.toString().trim() && !docTags(e.meta.get('tags'))?.length;
}

/** Any CRDT state but `meta.typing` means the server may have a row. */
export function docWritten(id: string): boolean {
	const clients = open.get(id)?.ydoc.store.clients.values() ?? [];
	return [...clients].some((structs) =>
		structs.some((s) => !(s instanceof Y.Item && s.parentSub === 'typing'))
	);
}

export function docSynced(id: string): boolean {
	return open.get(id)?.ready ?? false;
}

/**
 * Null until a transport has synced, because the updates refer to the
 * server's items and a doc loaded from IndexedDB alone can lack them. Null
 * also while the doc lacks an item that the updates build on. Only set `own`
 * when this page wrote all of the save.
 */
export function applyUpdates(id: string, updates: Uint8Array[], save: SaveEdit): number | null {
	const e = open.get(id);
	const transport = e?.transport;
	if (!e || !transport?.synced || !apply(e, updates, save)) return null;
	return transport.delivery.mark;
}

/** A socket gets each update unasked, so only a log transport pulls. */
export async function pullDoc(id: string): Promise<void> {
	await logOf(open.get(id))?.pulled();
}

/** For updates built on this doc's state, which don't require a socket. */
export function applyLocal(id: string, updates: Uint8Array[], save: SaveEdit): boolean {
	const e = readyDoc(id);
	return e !== undefined && apply(e, updates, save);
}

/** Whether the doc has every item that the updates add or delete. A delete
    that the doc hasn't applied doesn't make this false. */
export function docContains(id: string, updates: Uint8Array[]): boolean {
	const e = readyDoc(id);
	try {
		return e !== undefined && updates.every((u) => integrated(e.ydoc, Y.decodeUpdate(u)));
	} catch {
		return false;
	}
}

/** False when the doc lacks an item that the updates build on. The doc then
    takes none of them; a pull would apply them under the transport's origin,
    and no transport sends an update of its own origin. */
function apply(e: Entry, updates: Uint8Array[], save: SaveEdit): boolean {
	const keys = updates.map(encodeUpdate);
	const took = keys.every((k) => e.applied.has(k)) || merge(e, updates, save);
	if (took) for (const k of keys) e.applied.add(k);
	setPending(e);
	return took;
}

/**
 * Decoded first, so an observer's error doesn't become a `BrokenUpdate`. The
 * origin of the first apply sets whether the history has the edit. The doc
 * gets one update, the difference between a copy with the save and the doc,
 * since a save can have text that was typed and deleted again, and a doc on a
 * socket sends each update that it gets.
 */
function merge(e: Entry, updates: Uint8Array[], save: SaveEdit): boolean {
	const copy = new Y.Doc();
	try {
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(e.ydoc));
		const decoded = updates.map((update) => {
			try {
				return Y.decodeUpdate(update);
			} catch (err) {
				throw new BrokenUpdate(String(err));
			}
		});
		for (const update of updates) Y.applyUpdate(copy, update);
		if (!decoded.every((d) => integrated(copy, d))) return false;
		const tracked = save.own && e.savePending && earlyStep(e);
		const origin = tracked ? new TrackedSaveWrite(save.names) : new SaveWrite(save.names);
		Y.applyUpdate(e.ydoc, Y.encodeStateAsUpdate(copy, Y.encodeStateVector(e.ydoc)), origin);
		return true;
	} finally {
		copy.destroy();
	}
}

/** Pending structs that aren't in the update don't make this false. */
function integrated(doc: Y.Doc, { structs, ds }: ReturnType<typeof Y.decodeUpdate>): boolean {
	const has = (client: number, end: number) => Y.getState(doc.store, client) >= end;
	return (
		structs.every((s) => s instanceof Y.Skip || has(s.id.client, s.id.clock + s.length)) &&
		[...ds.clients].every(([client, items]) => items.every((d) => has(client, d.clock + d.len)))
	);
}

/** Applying an update twice changes nothing, so this doesn't take a lock. */
function applyPendingSaves(e: Entry) {
	for (const r of readSaves()) {
		if (!counts(e, r) || !r.save.updates.length) continue;
		try {
			apply(e, r.save.updates.map(decodeUpdate), saveEdit(r.save, r.own));
		} catch {
			// The save stays pending, and the queue keeps its body as a draft.
		}
	}
}

export function localState(id: string): Uint8Array | null {
	const e = readyDoc(id);
	return e ? Y.encodeStateAsUpdate(e.ydoc) : null;
}

/** A doc whose transport delivered all of it only has items that the server
    stored, so an edit built on it doesn't require a pull. `updates` are
    the save's earlier edits; the doc must have each, or the edit would undo
    them. */
export function syncedState(id: string, updates: readonly string[]): Uint8Array | null {
	const e = open.get(id);
	const built = e?.transport?.delivery.done === true && updates.every((u) => e.applied.has(u));
	return built ? Y.encodeStateAsUpdate(e.ydoc) : null;
}

/**
 * The edit from `from` to `body`, as one update on the doc that `state` and
 * then `updates` build. When the doc's text isn't `from`, the edit is moved
 * onto that text rather than diffed against `body`. For an encrypted note the
 * edit has a client id that the server can't guess, as all of the note's
 * typing does.
 */
export function offlineEdit(
	state: Uint8Array,
	updates: Uint8Array[],
	from: string,
	body: string,
	encrypted = false
): Uint8Array | null {
	const doc = new Y.Doc();
	if (encrypted) doc.clientID = clientId();
	Y.applyUpdate(doc, state);
	try {
		for (const update of updates) Y.applyUpdate(doc, update);
	} catch (err) {
		throw new BrokenUpdate(String(err));
	}
	const text = doc.getText(CONTENT);
	const edits = editsOnto(text.toString(), body, from);
	let made: Uint8Array | null = null;
	doc.on('update', (update: Uint8Array) => (made = update));
	doc.transact(() => applyEdits(text, edits));
	doc.destroy();
	return made;
}

export function docSettled(id: string, through: number): boolean {
	return open.get(id)?.transport?.delivery.settled(through) === true;
}

function readyDoc(id: string): Entry | undefined {
	const e = open.get(id);
	return e?.ready ? e : undefined;
}

/** A save's edit only reaches a doc through `apply`; a body write copied
    from a store that shows it would write it a second time. */
function writableDoc(id: string): Entry | undefined {
	const e = readyDoc(id);
	return e?.savePending ? undefined : e;
}

/**
 * The store can lag the doc by a peer's typing, which a diff of the doc
 * against `body` would erase. With no `from`, the doc's text becomes `body`,
 * whatever a peer wrote. Returns false when the doc isn't writable, and the
 * caller must then extend a save. With `save`, the write is a stored save's
 * write into a draft, and `save` lists the images that its lines refer to.
 */
export function spliceBody(
	id: string,
	body: string,
	from?: string,
	tracked = false,
	save?: readonly string[]
): boolean {
	const e = writableDoc(id);
	if (!e) return false;
	const current = e.content.toString();
	if (current === body) return true;
	const edits = editsOnto(current, body, from);
	const origin = save ? new SaveWrite(save) : tracked ? EDIT : LOCAL;
	if (edits.length) e.ydoc.transact(() => applyEdits(e.content, edits), origin);
	return true;
}

/** Every splice that `write` makes reaches each peer as one update, so the
    peer's store flushes once. A `tracked` write is a user's edit, which the
    note's history keeps; splices nested in `write` take this transaction's
    origin. */
export function asOneUpdate<T>(id: string, write: () => T, tracked = false): T {
	const e = writableDoc(id);
	return e ? e.ydoc.transact(write, tracked ? EDIT : LOCAL) : write();
}

export function noteHistory(id: string): NoteHistory | null {
	const e = writableDoc(id);
	return e && !e.dropped && !e.discarded ? e.history : null;
}

/**
 * The server mirrors the tag list into `notes.tags` for a note that isn't
 * encrypted. One map value, so concurrent tag edits converge last-write-wins
 * per note.
 */
export function writeTags(id: string, tags: string[]): boolean {
	const e = readyDoc(id);
	if (!e) return false;
	const cur = e.meta.get('tags');
	if (Array.isArray(cur) && tagsEqual(cur, tags)) return true;
	e.ydoc.transact(() => e.meta.set('tags', [...tags]), LOCAL);
	return true;
}

/** Notes with a title half typed on this device. `meta.typing` reaches every
    peer, and only the device typing it may reopen or commit it. Kept across a
    crash, so the next open of the note can reopen the title. localStorage is
    user-writable. */
const TYPED_HERE = 'ashtwin:typing';

function typedHere(): Set<string> {
	let saved: unknown;
	try {
		saved = JSON.parse(localStorage.getItem(TYPED_HERE) || '[]');
	} catch {
		saved = [];
	}
	return new Set(Array.isArray(saved) ? saved.filter((v) => typeof v === 'string') : []);
}

function markTypedHere(id: string, here: boolean) {
	const ids = typedHere();
	if (ids.has(id) === here) return;
	if (here) ids.add(id);
	else ids.delete(id);
	try {
		localStorage.setItem(TYPED_HERE, JSON.stringify([...ids]));
	} catch {
		// Storage blocked: a crash's half-typed title stays in the doc, unopened.
	}
}

/** The title this device was typing into a note and never committed. */
export function typingHere(id: string): string | null {
	const typing = readyDoc(id)?.meta.get('typing');
	return typeof typing === 'string' && typedHere().has(id) ? typing : null;
}

/**
 * The server never mirrors `meta.typing` into the row, so the row's title
 * never passes through a prefix of the title being typed.
 */
export function writeTyping(id: string, given: string): boolean {
	const e = readyDoc(id);
	if (!e) return false;
	markTypedHere(id, true);
	if (e.meta.get('typing') !== given) e.ydoc.transact(() => e.meta.set('typing', given), LOCAL);
	return true;
}

/**
 * For a note that isn't encrypted, the server mirrors `meta.title` into
 * `notes.title`. One transaction, so no state has both `typing` and the
 * committed title. A title `barredBy` its note stays typed.
 */
export function commitTitle(id: string): boolean {
	const e = readyDoc(id);
	if (!e) return false;
	const typing = e.meta.get('typing');
	const n = notes.byId(id);
	// A closing pane commits without its title field's `bars` check, so the
	// field's check alone isn't enough.
	if (typeof typing === 'string' && barredBy(n, cleanTitle(typing).title)) return true;
	markTypedHere(id, false);
	if (typeof typing !== 'string') return true;
	// Cleaned again so no caller can write a title the server would refuse.
	const title = cleanTitle(typing).title.trim();
	e.before = n ? { title: n.title, titled: n.titled } : null;
	// A blank string would be a title that renders as an unlabeled spine and
	// resolves no link.
	e.ydoc.transact(() => {
		if (title === '') e.meta.delete('title');
		else e.meta.set('title', title);
		e.meta.delete('typing');
	}, LOCAL);
	return true;
}

/**
 * `keep` is the row's title, which the doc sets again; with null the note
 * becomes a draft.
 */
export function linkInstead(id: string, title: string, keep: string | null): boolean {
	const e = readyDoc(id);
	if (!e) return false;
	markTypedHere(id, false);
	const body = e.content.toString();
	e.ydoc.transact(() => {
		if (keep === null) e.meta.delete('title');
		else e.meta.set('title', keep);
		e.meta.delete('typing');
		e.content.insert(e.content.length, linkLine(body, title));
	}, LOCAL);
	return true;
}
