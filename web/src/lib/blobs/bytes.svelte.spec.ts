import { beforeEach, describe, expect, it, vi } from 'vitest';

import { imageKey } from '$lib/keys/aead';
import { userKey } from '$lib/notes/log-testing';
import type { UserKey } from '$lib/notes/log-transport';

import {
	bytesOf,
	image,
	itemBytes,
	keptAll,
	keptAt,
	putKept,
	sealedImage,
	wipeImages,
	type Image
} from './blob-testing';
import { own, plain, type Where } from './bytes';
import { seedCache } from './cache';
import { lined, pasted } from './items';
import { hashPrefix } from './name';
import { Work, work } from './work';

let img: Image;
let key: UserKey;
let under: CryptoKey;
let n = 0;

const hashOf = (image: Image): string => image.name.slice(0, 32);

beforeEach(async () => {
	await wipeImages();
	img = await image(`bytes-${n++}`);
	key = await userKey();
	under = await imageKey(key.key);
});

describe('the bytes of a paste', () => {
	it('are a blob with the type of the name', async () => {
		await pasted(img.name, img.bytes, 'n1', true);
		const blob = await work('own', img.name);
		expect(blob?.type).toBe('image/png');
		expect(await bytesOf(blob!)).toEqual(img.bytes);
	});

	it('are none for an item with no bytes, and with no item', async () => {
		await lined([img.name], 'n1');
		expect(await work('own', img.name)).toBeNull();
		expect(await work('own', (await image('no item')).name)).toBeNull();
	});
});

describe('the plain bytes that the device has for a line', () => {
	it("are the item's own", async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		expect(await bytesOf((await work('plain', img.name))!)).toEqual(img.bytes);
	});

	it('are those that `kept` has with the hash of the name', async () => {
		await lined([img.name], 'n1');
		await putKept({ hash: 'e'.repeat(32), plain: hashOf(img), bytes: img.bytes });
		expect(await bytesOf((await work('plain', img.name))!)).toEqual(img.bytes);
	});

	it("are those that the cache has under the line's whole name", async () => {
		await seedCache(img.name, new Blob([img.bytes]));
		expect(await bytesOf((await work('plain', img.name))!)).toEqual(img.bytes);
	});

	it('are none when no place has them', async () => {
		await lined([img.name], 'n1');
		expect(await work('plain', img.name)).toBeNull();
	});

	it('are not bytes with another hash, or of another format than the name', async () => {
		const other = await image('other bytes');
		await putKept({ hash: 'e'.repeat(32), plain: hashOf(img), bytes: other.bytes });
		await seedCache(img.name, new Blob([other.bytes]));
		expect(await work('plain', img.name)).toBeNull();
		const gif = img.name.replace('.png', '.gif');
		await pasted(gif, img.bytes, 'n1', false);
		expect(await work('plain', gif)).toBeNull();
	});

	it('pass over a place whose bytes fail the check', async () => {
		const other = await image('wrong bytes in the item');
		await pasted(img.name, other.bytes, 'n1', false);
		await seedCache(img.name, new Blob([img.bytes]));
		expect(await bytesOf((await work('plain', img.name))!)).toEqual(img.bytes);
	});
});

describe('the encryption of an image', () => {
	it('gives an image value under the key, with its hash', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		const sealed = await work('seal', { name: img.name, from: null, key: under, keyId: key.id });
		const value = await bytesOf(sealed!.blob);
		expect(value.length).toBe(img.bytes.length + 37);
		expect(value[0]).toBe(0x01);
		expect(await hashPrefix(value)).toBe(sealed!.hash);
		const opened = await work('open', {
			blob: sealed!.blob,
			hash: sealed!.hash,
			name: img.name,
			key: under
		});
		expect(await bytesOf(opened as Blob)).toEqual(img.bytes);
	});

	it('only keeps the plain image when the page says that the server took it', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		const job = { name: img.name, from: null, key: under, keyId: key.id };
		const first = await work('seal', job);
		const second = await work('seal', job);
		expect(first!.hash).not.toBe(second!.hash);
		expect(await keptAll()).toEqual([]);
		await work('forgetSealed', first!.hash);
		await work('keepSealed', first!.hash);
		expect(await keptAll()).toEqual([]);
		await work('keepSealed', second!.hash);
		expect(await keptAll()).toEqual([{ hash: second!.hash, plain: hashOf(img), bytes: img.bytes }]);
	});

	it('only takes bytes from the server after the check', async () => {
		const other = await image('not the image of the line');
		const job = { name: img.name, key: under, keyId: key.id };
		expect(await work('seal', { ...job, from: new Blob([other.bytes]) })).toBeNull();
		const sealed = await work('seal', { ...job, from: new Blob([img.bytes]) });
		expect(sealed).not.toBeNull();
		// The device has no bytes of the line, so `seal` used the server's.
		expect(await work('plain', img.name)).toBeNull();
	});

	it('does not read what the device has when the server gave bytes', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		const other = await image('what the server gave');
		const job = { name: img.name, from: new Blob([other.bytes]), key: under, keyId: key.id };
		expect(await work('seal', job)).toBeNull();
	});

	it('is none with no bytes for the line', async () => {
		await lined([img.name], 'n1');
		const job = { name: img.name, from: null, key: under, keyId: key.id };
		expect(await work('seal', job)).toBeNull();
	});
});

