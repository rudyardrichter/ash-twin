// A note's doc syncs through a socket, or through the log of an encrypted note.

import * as Y from 'yjs';

import type { Delivery } from './unsynced';

export interface Transport {
	/** The transaction origin of each update that the transport applies. */
	readonly origin: unknown;
	/** The first sync since this transport started is done. */
	readonly synced: boolean;
	/** Whether the server is reachable. Null until the first attempt succeeds or fails. */
	readonly connected: boolean | null;
	/** False while a sync catches the doc up, and always for a log transport.
	    Text that arrives while it's false doesn't get ink. */
	readonly live: boolean;
	/** Tracks whether the server has stored what the doc made. */
	readonly delivery: Delivery;
	/** Raised by each response to a log transport's request, and by each sync
	    message of a socket. */
	readonly progress: number;
	/** Raised each time the transport stops sending for now: a request failed,
	    a socket closed, sign-in is required, or the device can't send. A wait
	    on the transport should end then, since nothing is on its way. */
	readonly faults: number;
	/** Call for each update of the doc, in the task that made it. */
	made(update: Uint8Array, origin: unknown): void;
	/** Call while sign-in is required. The transport sends nothing until `resume`. */
	pause(): void;
	resume(): void;
	/** For writing that is thrown away; nothing puts the id back in the list of
	    unsent docs. */
	release(): void;
	destroy(): void;
}

/** The transaction origin of an image field's write. The transport sends it
    like typing, but a push of it alone has no `edit` and doesn't change the
    row's `updated_at`. */
export const FIELD = 'ashtwin-field';

/** The transaction origin of a stored save's write into the doc, which counts
    as the person's typing. `names` are the image lines the save added: in its
    `body` and not in its `base`. */
export class SaveWrite {
	constructor(readonly names: readonly string[]) {}
}

/** A save's write that the note's history keeps as an edit of this page. */
export class TrackedSaveWrite extends SaveWrite {}

/**
 * A client id the server can't guess: 53 random bits, from 2^32 up. A state
 * that an encrypter merges into a doc deletes by client id, and the server
 * has each id a socket sent and could enumerate every 32-bit id.
 */
export function clientId(): number {
	const words = new Uint32Array(2);
	do crypto.getRandomValues(words);
	while ((words[0]! & 0x1fffff) === 0);
	return (words[0]! & 0x1fffff) * 2 ** 32 + words[1]!;
}

/**
 * Call before a doc gets a socket. A socket's handshake sends whatever the
 * server reports missing, which for a malicious server is everything. After
 * this the doc's state has no deleted text and no update it couldn't apply.
 * Clear each undo history of the doc in the same task; its steps refer to the
 * items this collected.
 */
export function scrub(doc: Y.Doc): void {
	const { store } = doc;
	// An undo manager sets `keep` on the items it could restore, and one
	// destroyed without a clear leaves it set.
	for (const structs of store.clients.values())
		for (const struct of structs)
			if (struct instanceof Y.Item && struct.deleted) struct.keep = false;
	Y.tryGc(Y.createDeleteSetFromStructStore(store), store, doc.gcFilter);
	store.pendingStructs = null;
	store.pendingDs = null;
}

/** Whether `doc` has a struct that `log` lacks, or a different delete set. A
    state vector only counts what a doc could apply, so a hole doesn't make a
    doc ahead. */
export function ahead(doc: Y.Doc, log: Y.Doc): boolean {
	for (const client of doc.store.clients.keys())
		if (Y.getState(doc.store, client) > Y.getState(log.store, client)) return true;
	return !Y.equalDeleteSets(
		Y.createDeleteSetFromStructStore(doc.store),
		Y.createDeleteSetFromStructStore(log.store)
	);
}
