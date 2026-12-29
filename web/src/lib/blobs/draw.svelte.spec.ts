import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tellKeys } from '$lib/keys/state.svelte';
import { FakeChain } from '$lib/notes/encrypted-testing';
import { userKey } from '$lib/notes/log-testing';
import type { UserKey } from '$lib/notes/log-transport';

import {
	bytesOf,
	cacheHas,
	FakeBlobs,
	image,
	keptAll,
	keptAt,
	oldRow,
	putKept,
	sealedImage,
	VECTORS,
	wipeImages,
	type Image
} from './blob-testing';
import { seedCache } from './cache';
import { draw, drawNow, type Drawn } from './draw';
import { makeField } from './fields';
import { items } from './images-db';
import { lined, moveOld, pasted } from './items';
import { hashPrefix } from './name';

const flags = vi.hoisted(() => ({ chain: null as unknown }));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));

vi.mock('$lib/keys/sync', () => {
	interface Chain {
		read(): Promise<void>;
	}
	const chain = () => flags.chain as Chain | null;
	return {
		chain: async () => chain(),
		readKeys: async () => void (await chain()?.read())
	};
});

const NOTE = 'draw-note';
const ENCRYPTED = { plain: false, images: undefined };

let blobs: FakeBlobs;
let restore = () => {};
let chain: FakeChain;
let key: UserKey;
let img: Image;
let n = 0;

const hashOf = (image: Image) => image.name.slice(0, 32);
const bytes = async (drawn: Drawn) => bytesOf(drawn as Blob);

/** The server has the encrypted image of `plain`. Its hash. */
async function stored(plain: Uint8Array<ArrayBuffer>, under = key): Promise<string> {
	const value = await sealedImage(under, plain);
	const hash = await hashPrefix(value);
	blobs.objects.set(hash, value);
	return hash;
}

/** The `images` of a row with a field for each hash of an encrypted image. */
async function fieldsFor(image: Image, ...hashes: string[]): Promise<Record<string, string>> {
	const images: Record<string, string> = {};
	for (const hash of hashes) {
		const field = await makeField(NOTE, key, hash, hashOf(image));
		images[field.name.slice('image:'.length)] = field.value;
	}
	return images;
}

beforeEach(async () => {
	await wipeImages();
	await items();
	blobs = new FakeBlobs();
	restore = blobs.install();
	chain = new FakeChain();
	key = await userKey();
	chain.add(key);
	flags.chain = chain;
	img = await image(`draw-${n++}`);
});

afterEach(() => {
	restore();
});

describe('an image whose item has the note as one to reach', () => {
	it('draws from the outbox with no request, and not in another note', async () => {
		await pasted(img.name, img.bytes, NOTE, false);
		expect(await bytes(await draw(NOTE, img.name, ENCRYPTED))).toEqual(img.bytes);
		expect(await draw('another-note', img.name, ENCRYPTED)).toBeNull();
		expect(blobs.asked).toEqual([]);
	});

	it('draws from `kept` and from the cache for an item with no bytes', async () => {
		const other = await image('in the cache');
		await lined([img.name, other.name], NOTE);
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(img), bytes: img.bytes });
		await seedCache(other.name, new Blob([other.bytes]));
		expect(await bytes(await draw(NOTE, img.name, ENCRYPTED))).toEqual(img.bytes);
		expect(await bytes(await draw(NOTE, other.name, ENCRYPTED))).toEqual(other.bytes);
		expect(blobs.asked).toEqual([]);
	});
});

describe('an image with bytes in the outbox, in a note with a plain row', () => {
	const plain = { plain: true, images: undefined };

	it('draws when it goes plain for a note of its item', async () => {
		await pasted(img.name, img.bytes, 'the-note-of-the-paste', true);
		expect(await bytes(await draw(NOTE, img.name, plain))).toEqual(img.bytes);
		expect(drawNow(img.name, true)).toBeNull();
	});

	it('draws when a build before this one pasted it', async () => {
		await oldRow(img);
		await moveOld();
		expect(await bytes(await draw(NOTE, img.name, plain))).toEqual(img.bytes);
	});

	it('is requested by its name when it goes plain for no note of its item', async () => {
		await pasted(img.name, img.bytes, 'an-encrypted-note', false);
		expect(await draw(NOTE, img.name, plain)).toBe('request');
		// And not in a note with no row, or with an encrypted row.
		expect(await draw(NOTE, img.name, ENCRYPTED)).toBeNull();
	});
});

