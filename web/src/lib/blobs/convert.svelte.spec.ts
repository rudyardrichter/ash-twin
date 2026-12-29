import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { ApiError, Unanswered } from '$lib/api/client';
import { decrypt, imageKey } from '$lib/keys/aead';
import { FakeChain } from '$lib/notes/encrypted-testing';
import { userKey } from '$lib/notes/log-testing';
import type { UserKey } from '$lib/notes/log-transport';

import {
	FakeBlobs,
	image,
	keptAll,
	keptAt,
	lineOf,
	putKept,
	sealedImage,
	wipeImages,
	type Image
} from './blob-testing';
import { seedCache } from './cache';
import { encryptImages, uploadPlainImages } from './convert';
import { makeField, readFields, type Field } from './fields';
import { items, readItems } from './images-db';
import { lined, pasted } from './items';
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

let blobs: FakeBlobs;
let restore = () => {};
let chain: FakeChain;
let key: UserKey;
let note = '';
let a: Image;
let b: Image;
let n = 0;

const hashOf = (img: Image) => img.name.slice(0, 32);

function scratchOf(body: string): Y.Doc {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, body);
	return doc;
}

const entriesOf = (doc: Y.Doc): [string, unknown][] =>
	[...doc.getMap('meta')].flatMap(([name, value]) =>
		name.startsWith('image:') ? [[name.slice('image:'.length), value] as [string, unknown]] : []
	);

const fieldsOf = async (doc: Y.Doc): Promise<Field[]> =>
	(await readFields(note, entriesOf(doc))).fields;

const serverHas = (img: Image) => void blobs.objects.set(hashOf(img), img.bytes);

/** The server has the encrypted image of `plain`. Its hash. */
async function stored(plain: Uint8Array<ArrayBuffer>, under = key): Promise<string> {
	const value = await sealedImage(under, plain);
	const hash = await hashPrefix(value);
	blobs.objects.set(hash, value);
	return hash;
}

async function fieldInto(doc: Y.Doc, img: Image, encrypted: string): Promise<void> {
	const field = await makeField(note, key, encrypted, hashOf(img));
	doc.getMap('meta').set(field.name, field.value);
}

const names = (calls: { method: string; name: string }[]) =>
	calls.map((c) => `${c.method} ${c.name}`);

beforeEach(async () => {
	await wipeImages();
	await items();
	blobs = new FakeBlobs();
	restore = blobs.install();
	chain = new FakeChain();
	key = await userKey();
	chain.add(key);
	flags.chain = chain;
	blobs.newest = key.id;
	note = `convert-${Date.now()}-${n++}`;
	a = await image(`convert-a-${n}`);
	b = await image(`convert-b-${n}`);
});

afterEach(() => {
	restore();
});

