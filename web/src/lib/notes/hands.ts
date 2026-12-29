// Who wrote each client id of an open note, from the server only. This
// browser's storage can include a signed-out user's copies and others' text.

import * as decoding from 'lib0/decoding';
import type * as Y from 'yjs';

/** A `note_clients` row from a `hands` frame, `at` in Unix seconds. */
export interface HandRow {
	client: number;
	user: string;
	at: number;
}

export type Hand =
	{ kind: 'guest'; user: string; at: number } | { kind: 'owner' } | { kind: 'viewer' };

/** `decoder` must be positioned after the frame's message type. */
export function readHands(decoder: decoding.Decoder): HandRow[] {
	const payload = decoding.createDecoder(decoding.readVarUint8Array(decoder));
	const rows: HandRow[] = [];
	for (let users = decoding.readVarUint(payload); users > 0; users--) {
		const user = decoding.readVarString(payload);
		for (let ids = decoding.readVarUint(payload); ids > 0; ids--) {
			const client = decoding.readVarUint(payload);
			rows.push({ client, user, at: decoding.readVarUint(payload) });
		}
	}
	return rows;
}

/** Only grows. The server only drops an id when it's restored from a backup. */
export class HandMap {
	readonly #held = new Set<number>();
	/** Has the owner's rows too; a frame can arrive before the owner is known. */
	readonly #rows = new Map<number, { user: string; at: number }>();

	/** The ids in a state vector the server sent. */
	hold(ids: Iterable<number>): void {
		for (const id of ids) this.#held.add(id);
	}

	hear(rows: HandRow[]): Set<string> {
		for (const { client, user, at } of rows)
			if (!this.#rows.has(client)) this.#rows.set(client, { user, at });
		return new Set(rows.map((row) => row.user));
	}

	/** Null for an id the server hasn't sent yet. Reads `ydoc.clientID` on
	    each call, since Yjs changes it when a remote update contains it. */
	of(client: number, ydoc: Y.Doc, owner: string | null): Hand | null {
		const row = this.#rows.get(client);
		if (row && row.user !== owner) return { kind: 'guest', ...row };
		if (row || this.#held.has(client)) return { kind: 'owner' };
		if (client === ydoc.clientID) return { kind: 'viewer' };
		return null;
	}
}
