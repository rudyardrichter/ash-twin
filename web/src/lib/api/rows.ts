import { recordError } from '$lib/report/errors';
import { reaches } from '$lib/blobs/items';
import { decrypt, headKey } from '$lib/keys/aead';
import {
	ecdsaKey,
	encodeEndSigned,
	hex,
	LABEL,
	parseEndProof,
	parts,
	text,
	unb64u,
	verify
} from '$lib/keys/encode';
import { ENCRYPTION } from '$lib/keys/state.svelte';
import { chain, type Keychain } from '$lib/keys/sync';
import { docHas } from '$lib/notes/docs-chunk';
import { enlist, listed, unlist } from '$lib/notes/listed';
import { saves } from '$lib/notes/saves';
import type { Ended, Listing, Note, Refusal } from '$lib/notes/types';
import { storedMark } from '$lib/notes/unsynced';

import { unbase64 } from './base64';
import type { WireNote } from './client';

type Head = Pick<Note, 'title' | 'titled' | 'tags' | 'body' | 'images'>;

const decoder = new TextDecoder();
const FORMAT = 0x01;

function keyIdAt(head: string): string | null {
	const start = unbase64(head.slice(0, 12));
	return start?.length === 9 && start[0] === FORMAT ? hex(start.subarray(1)) : null;
}

const heads = new WeakMap<Keychain, Map<string, Promise<CryptoKey>>>();

/** One derivation for each user key, so a listing costs one AES-GCM call per row. */
function headKeyOf(c: Keychain, id: string): Promise<CryptoKey> | null {
	const userKey = c.keyFor(id);
	if (!userKey) return null;
	const made = heads.get(c) ?? new Map<string, Promise<CryptoKey>>();
	heads.set(c, made);
	const key = made.get(id) ?? headKey(userKey);
	made.set(id, key);
	return key;
}

const strings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((s) => typeof s === 'string');

function parseHead(plain: Uint8Array): Head | null {
	let v: unknown;
	try {
		v = JSON.parse(decoder.decode(plain));
	} catch {
		return null;
	}
	if (typeof v !== 'object' || v === null) return null;
	const { title, titled, tags, body, images } = v as Record<string, unknown>;
	const fields = images === undefined ? {} : images;
	const formed =
		typeof title === 'string' &&
		typeof titled === 'boolean' &&
		strings(tags) &&
		typeof body === 'string' &&
		typeof fields === 'object' &&
		fields !== null &&
		strings(Object.values(fields));
	if (!formed) return null;
	const head: Head = { title, titled, tags, body };
	if (Object.keys(fields).length > 0) head.images = fields as Record<string, string>;
	return head;
}

/** The server only stores a snapshot at its `through` plus one, so the row's
    `head_seq` gives the head's `through`. */
async function decrypted(row: WireNote, c: Keychain): Promise<Note | null> {
	const { head, ...rest } = row;
	const id = head === undefined ? null : keyIdAt(head);
	const key = id === null ? null : headKeyOf(c, id);
	const bytes = head === undefined ? null : unbase64(head);
	if (!key || !bytes || row.head_seq === undefined) return null;
	const what = { kind: 'head', note: row.id, through: row.head_seq - 1 } as const;
	const plain = await decrypt(await key, what, bytes);
	const parsed = plain && parseHead(plain);
	if (!parsed) {
		recordError(`the head of note ${row.id} does not decrypt under a key that this device has`);
		return null;
	}
	return { ...rest, ...parsed };
}

async function readForHeads(c: Keychain, wire: WireNote[]): Promise<void> {
	const unknown = wire.some((row) => {
		const id = row.encrypted === true && row.head !== undefined ? keyIdAt(row.head) : null;
		return id !== null && !c.keyFor(id) && !c.recordOf(id);
	});
	if (unknown) await read(c);
}

async function read(c: Keychain): Promise<boolean> {
	try {
		await c.read();
	} catch (err) {
		recordError('reading the keys failed', err);
		return false;
	}
	return c.reached;
}

