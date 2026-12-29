// An image entry of a note gives the encrypted image that has a line's image.
// It's a field once its value decrypts under a user key of the device. A row
// has the entries as `images`, keyed by the 32 digits of each entry's name.

import { base64, unbase64 } from '$lib/api/base64';
import { decrypt, encrypt, imageKey, keyIdOf, noteKey } from '$lib/keys/aead';
import { concat, hex, unhex } from '$lib/keys/encode';
import { ENCRYPTION, onKeys } from '$lib/keys/state.svelte';
import type { UserKey } from '$lib/notes/log-transport';

const FORMAT = 0x01;

export interface Field {
	/** The hash of the encrypted image. */
	encrypted: string;
	/** The hash of the plain bytes, which the name of the line has. */
	plain: string;
}

export interface Fields {
	fields: Field[];
	/** An image entry that this device can't read yet. Another device can. */
	unread: boolean;
}

/** Key ids for which this page load has read the keys. */
const asked = new Set<string>();

export async function userKey(id: string): Promise<CryptoKey | null> {
	if (!ENCRYPTION) return null;
	const sync = await import('$lib/keys/sync');
	const c = await sync.chain().catch(() => null);
	const have = c?.keyFor(id) ?? null;
	if (have || !c || c.recordOf(id) !== undefined || asked.has(id)) return have;
	asked.add(id);
	await sync.readKeys();
	return (await sync.chain().catch(() => null))?.keyFor(id) ?? null;
}

const imageKeys = new WeakMap<CryptoKey, Promise<CryptoKey>>();

export function imageKeyOf(key: CryptoKey): Promise<CryptoKey> {
	const made = imageKeys.get(key) ?? imageKey(key);
	imageKeys.set(key, made);
	return made;
}

/** `unread` is set by a value under a user key that the device doesn't have,
    or of an unknown format. Another value that doesn't decrypt is no field. */
export async function readFields(
	note: string,
	entries: Iterable<readonly [digits: string, value: unknown]>
): Promise<Fields> {
	const out: Fields = { fields: [], unread: false };
	const keys = new Map<string, Promise<CryptoKey | null>>();
	for (const [digits, value] of entries) {
		const bytes = typeof value === 'string' ? unbase64(value) : null;
		if (!bytes || bytes.length === 0) continue;
		if (bytes[0] !== FORMAT) out.unread = true;
		const id = keyIdOf(bytes);
		if (id === null) continue;
		const key = keys.get(id) ?? userKey(id).then((k) => k && noteKey(k, note));
		keys.set(id, key);
		const under = await key;
		if (!under) {
			out.unread = true;
			continue;
		}
		const plain = await decrypt(under, { kind: 'field', note, name: digits }, bytes);
		if (plain?.length !== 32) continue;
		out.fields.push({ encrypted: hex(plain.subarray(0, 16)), plain: hex(plain.subarray(16)) });
	}
	return out;
}

const NONE: Fields = { fields: [], unread: false };
let generation = 0;
onKeys((event) => {
	if (event === 'key') generation++;
});
const memo = new WeakMap<object, { generation: number; fields: Promise<Fields> }>();

export function rowFields(note: string, images: Record<string, string> | undefined) {
	if (!images) return Promise.resolve(NONE);
	const hit = memo.get(images);
	if (hit?.generation === generation) return hit.fields;
	const fields = readFields(note, Object.entries(images));
	memo.set(images, { generation, fields });
	return fields;
}

/** Only write the entry after the server returned 2xx for that encrypted
    image. */
export async function makeField(
	note: string,
	key: UserKey,
	encrypted: string,
	plain: string
): Promise<{ name: string; value: string }> {
	const first = unhex(encrypted);
	const second = unhex(plain);
	if (first?.length !== 16 || second?.length !== 16)
		throw new RangeError('the hash of an image is 32 hex digits');
	const digits = hex(crypto.getRandomValues(new Uint8Array(16)));
	const what = { kind: 'field', note, name: digits } as const;
	const value = await encrypt(await noteKey(key.key, note), key.id, what, concat(first, second));
	return { name: `image:${digits}`, value: base64(value) };
}
