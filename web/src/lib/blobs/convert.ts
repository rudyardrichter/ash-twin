// The device that changes a note's form gives the server the images in the
// new form, on the scratch doc of that change. Neither function changes a
// line. A request with no answer rejects with `Unanswered`, and a refusal
// with `ApiError`.

import type * as Y from 'yjs';

import { refusal, Unanswered } from '$lib/api/client';
import { CONTENT, META } from '$lib/notes/docs.svelte';
import type { UserKey } from '$lib/notes/log-transport';

import { BLOB_ROUTE } from './cache';
import { imageKeyOf, makeField, readFields, type Field } from './fields';
import { readItem } from './images-db';
import { IMAGE_ENTRY, encryptedName, imageNames, parseBlobName } from './name';
import { throughFields } from './through';
import { work } from './work';

/** A request with no deadline would keep the note's change waiting. */
const ANSWER_MS = 120_000;

async function ask(name: string, init: RequestInit = {}): Promise<Response> {
	const signal = AbortSignal.timeout(ANSWER_MS);
	return fetch(`${BLOB_ROUTE}${name}`, { ...init, signal }).catch((err: unknown) => {
		throw new Unanswered(err instanceof Error ? err.message : String(err), { cause: err });
	});
}

interface Sealed {
	/** The hash of the encrypted image that the server took. */
	hash: string;
	keyId: string;
}

/** The encrypted image that an earlier call stored, by note and image name. */
const sealed = new Map<string, Sealed>();

/**
 * For a note that the device encrypts. `lines` is the text of the server's
 * state; each image line there, and no other, gets a request for its plain
 * image, unless an earlier call on this page load sealed it under the same
 * key, and each image that comes gets a new field in `scratch`, beside any
 * field that the doc has for it. This reads neither the outbox nor `kept`. A
 * malicious server can put any line into that state, and a request that
 * depended on what the device has would reveal that to the server.
 */
export async function encryptImages(
	note: string,
	scratch: Y.Doc,
	lines: string,
	key: UserKey
): Promise<void> {
	const meta = scratch.getMap<unknown>(META);
	const under = await imageKeyOf(key.key);
	for (const name of imageNames(lines)) {
		const plain = parseBlobName(name)?.hash;
		if (plain === undefined) continue;
		const record = `${note}\n${name}`;
		let stored = sealed.get(record);
		if (stored?.keyId !== key.id) {
			const got = await ask(name);
			if (got.status === 404) continue;
			if (!got.ok) throw await refusal(got);
			const made = await work('seal', { name, from: await got.blob(), key: under, keyId: key.id });
			if (!made) continue;
			const put = await ask(encryptedName(made.hash), { method: 'PUT', body: made.blob });
			if (!put.ok) {
				await work('forgetSealed', made.hash);
				throw await refusal(put);
			}
			stored = { hash: made.hash, keyId: key.id };
			sealed.set(record, stored);
			try {
				await work('keepSealed', made.hash);
			} catch {
				// The field gives the image again.
			}
		}
		const field = await makeField(note, key, stored.hash, plain);
		meta.set(field.name, field.value);
	}
}

/** The names that this page load uploaded plain for a share. */
const uploaded = new Set<string>();

/** `keyless`: no field gave the image, and the encrypted image of a field is
    under a user key that the device doesn't have. */
async function plainOf(
	note: string,
	name: string,
	fields: Field[]
): Promise<Blob | 'keyless' | null> {
	// The bytes that a pass of the outbox would take for this note.
	const item = await readItem(name);
	const own = item?.notes[note] ? await work('plain', name) : null;
	if (own) return own;
	const hash = parseBlobName(name)?.hash;
	const { image, keyless } = await throughFields(
		name,
		fields.filter((f) => f.plain === hash)
	);
	return image ?? (keyless ? 'keyless' : null);
}

/** `hole`: the share must stop. */
export type Uploaded = 'done' | 'hole';

/**
 * For a note that the device shares. An image that neither the outbox nor
 * the line's fields give is left out, and shows as missing to the people the
 * note is shared with. An image entry that the device can't read yet stops
 * the share before any upload. An encrypted image under a user key that the
 * device doesn't have stops it too, after the uploads before it.
 */
export async function uploadPlainImages(note: string, scratch: Y.Doc): Promise<Uploaded> {
	const meta = scratch.getMap<unknown>(META);
	const entries = [...meta].flatMap(([name, value]) => {
		const digits = IMAGE_ENTRY.exec(name)?.[1];
		return digits === undefined ? [] : [[digits, value] as const];
	});
	const { fields, unread } = await readFields(note, entries);
	if (unread) return 'hole';
	for (const name of imageNames(scratch.getText(CONTENT).toString())) {
		if (uploaded.has(name)) continue;
		const image = await plainOf(note, name, fields);
		if (image === 'keyless') return 'hole';
		if (!image) continue;
		const put = await ask(name, { method: 'PUT', body: image });
		if (!put.ok) throw await refusal(put);
		uploaded.add(name);
	}
	scratch.transact(() => {
		for (const name of [...meta.keys()]) if (IMAGE_ENTRY.test(name)) meta.delete(name);
	});
	return 'done';
}