describe('encryptImages', () => {
	it('asks for the image of each line of the state, and gives each a field', async () => {
		serverHas(a);
		serverHas(b);
		const body = `tide\n${lineOf(a.name)}\nebb\n${lineOf(b.name)}`;
		const scratch = scratchOf(body);

		await encryptImages(note, scratch, body, key);

		const fields = await fieldsOf(scratch);
		expect(fields.map((f) => f.plain).sort()).toEqual([hashOf(a), hashOf(b)].sort());
		const gets = names(blobs.gets);
		expect(gets).toEqual([`GET ${a.name}`, `GET ${b.name}`]);
		expect(names(blobs.puts).sort()).toEqual(fields.map((f) => `PUT ${f.encrypted}.enc`).sort());
		expect(scratch.getText('content').toString()).toBe(body);
		for (const f of fields) {
			const img = f.plain === hashOf(a) ? a : b;
			const object = blobs.objects.get(f.encrypted)!;
			// Under the user key that the device encrypts with.
			expect(
				Array.from(object.subarray(1, 9), (x) => x.toString(16).padStart(2, '0')).join('')
			).toBe(key.id);
			expect(await decrypt(await imageKey(key.key), { kind: 'image' }, object)).toEqual(img.bytes);
			expect(await keptAt(f.encrypted)).toEqual({
				hash: f.encrypted,
				plain: f.plain,
				bytes: img.bytes
			});
		}
	});

	it('asks for no line that the state does not have', async () => {
		serverHas(a);
		serverHas(b);
		// The scratch doc has a line of the device's doc.
		const scratch = scratchOf(`${lineOf(a.name)}\n${lineOf(b.name)}`);

		await encryptImages(note, scratch, `tide\n${lineOf(a.name)}`, key);

		expect(names(blobs.gets)).toEqual([`GET ${a.name}`]);
		expect((await fieldsOf(scratch)).map((f) => f.plain)).toEqual([hashOf(a)]);
	});

	it('asks for a line that the scratch doc has a field for, and keeps that field', async () => {
		serverHas(a);
		const body = lineOf(a.name);
		const scratch = scratchOf(body);
		const before = await stored(a.bytes);
		await fieldInto(scratch, a, before);

		await encryptImages(note, scratch, body, key);

		expect(names(blobs.gets)).toEqual([`GET ${a.name}`]);
		const fields = await fieldsOf(scratch);
		expect(fields).toHaveLength(2);
		expect(fields.map((f) => f.encrypted)).toContain(before);
	});

	it("reads neither the outbox nor `kept`: a 404 doesn't give a field or an upload", async () => {
		serverHas(b);
		await pasted(a.name, a.bytes, note, false);
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(a), bytes: a.bytes });
		await seedCache(a.name, new Blob([a.bytes]));
		const body = `${lineOf(a.name)}\n${lineOf(b.name)}`;
		const scratch = scratchOf(body);

		await encryptImages(note, scratch, body, key);

		expect((await fieldsOf(scratch)).map((f) => f.plain)).toEqual([hashOf(b)]);
		expect(blobs.puts).toHaveLength(1);
		expect(await readItems()).toHaveLength(1);
	});

	it("doesn't give a field to a line whose bytes from the server are not its image", async () => {
		blobs.before = (call) =>
			call.method === 'GET' ? new Response(b.bytes.slice(), { status: 200 }) : undefined;
		const body = lineOf(a.name);
		const scratch = scratchOf(body);

		await encryptImages(note, scratch, body, key);

		expect(entriesOf(scratch)).toEqual([]);
		expect(blobs.puts).toEqual([]);
		expect(await keptAll()).toEqual([]);
	});

	it('uses in a later try the image that an earlier try stored, with no request', async () => {
		serverHas(a);
		const body = lineOf(a.name);
		const first = scratchOf(body);
		await encryptImages(note, first, body, key);
		const [made] = await fieldsOf(first);
		const asked = blobs.asked.length;

		const second = scratchOf(body);
		await encryptImages(note, second, body, key);

		expect(blobs.asked).toHaveLength(asked);
		expect(await fieldsOf(second)).toEqual([made]);
	});

	it('asks and uploads again when the device encrypts with another key', async () => {
		serverHas(a);
		const body = lineOf(a.name);
		await encryptImages(note, scratchOf(body), body, key);
		const next = await userKey();
		chain.add(next);
		blobs.newest = next.id;

		const scratch = scratchOf(body);
		await encryptImages(note, scratch, body, next);

		expect(names(blobs.gets)).toEqual([`GET ${a.name}`, `GET ${a.name}`]);
		expect(blobs.puts).toHaveLength(2);
		const [field] = await fieldsOf(scratch);
		const object = blobs.objects.get(field!.encrypted)!;
		expect(await decrypt(await imageKey(next.key), { kind: 'image' }, object)).toEqual(a.bytes);
	});

	it('asks again for another note with the same line', async () => {
		serverHas(a);
		const body = lineOf(a.name);
		await encryptImages(note, scratchOf(body), body, key);

		const other = `${note}-other`;
		await encryptImages(other, scratchOf(body), body, key);

		expect(names(blobs.gets)).toEqual([`GET ${a.name}`, `GET ${a.name}`]);
	});

	it("rejects with the answer when the server has a newer key, and doesn't write a field", async () => {
		serverHas(a);
		blobs.newest = 'f'.repeat(16);
		const body = lineOf(a.name);
		const scratch = scratchOf(body);

		const failed = await encryptImages(note, scratch, body, key).catch((err: unknown) => err);

		expect(failed).toBeInstanceOf(ApiError);
		expect(failed).toMatchObject({ status: 409, said: { key: 'f'.repeat(16) } });
		expect(entriesOf(scratch)).toEqual([]);
		expect(await keptAll()).toEqual([]);
	});

	it('rejects with the answer of a request that fails, and with no answer', async () => {
		const body = lineOf(a.name);
		blobs.before = () => new Response(null, { status: 503 });
		const failed = await encryptImages(note, scratchOf(body), body, key).catch(
			(err: unknown) => err
		);
		expect(failed).toMatchObject({ status: 503 });

		blobs.before = null;
		blobs.offline = true;
		const unanswered = await encryptImages(note, scratchOf(body), body, key).catch(
			(err: unknown) => err
		);
		expect(unanswered).toBeInstanceOf(Unanswered);
	});
});

