import { beforeEach, describe, expect, it, vi } from 'vitest';

import { base64, unbase64 } from '$lib/api/base64';
import { encrypt, noteKey } from '$lib/keys/aead';
import { tellKeys } from '$lib/keys/state.svelte';
import { FakeChain } from '$lib/notes/encrypted-testing';
import { userKey as newKey } from '$lib/notes/log-testing';
import type { UserKey } from '$lib/notes/log-transport';

import { makeField, readFields, rowFields, userKey } from './fields';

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

const ENCRYPTED = 'a1'.repeat(16);
const PLAIN = 'b2'.repeat(16);
const NOTE = 'note-1';

let chain: FakeChain;
let key: UserKey;

beforeEach(async () => {
	chain = new FakeChain();
	key = await newKey();
	chain.add(key);
	flags.chain = chain;
});

const digitsOf = (name: string): string => name.slice('image:'.length);

async function entry(under = key, note = NOTE): Promise<[string, string]> {
	const { name, value } = await makeField(note, under, ENCRYPTED, PLAIN);
	return [digitsOf(name), value];
}

/** A value of the field's form with a plaintext of the caller's choice. */
async function valueOf(digits: string, plain: Uint8Array<ArrayBuffer>): Promise<string> {
	const what = { kind: 'field', note: NOTE, name: digits } as const;
	return base64(await encrypt(await noteKey(key.key, NOTE), key.id, what, plain));
}

describe('a new image entry', () => {
	it('has a name with 32 random hex digits, and a field of 69 bytes in base64', async () => {
		const a = await makeField(NOTE, key, ENCRYPTED, PLAIN);
		const b = await makeField(NOTE, key, ENCRYPTED, PLAIN);
		expect(a.name).toMatch(/^image:[0-9a-f]{32}$/);
		expect(a.name).not.toBe(b.name);
		const bytes = unbase64(a.value)!;
		expect(bytes.length).toBe(1 + 8 + 12 + 32 + 16);
		expect(bytes[0]).toBe(0x01);
	});

	it('is not made from a hash that is not 32 hex digits', async () => {
		await expect(makeField(NOTE, key, 'a1', PLAIN)).rejects.toThrow(RangeError);
		await expect(makeField(NOTE, key, ENCRYPTED, 'zz'.repeat(16))).rejects.toThrow(RangeError);
	});
});

describe('an image entry', () => {
	it('is a field with the two hashes, under any user key that the device has', async () => {
		const older = await newKey();
		chain.have.set(older.id, older.key);
		chain.records.add(older.id);
		const read = await readFields(NOTE, [await entry(), await entry(older)]);
		expect(read).toEqual({
			fields: [
				{ encrypted: ENCRYPTED, plain: PLAIN },
				{ encrypted: ENCRYPTED, plain: PLAIN }
			],
			unread: false
		});
		expect(chain.reads).toBe(0);
	});

	it('is no field in another note, or under another name', async () => {
		const [digits, value] = await entry();
		expect(await readFields('note-2', [[digits, value]])).toEqual({ fields: [], unread: false });
		const moved = await readFields(NOTE, [['0'.repeat(32), value]]);
		expect(moved).toEqual({ fields: [], unread: false });
	});

	it('is no field when its value is not a string, not base64, or too short', async () => {
		const [digits] = await entry();
		const short = base64(Uint8Array.of(0x01, 1, 2, 3));
		for (const value of [7, null, { a: 1 }, 'not base64 !', '', short])
			expect(await readFields(NOTE, [[digits, value]])).toEqual({ fields: [], unread: false });
	});

	it('is no field when its tag fails under a key that the device has', async () => {
		const [digits, value] = await entry();
		const bytes = unbase64(value)!;
		bytes[bytes.length - 1]! ^= 1;
		expect(await readFields(NOTE, [[digits, base64(bytes)]])).toEqual({
			fields: [],
			unread: false
		});
	});

	it('is no field when its plaintext is not 32 bytes', async () => {
		const digits = '1'.repeat(32);
		for (const size of [0, 31, 33]) {
			const value = await valueOf(digits, new Uint8Array(size));
			expect(await readFields(NOTE, [[digits, value]])).toEqual({ fields: [], unread: false });
		}
	});

	it('cannot be read yet with a first byte that the device does not know', async () => {
		const [digits, value] = await entry();
		const bytes = unbase64(value)!;
		bytes[0] = 0x02;
		expect(await readFields(NOTE, [[digits, base64(bytes)]])).toEqual({ fields: [], unread: true });
		expect(chain.reads).toBe(0);
	});

	it('cannot be read yet under a user key that the device does not have', async () => {
		const other = await newKey();
		const mine = await entry();
		const theirs = await entry(other);
		expect(await readFields(NOTE, [theirs, mine])).toEqual({
			fields: [{ encrypted: ENCRYPTED, plain: PLAIN }],
			unread: true
		});
	});

	it('makes the device read the keys once for a key id in a page load', async () => {
		const other = await newKey();
		const theirs = [await entry(other), await entry(other)];
		expect((await readFields(NOTE, theirs)).unread).toBe(true);
		expect((await readFields(NOTE, theirs)).unread).toBe(true);
		expect(chain.reads).toBe(1);
		const third = await newKey();
		await readFields(NOTE, [await entry(third)]);
		expect(chain.reads).toBe(2);
	});

	it('is a field when that read gives the key', async () => {
		const other = await newKey();
		chain.onRead = () => chain.add(other);
		const read = await readFields(NOTE, [await entry(other)]);
		expect(read).toEqual({ fields: [{ encrypted: ENCRYPTED, plain: PLAIN }], unread: false });
		expect(chain.reads).toBe(1);
	});

	it("doesn't make a read for a key id of which the device has read a record", async () => {
		const other = await newKey();
		chain.records.add(other.id);
		expect((await readFields(NOTE, [await entry(other)])).unread).toBe(true);
		expect(chain.reads).toBe(0);
		expect(await userKey(other.id)).toBeNull();
	});
});

describe('the fields of a row', () => {
	it('are read once for one `images`, and again when the device gets a user key', async () => {
		const other = await newKey();
		chain.records.add(other.id);
		const [digits, value] = await entry(other);
		const images = { [digits]: value };
		const first = rowFields(NOTE, images);
		expect(rowFields(NOTE, images)).toBe(first);
		expect((await first).unread).toBe(true);
		chain.add(other);
		tellKeys('key');
		const second = rowFields(NOTE, images);
		expect(second).not.toBe(first);
		expect(await second).toEqual({
			fields: [{ encrypted: ENCRYPTED, plain: PLAIN }],
			unread: false
		});
	});

	it('are none for a row with no `images`', async () => {
		expect(await rowFields(NOTE, undefined)).toEqual({ fields: [], unread: false });
	});
});