describe('a note that the server reads', () => {
	it('asks for the name of the line, and knows so in its first render', async () => {
		expect(drawNow(img.name, true)).toBe('request');
		expect(await draw(NOTE, img.name, { plain: true, images: undefined })).toBe('request');
		expect(drawNow(img.name, false)).toBeNull();
	});
});

describe('a note with an encrypted row, a refused row, or no row', () => {
	it('draws from `kept` under the hash that a field gives, with no request', async () => {
		const hash = 'a'.repeat(32);
		await putKept({ hash, plain: hashOf(img), bytes: img.bytes });
		const images = await fieldsFor(img, hash);
		expect(await bytes(await draw(NOTE, img.name, { plain: false, images }))).toEqual(img.bytes);
		expect(blobs.asked).toEqual([]);
	});

	it('requests the encrypted image of the field, and keeps its plain image', async () => {
		const hash = await stored(img.bytes);
		const images = await fieldsFor(img, hash);

		const drawn = await draw(NOTE, img.name, { plain: false, images });

		expect(await bytes(drawn)).toEqual(img.bytes);
		expect((drawn as Blob).type).toBe('image/png');
		expect(blobs.gets.map((c) => c.name)).toEqual([`${hash}.enc`]);
		expect(await keptAt(hash)).toEqual({ hash, plain: hashOf(img), bytes: img.bytes });
		expect(await cacheHas(img.name)).toBe(false);
		await draw(NOTE, img.name, { plain: false, images });
		expect(blobs.gets).toHaveLength(1);
	});

	it('requests nothing with two fields of which `kept` has the image of the second', async () => {
		const first = await stored(img.bytes);
		const second = 'b'.repeat(32);
		await putKept({ hash: second, plain: hashOf(img), bytes: img.bytes });
		const images = await fieldsFor(img, first, second);
		expect(await bytes(await draw(NOTE, img.name, { plain: false, images }))).toEqual(img.bytes);
		expect(blobs.asked).toEqual([]);
	});

	it("doesn't take an image from `kept` with another plain hash, or fetch it", async () => {
		const other = await image('kept with another plain hash');
		const hash = await stored(img.bytes);
		await putKept({ hash, plain: hashOf(other), bytes: other.bytes });
		const images = await fieldsFor(img, hash);
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		expect(blobs.asked).toEqual([]);
	});

	it('with no field for the line asks the server for nothing', async () => {
		const other = await image('the field is for this one');
		const images = await fieldsFor(other, await stored(other.bytes));
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		expect(await draw(NOTE, img.name, ENCRYPTED)).toBeNull();
		expect(blobs.asked).toEqual([]);
	});

	it('with no field only draws what the cache has under the whole name', async () => {
		await seedCache(img.name, new Blob([img.bytes]));
		expect(await bytes(await draw(NOTE, img.name, ENCRYPTED))).toEqual(img.bytes);
		expect(blobs.asked).toEqual([]);
	});

	it('with no field draws nothing when the cache has other bytes under the name', async () => {
		const other = await image('other bytes under the name');
		await seedCache(img.name, new Blob([other.bytes]));
		expect(await draw(NOTE, img.name, ENCRYPTED)).toBeNull();
		expect(blobs.asked).toEqual([]);
	});

	it('draws a JPEG for a line whose name ends in .jpeg', async () => {
		const jpeg = VECTORS.find((v) => v.name.endsWith('.jpg'))!;
		const name = jpeg.name.replace(/\.jpg$/, '.jpeg');
		const images = await fieldsFor(jpeg, await stored(jpeg.bytes));
		const drawn = await draw(NOTE, name, { plain: false, images });
		expect(await bytes(drawn)).toEqual(jpeg.bytes);
		expect((drawn as Blob).type).toBe('image/jpeg');
	});
});

