// This file loads the keys code, so pages import it dynamically.

import { BLOB_ROUTE } from './cache';
import { imageKeyOf, rowFields, userKey, type Field } from './fields';
import { encryptedName, parseBlobName } from './name';
import { work } from './work';

/** Encrypted images that failed the hash or format check, or didn't open
    under a key that the device has. */
const failed = new Set<string>();
const fetching = new Map<string, Promise<Blob | null>>();

/** A later try can get the image. */
function fetchEncrypted(hash: string): Promise<Blob | null> {
	const going = fetching.get(hash);
	if (going) return going;
	const asked = fetch(`${BLOB_ROUTE}${encryptedName(hash)}`)
		.then((res) => (res.ok ? res.blob() : null))
		.catch(() => null)
		.finally(() => fetching.delete(hash));
	fetching.set(hash, asked);
	return asked;
}

export interface Through {
	image: Blob | null;
	/** No field gave the image, and a field's encrypted image is under a user
	    key that the device doesn't have. */
	keyless: boolean;
}

export async function throughFields(name: string, fields: Field[]): Promise<Through> {
	const none: Through = { image: null, keyless: false };
	if (fields.length === 0) return none;
	const hashes = fields.map((f) => f.encrypted);
	const kept = await work('keptFor', name, hashes);
	if (kept instanceof Blob) return { image: kept, keyless: false };
	for (const [i, hash] of hashes.entries()) {
		if (kept[i] !== 'absent' || failed.has(hash)) continue;
		const image = await fetchEncrypted(hash);
		if (!image) continue;
		const id = await work('keyOf', image, hash);
		const key = id === null ? null : await userKey(id);
		if (id !== null && !key) none.keyless = true;
		const opened =
			key && (await work('open', { blob: image, hash, name, key: await imageKeyOf(key) }));
		if (opened instanceof Blob) return { image: opened, keyless: false };
		if (id === null || key) failed.add(hash);
	}
	return none;
}

/** When no field gives the image, the cache can have it, if the server took
    it plain before the note was encrypted. The cache read doesn't send a
    request. */
export async function plainImage(
	note: string,
	name: string,
	images: Record<string, string> | undefined
): Promise<Blob | null> {
	const hash = parseBlobName(name)?.hash;
	const { fields } = await rowFields(note, images);
	const mine = fields.filter((f) => f.plain === hash);
	return (await throughFields(name, mine)).image ?? work('cachedPlain', name);
}