const deviceOf = (c: Keychain, id: string) =>
	c.newest?.version.recipients.find((r) => r.id === id && r.kind === 'device');

const verified = (c: Keychain, id: string) =>
	c.versions.some((v) => v.version.recipients.some((r) => r.id === id));

/** Whether a device of the newest key list that this device has verified
    signed the proof, over the row's nonce, for this note and this `through`.
    `keys` when the device couldn't read the keys. */
async function proven(row: WireNote, ended: Ended, c: Keychain): Promise<boolean | 'keys'> {
	const bytes = unbase64(ended.proof);
	const proof = bytes && parseEndProof(bytes);
	if (!proof) return false;
	// A device in an older verified version but not in the newest was removed,
	// and no read brings it back.
	if (!deviceOf(c, proof.by) && !verified(c, proof.by) && !(await read(c))) return 'keys';
	const signer = deviceOf(c, proof.by);
	const sig = unb64u(proof.sig);
	const key = signer && unb64u(signer.ecdsa);
	if (!key || !sig) return false;
	try {
		const signed = encodeEndSigned({
			user: c.user,
			note: row.id,
			through: ended.through,
			by: proof.by
		});
		return await verify(await ecdsaKey(key), LABEL.end, parts(text(ended.nonce), signed), sig);
	} catch {
		return false;
	}
}

async function owesImage(note: string): Promise<boolean> {
	try {
		return await reaches(note);
	} catch {
		return true;
	}
}

/**
 * A plaintext row for a note that this device has as encrypted. The server's
 * claim isn't enough, because such a row makes a device send the note's text.
 */
async function check(row: WireNote, c: Keychain | null): Promise<'pass' | 'nothing' | Refusal> {
	const { mark, empty } = await docHas(row.id);
	const nothing = empty && mark === null && !saves.writes(row.id);
	if (nothing && !(await owesImage(row.id))) return 'nothing';
	const stored = storedMark(row.id);
	const top = mark === null ? stored : Math.max(mark, stored ?? mark);
	if (top === null || !c || !row.ended || row.ended.through < top) return 'proof';
	const signed = await proven(row, row.ended, c);
	return signed === true ? 'pass' : signed === false ? 'proof' : 'keys';
}

async function settle(row: WireNote, c: Keychain | null): Promise<'pass' | Refusal> {
	const first = await check(row, c);
	if (first === 'proof' || first === 'keys') return first;
	unlist(row.id);
	if (first === 'pass') return 'pass';
	// Another tab can store part of the note between the first check and the
	// unlist.
	const second = await check(row, c);
	if (second === 'proof' || second === 'keys') enlist(row.id);
	return second === 'nothing' ? 'pass' : second;
}

async function one(row: WireNote, c: Keychain | null): Promise<Note | null> {
	if (row.encrypted === true) return c && row.owner === c.user ? decrypted(row, c) : null;
	if (!listed(row.id)) return row;
	const verdict = await settle(row, c);
	if (verdict === 'pass') return row;
	// A device that isn't set up has no key list to check a later proof with.
	return c?.setUp ? { ...row, encrypted: true, refused: verdict } : null;
}

export async function take(wire: WireNote[]): Promise<Pick<Listing, 'notes' | 'unreadable'>> {
	const c = ENCRYPTION ? await chain().catch(() => null) : null;
	if (c) await readForHeads(c, wire);
	const taken = await Promise.all(wire.map((row) => one(row, c)));
	const notes: Note[] = [];
	const unreadable: string[] = [];
	taken.forEach((note, i) => {
		if (note) notes.push(note);
		else unreadable.push(wire[i]!.id);
	});
	return { notes, unreadable };
}

/** True when a read of the keys reached the server. For the retry of a row
    refused with `keys`. */
export async function keysRead(): Promise<boolean> {
	const c = ENCRYPTION ? await chain().catch(() => null) : null;
	return c !== null && (await read(c));
}