describe('an encrypted image that fails', () => {
	it('draws nothing, keeps nothing, and is fetched no second time in the page load', async () => {
		const other = await image('the bytes of another image');
		// An object whose hash isn't the one that the field gives.
		const forged = 'f'.repeat(32);
		blobs.objects.set(forged, await sealedImage(key, img.bytes));
		// One that decrypts to bytes with another hash than the name has.
		const swapped = await stored(other.bytes);
		// One whose tag fails under a key that the device has.
		const broken = await sealedImage(key, img.bytes);
		broken[broken.length - 1]! ^= 1;
		const cut = await hashPrefix(broken);
		blobs.objects.set(cut, broken);

		for (const hash of [forged, swapped, cut]) {
			const images = await fieldsFor(img, hash);
			expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
			expect(await draw(NOTE, img.name, { plain: false, images: { ...images } })).toBeNull();
			expect(blobs.gets.filter((c) => c.name === `${hash}.enc`)).toHaveLength(1);
		}
		expect(await keptAll()).toEqual([]);
	});

	it("doesn't read any keys for an object whose hash is not the one that the field gives", async () => {
		const other = await userKey();
		const forged = 'd'.repeat(32);
		blobs.objects.set(forged, await sealedImage(other, img.bytes));
		const images = await fieldsFor(img, forged);

		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		expect(await draw(NOTE, img.name, { plain: false, images: { ...images } })).toBeNull();

		expect(chain.reads).toBe(0);
		expect(blobs.gets.filter((c) => c.name === `${forged}.enc`)).toHaveLength(1);
	});

	it('draws nothing when its bytes are no image of the format of the line', async () => {
		const gif = img.name.replace('.png', '.gif');
		const images = await fieldsFor(img, await stored(img.bytes));
		expect(await draw(NOTE, gif, { plain: false, images })).toBeNull();
		expect(await keptAll()).toEqual([]);
	});

	it('gives way to the second field of the line', async () => {
		// Not a hash of the tests above; the page only fetches a failed one once.
		const forged = 'e'.repeat(32);
		blobs.objects.set(forged, await sealedImage(key, img.bytes));
		const good = await stored(img.bytes);
		const images = await fieldsFor(img, forged, good);
		expect(await bytes(await draw(NOTE, img.name, { plain: false, images }))).toEqual(img.bytes);
		expect(blobs.gets.map((c) => c.name)).toEqual([`${forged}.enc`, `${good}.enc`]);
	});

	it('is tried again after a 404 and after no answer', async () => {
		const hash = await sealedImage(key, img.bytes).then(hashPrefix);
		const images = await fieldsFor(img, hash);
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		blobs.offline = true;
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		blobs.offline = false;
		expect(blobs.gets).toHaveLength(2);
	});
});

describe('an image under a user key that the device does not have', () => {
	it('shows as missing, after one read of the keys for that key id', async () => {
		const other = await userKey();
		const hash = await stored(img.bytes, other);
		const images = await fieldsFor(img, hash);

		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();

		expect(chain.reads).toBe(1);
		expect(await keptAll()).toEqual([]);
	});

	it('draws when that read gives the key', async () => {
		const other = await userKey();
		const hash = await stored(img.bytes, other);
		const images = await fieldsFor(img, hash);
		chain.onRead = () => chain.add(other);
		expect(await bytes(await draw(NOTE, img.name, { plain: false, images }))).toEqual(img.bytes);
		expect(chain.reads).toBe(1);
	});

	it('draws when the device gets the key later, with no reload', async () => {
		const other = await userKey();
		chain.records.add(other.id);
		const hash = await stored(img.bytes, other);
		const images = await fieldsFor(img, hash);
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();

		chain.add(other);
		tellKeys('key');

		expect(await bytes(await draw(NOTE, img.name, { plain: false, images }))).toEqual(img.bytes);
	});

	it('does not draw through a field that is under a key that the device does not have', async () => {
		const other = await userKey();
		const hash = await stored(img.bytes);
		const field = await makeField(NOTE, other, hash, hashOf(img));
		const images = { [field.name.slice('image:'.length)]: field.value };
		chain.records.add(other.id);
		expect(await draw(NOTE, img.name, { plain: false, images })).toBeNull();
		expect(blobs.asked).toEqual([]);
	});
});