describe('uploadPlainImages', () => {
	it("uploads the plain image of each line through its field, and doesn't change any line", async () => {
		const body = `tide\n${lineOf(a.name)}\n${lineOf(b.name)}`;
		const scratch = scratchOf(body);
		await fieldInto(scratch, a, await stored(a.bytes));
		await fieldInto(scratch, b, await stored(b.bytes));

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect(blobs.hasPlain(a.name)).toBe(true);
		expect(blobs.hasPlain(b.name)).toBe(true);
		expect(names(blobs.puts)).toEqual([`PUT ${a.name}`, `PUT ${b.name}`]);
		expect(scratch.getText('content').toString()).toBe(body);
	});

	it("doesn't leave an image entry in the scratch doc, or a value of one in its state", async () => {
		const scratch = scratchOf(lineOf(a.name));
		await fieldInto(scratch, a, await stored(a.bytes));
		const meta = scratch.getMap('meta');
		// An entry whose tag fails under a key of the device.
		const [name, value] = [...meta][0] as [string, string];
		const broken = `${value.slice(0, -4)}${value.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
		meta.set(`image:${'9'.repeat(32)}`, broken);
		meta.set('title', 'stays');
		const stateOf = () => new TextDecoder('latin1').decode(Y.encodeStateAsUpdate(scratch));
		expect(stateOf()).toContain(value);

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect([...meta.keys()]).toEqual(['title']);
		expect(stateOf()).not.toContain(value);
		expect(stateOf()).not.toContain(broken);
		expect(name).toMatch(/^image:[0-9a-f]{32}$/);
	});

	it('takes an image from the outbox when an item has the note as one to reach', async () => {
		await pasted(a.name, a.bytes, note, false);
		const scratch = scratchOf(lineOf(a.name));

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect(names(blobs.asked)).toEqual([`PUT ${a.name}`]);
		expect(blobs.hasPlain(a.name)).toBe(true);
	});

	it('takes for an item with no bytes what `kept` has with the hash of the line', async () => {
		await lined([a.name], note);
		await putKept({ hash: 'a'.repeat(32), plain: hashOf(a), bytes: a.bytes });
		const scratch = scratchOf(lineOf(a.name));

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect(names(blobs.asked)).toEqual([`PUT ${a.name}`]);
	});

	it('does not take the bytes of an item that only has another note', async () => {
		await pasted(a.name, a.bytes, `${note}-other`, false);
		const scratch = scratchOf(lineOf(a.name));

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect(blobs.asked).toEqual([]);
	});

	it('stops before any upload at an image entry that the device cannot read yet', async () => {
		const other = await userKey();
		const scratch = scratchOf(`${lineOf(a.name)}\n${lineOf(b.name)}`);
		await fieldInto(scratch, a, await stored(a.bytes));
		// A field under a user key that this device doesn't have.
		const theirs = await makeField(note, other, 'c'.repeat(32), hashOf(b));
		scratch.getMap('meta').set(theirs.name, theirs.value);

		expect(await uploadPlainImages(note, scratch)).toBe('hole');

		expect(blobs.puts).toEqual([]);
		expect(entriesOf(scratch)).toHaveLength(2);
	});

	it('stops at an entry of a format that the device does not know', async () => {
		const scratch = scratchOf(lineOf(a.name));
		await fieldInto(scratch, a, await stored(a.bytes));
		scratch.getMap('meta').set(`image:${'7'.repeat(32)}`, btoa('\x02a later format'));

		expect(await uploadPlainImages(note, scratch)).toBe('hole');

		expect(blobs.puts).toEqual([]);
	});

	it('stops at an encrypted image under a user key that the device does not have, after the uploads before it', async () => {
		const other = await userKey();
		const scratch = scratchOf(`${lineOf(a.name)}\n${lineOf(b.name)}`);
		await fieldInto(scratch, a, await stored(a.bytes));
		await fieldInto(scratch, b, await stored(b.bytes, other));

		expect(await uploadPlainImages(note, scratch)).toBe('hole');

		expect(names(blobs.puts)).toEqual([`PUT ${a.name}`]);
		expect(entriesOf(scratch)).toHaveLength(2);
	});

	it('does not stop at an object under such a key whose hash is not the one that the field gives', async () => {
		const other = await userKey();
		const forged = '9'.repeat(32);
		blobs.objects.set(forged, await sealedImage(other, a.bytes));
		const scratch = scratchOf(`${lineOf(a.name)}\n${lineOf(b.name)}`);
		await fieldInto(scratch, a, forged);
		await fieldInto(scratch, b, await stored(b.bytes));

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect(names(blobs.puts)).toEqual([`PUT ${b.name}`]);
		expect(chain.reads).toBe(0);
	});

	it('leaves out an image that neither the outbox nor a field gives', async () => {
		const c = await image(`convert-c-${n}`);
		const d = await image(`convert-d-${n}`);
		const scratch = scratchOf([a, b, c, d].map((img) => lineOf(img.name)).join('\n'));
		// `a`: no bytes in the outbox, and no field.
		await lined([a.name], note);
		// `b`: the encrypted image of its field decrypts to other bytes.
		await fieldInto(scratch, b, await stored(c.bytes));
		// `c`: the server doesn't have the encrypted image of its field.
		await fieldInto(scratch, c, await sealedImage(key, c.bytes).then(hashPrefix));
		await fieldInto(scratch, d, await stored(d.bytes));

		expect(await uploadPlainImages(note, scratch)).toBe('done');

		expect(names(blobs.puts)).toEqual([`PUT ${d.name}`]);
		expect(entriesOf(scratch)).toEqual([]);
	});

	it('uploads in a second try no image that an earlier try uploaded', async () => {
		const body = `${lineOf(a.name)}\n${lineOf(b.name)}`;
		const first = scratchOf(body);
		const hash = await stored(a.bytes);
		await fieldInto(first, a, hash);
		expect(await uploadPlainImages(note, first)).toBe('done');

		const second = scratchOf(body);
		await fieldInto(second, a, hash);
		await fieldInto(second, b, await stored(b.bytes));
		expect(await uploadPlainImages(note, second)).toBe('done');

		expect(names(blobs.puts)).toEqual([`PUT ${a.name}`, `PUT ${b.name}`]);
	});

	it('rejects with the answer of an upload that fails, and keeps the entries', async () => {
		const scratch = scratchOf(lineOf(a.name));
		await fieldInto(scratch, a, await stored(a.bytes));
		blobs.before = (call) =>
			call.method === 'PUT' ? new Response(null, { status: 503 }) : undefined;

		const failed = await uploadPlainImages(note, scratch).catch((err: unknown) => err);

		expect(failed).toBeInstanceOf(ApiError);
		expect(failed).toMatchObject({ status: 503 });
		expect(entriesOf(scratch)).toHaveLength(1);
	});
});