describe('an encrypted image from the server', () => {
	it('is not decrypted when its hash is not the one of the field', async () => {
		const value = await sealedImage(key, img.bytes);
		const job = { blob: new Blob([value]), hash: 'f'.repeat(32), name: img.name, key: under };
		expect(await work('open', job)).toBe('hash');
		expect(await keptAll()).toEqual([]);
	});

	it('is not used when its tag fails under the key', async () => {
		const value = await sealedImage(key, img.bytes);
		value[value.length - 1]! ^= 1;
		const hash = await hashPrefix(value);
		expect(await work('open', { blob: new Blob([value]), hash, name: img.name, key: under })).toBe(
			'tag'
		);
		const other = await imageKey((await userKey()).key);
		const whole = await sealedImage(key, img.bytes);
		const job = { blob: new Blob([whole]), hash: await hashPrefix(whole), name: img.name };
		expect(await work('open', { ...job, key: other })).toBe('tag');
		expect(await keptAll()).toEqual([]);
	});

	it('is not used and not kept when its plain bytes are not the image of the line', async () => {
		const other = await image('another image under the key');
		const value = await sealedImage(key, other.bytes);
		const hash = await hashPrefix(value);
		expect(await work('open', { blob: new Blob([value]), hash, name: img.name, key: under })).toBe(
			'plain'
		);
		expect(await keptAll()).toEqual([]);
	});

	it('gives the plain image, and keeps it under the hash of the encrypted image', async () => {
		const value = await sealedImage(key, img.bytes);
		const hash = await hashPrefix(value);
		const blob = await work('open', { blob: new Blob([value]), hash, name: img.name, key: under });
		expect((blob as Blob).type).toBe('image/png');
		expect(await bytesOf(blob as Blob)).toEqual(img.bytes);
		expect(await keptAt(hash)).toEqual({ hash, plain: hashOf(img), bytes: img.bytes });
	});
});

describe('what `kept` has for the fields of a line', () => {
	it('is the plain image under a hash whose plain hash is the one of the name', async () => {
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(img), bytes: img.bytes });
		const found = await work('keptFor', img.name, ['b'.repeat(32), 'a'.repeat(32)]);
		expect(await bytesOf(found as Blob)).toEqual(img.bytes);
	});

	it('says which encrypted image it has with another plain hash, and which it lacks', async () => {
		const other = await image('kept with another plain hash');
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(other), bytes: other.bytes });
		expect(await work('keptFor', img.name, ['a'.repeat(32), 'b'.repeat(32)])).toEqual([
			'wrong',
			'absent'
		]);
	});

	it('does not give bytes that are not the image of the line', async () => {
		const other = await image('wrong bytes under the right hash');
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(img), bytes: other.bytes });
		expect(await work('keptFor', img.name, ['a'.repeat(32)])).toEqual(['wrong']);
	});
});

describe('a platform with no worker, or with one that fails', () => {
	it('runs the work on the main thread', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		const here = new Work(() => null);
		expect(await bytesOf((await here.run('own', img.name))!)).toEqual(img.bytes);
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});

	it('runs the jobs that wait, and each later job, on the main thread', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		await pasted(img.name, img.bytes, 'n1', false);
		const script = new Blob(['throw new Error("broken")'], { type: 'text/javascript' });
		const broken = new Work(() => new Worker(URL.createObjectURL(script)));
		expect(await bytesOf((await broken.run('own', img.name))!)).toEqual(img.bytes);
		expect(await bytesOf((await broken.run('plain', img.name))!)).toEqual(img.bytes);
		expect(error).toHaveBeenCalled();
		error.mockRestore();
	});

	it('rejects a job that fails in the worker, and stays with the worker', async () => {
		const job = { name: img.name, from: null, key: under, keyId: 'not a key id' };
		await pasted(img.name, img.bytes, 'n1', false);
		await expect(work('seal', job)).rejects.toThrow(/key id/);
		expect(await work('own', img.name)).not.toBeNull();
	});
});

describe('a database that cannot be read', () => {
	it('rejects each read: that is not a store with no bytes', async () => {
		// A database of a later version, which this version can't open.
		const db = `ashtwin:test:later-${n}`;
		await new Promise<void>((resolve, reject) => {
			const req = indexedDB.open(db, 2);
			req.onsuccess = () => {
				req.result.close();
				resolve();
			};
			req.onerror = () => reject(req.error);
		});
		const where: Where = { db, cache: 'none', route: '/api/blobs/' };

		await expect(own(where, img.name)).rejects.toBeDefined();
		await expect(plain(where, img.name)).rejects.toBeDefined();

		indexedDB.deleteDatabase(db);
	});
});
