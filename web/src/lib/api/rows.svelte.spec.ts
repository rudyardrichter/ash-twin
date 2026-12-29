// Browser mode: real WebCrypto for the heads and the proofs, and real
// IndexedDB for the doc and its mark.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { image, wipeImages } from '$lib/blobs/blob-testing';
import { IMAGES_DB } from '$lib/blobs/images-db';
import { lined, pasted, seenOf, takeOut } from '$lib/blobs/items';
import { readItem } from '$lib/blobs/images-db';
import { encrypt, headKey, hkdfKey, keyId } from '$lib/keys/aead';
import {
	b64u,
	encodeEndProof,
	encodeEndSigned,
	hex,
	LABEL,
	parts,
	sign,
	text,
	type Recipient
} from '$lib/keys/encode';
import { keys } from '$lib/keys/state.svelte';
import { enlist, listed, unlist } from '$lib/notes/listed';
import { raiseMark } from '$lib/notes/mark';
import type { Ended, Note } from '$lib/notes/types';
import { forgetSaves, storeSave, storeTags, storeTitle } from '$lib/notes/unsynced';

import { base64 } from './base64';
import type { WireNote } from './client';
import { take } from './rows';

const flags = vi.hoisted(() => ({ chain: null as unknown }));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));

vi.mock('$lib/keys/sync', () => ({ chain: async () => flags.chain }));

const USER = 'u-ada';
const STAMP = '2026-11-01T00:00:00.000Z';

interface Signer {
	recipient: Recipient;
	key: CryptoKey;
}

const recipient = () => hex(crypto.getRandomValues(new Uint8Array(16)));

async function signer(kind: Recipient['kind'], id = recipient()): Promise<Signer> {
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
		'sign',
		'verify'
	]);
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
	const recipient = { id, kind, x25519: '', ecdsa: b64u(raw), label: null, passkey: null };
	return { recipient, key: pair.privateKey };
}

interface UserKey {
	id: string;
	key: CryptoKey;
}

async function userKey(): Promise<UserKey> {
	const key = await hkdfKey(crypto.getRandomValues(new Uint8Array(32)));
	return { id: await keyId(key), key };
}

class Chain {
	user = USER;
	setUp = true;
	reached = true;
	reads = 0;
	have = new Map<string, CryptoKey>();
	records = new Set<string>();
	versions: { version: { recipients: Recipient[] } }[] = [];
	onRead: () => void = () => {};

	get newest() {
		return this.versions.at(-1);
	}

	add(k: UserKey) {
		this.have.set(k.id, k.key);
		this.records.add(k.id);
	}

	list(...signers: Signer[]) {
		this.versions.push({ version: { recipients: signers.map((s) => s.recipient) } });
	}

	keyFor(id: string) {
		return this.have.get(id) ?? null;
	}

	recordOf(id: string) {
		return this.records.has(id) ? {} : undefined;
	}

	async read() {
		this.reads++;
		this.onRead();
	}
}

let n = 0;
let id = '';
let chain: Chain;
let key: UserKey;
let device: Signer;

const plain = (over: Partial<WireNote> = {}): WireNote => ({
	id,
	owner: USER,
	title: 'Server title',
	body: 'server body',
	tags: [],
	created_at: STAMP,
	updated_at: STAMP,
	seq: 9,
	...over
});

async function encrypted(head: object, by = key, over: Partial<WireNote> = {}): Promise<WireNote> {
	const what = { kind: 'head', note: id, through: 3 } as const;
	const sealed = await encrypt(await headKey(by.key), by.id, what, text(JSON.stringify(head)));
	return {
		...plain({ title: '', body: '', seq: 6, private: true }),
		encrypted: true,
		head: base64(sealed),
		head_seq: 4,
		...over
	};
}

async function proof(
	by: Signer,
	through: number,
	over: { note?: string; nonce?: string; signed?: string } = {}
): Promise<Ended> {
	const nonce = 'nonce-from-the-server';
	const signed = encodeEndSigned({
		user: USER,
		note: over.note ?? id,
		through,
		by: by.recipient.id
	});
	const sig = await sign(by.key, LABEL.end, parts(text(over.signed ?? nonce), signed));
	const bytes = encodeEndProof({ by: by.recipient.id, sig: b64u(sig) });
	return { through, nonce: over.nonce ?? nonce, proof: base64(bytes) };
}

/** What an earlier page of this device left in IndexedDB for the note. */
async function has(body: string | null, mark: number | null): Promise<void> {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	if (body !== null) ydoc.getText('content').insert(0, body);
	if (mark !== null) await raiseMark(idb, mark);
	await idb.destroy();
	ydoc.destroy();
}

const refused = (row: Note | undefined) => row?.refused;

beforeEach(async () => {
	id = `rows-${Date.now()}-${n++}`;
	chain = new Chain();
	flags.chain = chain;
	key = await userKey();
	chain.add(key);
	device = await signer('device');
	chain.list(device);
});

afterEach(() => {
	unlist(id);
	forgetSaves(id);
});

describe('an encrypted row', () => {
	it('reaches the store with the title, tags, text and images of its head', async () => {
		const images = { '0123456789abcdef0123456789abcdef': 'c2VhbGVk' };
		const head = { title: 'Tides', titled: true, tags: ['sea'], body: 'low tide', images };
		const { notes, unreadable } = await take([await encrypted(head)]);
		expect(unreadable).toEqual([]);
		expect(notes).toEqual([
			{
				id,
				owner: USER,
				created_at: STAMP,
				updated_at: STAMP,
				seq: 6,
				private: true,
				encrypted: true,
				head_seq: 4,
				title: 'Tides',
				titled: true,
				tags: ['sea'],
				body: 'low tide',
				images
			}
		]);
		expect(chain.reads).toBe(0);
	});

	it('has no images key when its head has none', async () => {
		const head = { title: 'Tides', titled: false, tags: [], body: '', images: {} };
		const { notes } = await take([await encrypted(head)]);
		expect(notes[0]).not.toHaveProperty('images');
		expect(notes[0]).toMatchObject({ title: 'Tides', titled: false });
	});

	it('is unreadable under a user key that the device does not have', async () => {
		const other = await userKey();
		chain.records.add(other.id);
		const head = { title: 'Tides', titled: true, tags: [], body: 'low tide' };
		const taken = await take([await encrypted(head, other), plain({ id: `${id}-plain` })]);
		expect(taken.unreadable).toEqual([id]);
		expect(taken.notes.map((row) => row.id)).toEqual([`${id}-plain`]);
		// The device has read a record with that key id, so a read brings nothing.
		expect(chain.reads).toBe(0);
	});

	it('decrypts after one read of the keys when no record with its key id was read', async () => {
		const other = await userKey();
		chain.onRead = () => chain.add(other);
		const head = { title: 'Tides', titled: true, tags: [], body: 'low tide' };
		const second = await encrypted(head, other, { id: `${id}-second` });
		// The second row's head is sealed for the first row's id.
		const taken = await take([await encrypted(head, other), second]);
		expect(chain.reads).toBe(1);
		expect(taken.notes.map((row) => row.title)).toEqual(['Tides']);
		expect(taken.unreadable).toEqual([`${id}-second`]);
	});

	it("is unreadable and logged when its head does not decrypt, and doesn't show a problem", async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const head = { title: 'Tides', titled: true, tags: [], body: 'low tide' };
		const row = await encrypted(head, key, { head_seq: 5 });
		expect((await take([row])).unreadable).toEqual([id]);
		expect(error).toHaveBeenCalledTimes(1);
		expect(keys.problem).toBeNull();
		expect(keys.needsSetup).toBe(false);
		error.mockRestore();
	});

	it('is unreadable when its head is not the JSON of a head', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await take([await encrypted({ title: 'Tides' })])).unreadable).toEqual([id]);
		error.mockRestore();
	});

	it('is unreadable on a device that never had a user key', async () => {
		const head = { title: 'Tides', titled: true, tags: [], body: 'low tide' };
		const row = await encrypted(head);
		chain.have.clear();
		chain.records.clear();
		chain.setUp = false;
		expect(await take([row])).toEqual({ notes: [], unreadable: [id] });
		flags.chain = null;
		expect(await take([row])).toEqual({ notes: [], unreadable: [id] });
	});

	it('is unreadable when another person owns it', async () => {
		const head = { title: 'Tides', titled: true, tags: [], body: 'low tide' };
		const row = await encrypted(head, key, { owner: 'u-bob' });
		expect(await take([row])).toEqual({ notes: [], unreadable: [id] });
	});
});

describe('a plaintext row for a listed id', () => {
	beforeEach(async () => {
		enlist(id);
		await has('text of this device', 5);
	});

	it('passes with a proof by this device at the mark, and the id leaves the list', async () => {
		const row = plain({ ended: await proof(device, 5) });
		expect(await take([row])).toEqual({ notes: [row], unreadable: [] });
		expect(listed(id)).toBe(false);
		// A row for an id that isn't listed isn't checked.
		expect(await take([plain()])).toEqual({ notes: [plain()], unreadable: [] });
	});

	it('is refused with no proof, and stays in the list', async () => {
		const { notes } = await take([plain()]);
		expect(notes).toEqual([{ ...plain(), encrypted: true, refused: 'proof' }]);
		expect(listed(id)).toBe(true);
	});

	it('is refused with a proof for another note', async () => {
		const ended = await proof(device, 5, { note: `${id}-other` });
		expect(refused((await take([plain({ ended })])).notes[0])).toBe('proof');
	});

	it('is refused with a proof over another nonce', async () => {
		const row = plain({ ended: await proof(device, 5, { signed: 'another-nonce' }) });
		expect(refused((await take([row])).notes[0])).toBe('proof');
		const swapped = plain({ ended: await proof(device, 5, { nonce: 'another-nonce' }) });
		expect(refused((await take([swapped])).notes[0])).toBe('proof');
	});

	it('is refused with a through below the mark', async () => {
		const row = plain({ ended: await proof(device, 4) });
		expect(refused((await take([row])).notes[0])).toBe('proof');
		expect(chain.reads).toBe(0);
	});

	it('is refused with a proof by a passkey’s key or the code’s key', async () => {
		const passkey = await signer('passkey');
		const code = await signer('code');
		chain.list(device, passkey, code);
		for (const by of [passkey, code]) {
			const row = plain({ ended: await proof(by, 5) });
			expect(refused((await take([row])).notes[0])).toBe('proof');
		}
		expect(chain.reads).toBe(0);
	});

	it('is refused with a proof by a device whose removal this device has verified', async () => {
		const removed = await signer('device');
		chain.versions = [];
		chain.list(device, removed);
		chain.list(device);
		const row = plain({ ended: await proof(removed, 5) });
		expect(refused((await take([row])).notes[0])).toBe('proof');
		// No read brings a removed device back.
		expect(chain.reads).toBe(0);
	});

	it('reads the keys for a signer in no version that it has verified', async () => {
		const added = await signer('device');
		chain.onRead = () => chain.list(device, added);
		const row = plain({ ended: await proof(added, 6) });
		expect(await take([row])).toEqual({ notes: [row], unreadable: [] });
		expect(chain.reads).toBe(1);
	});

	it('is refused for want of the keys when that read fails', async () => {
		const added = await signer('device');
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		chain.onRead = () => {
			throw new Error('offline');
		};
		const row = plain({ ended: await proof(added, 6) });
		expect(refused((await take([row])).notes[0])).toBe('keys');
		chain.onRead = () => void (chain.reached = false);
		expect(refused((await take([row])).notes[0])).toBe('keys');
		chain.reached = true;
		chain.onRead = () => chain.list(device, added);
		expect(refused((await take([row])).notes[0])).toBeUndefined();
		expect(listed(id)).toBe(false);
		error.mockRestore();
	});

	it('is unreadable on a device that is not set up', async () => {
		chain.setUp = false;
		expect(await take([plain()])).toEqual({ notes: [], unreadable: [id] });
		flags.chain = null;
		expect(await take([plain()])).toEqual({ notes: [], unreadable: [id] });
		expect(listed(id)).toBe(true);
	});

	it('counts the seq of a stored save, tag write or retitle for the mark', async () => {
		const save = { note: id, seq: null, base: '', updates: [], sent: null, body: 'x' };
		const at7 = plain({ ended: await proof(device, 7) });
		const at8 = plain({ ended: await proof(device, 8) });
		storeSave(`${id}-save`, { ...save, mark: 8 });
		expect(refused((await take([at7])).notes[0])).toBe('proof');
		storeSave(`${id}-save`, null);
		storeTags(id, { tags: ['a'], before: [], mark: 8 });
		expect(refused((await take([at7])).notes[0])).toBe('proof');
		storeTags(id, null);
		storeTitle(id, { title: 'T', mark: 8 });
		expect(refused((await take([at7])).notes[0])).toBe('proof');
		// A write for a refused row records no seq, and the number in IndexedDB counts.
		storeTitle(id, { title: 'T' });
		expect(refused((await take([at7])).notes[0])).toBeUndefined();
		enlist(id);
		storeTitle(id, { title: 'T', mark: 8 });
		expect(refused((await take([at8])).notes[0])).toBeUndefined();
	});
});

describe('a plaintext row for a listed id whose doc has no mark', () => {
	beforeEach(() => void enlist(id));

	it('passes no proof', async () => {
		await has('text of this device', null);
		const row = plain({ ended: await proof(device, 99) });
		expect(refused((await take([row])).notes[0])).toBe('proof');
	});

	it('passes when the device has nothing of the note, also at a second check', async () => {
		expect(await take([plain()])).toEqual({ notes: [plain()], unreadable: [] });
		expect(listed(id)).toBe(false);
		// The first check left a database with an empty doc.
		enlist(id);
		expect(await take([plain()])).toEqual({ notes: [plain()], unreadable: [] });
		expect(listed(id)).toBe(false);
	});

	it('does not pass when another tab stores a write between its look and its write of the list', async () => {
		const save = {
			note: id,
			seq: null,
			base: '',
			updates: [],
			sent: null,
			body: 'typed elsewhere'
		};
		const remove = Storage.prototype.removeItem;
		let stored = false;
		const spy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
			this: Storage,
			name: string
		) {
			remove.call(this, name);
			const unlisted = name.startsWith('ashtwin:encrypted') && name.endsWith(`/${id}`);
			if (!unlisted || stored) return;
			stored = true;
			storeSave(`${id}-save`, save);
		});
		try {
			expect(refused((await take([plain()])).notes[0])).toBe('proof');
		} finally {
			spy.mockRestore();
		}
		expect(stored).toBe(true);
		expect(listed(id)).toBe(true);
	});

	it('is checked for an id that storage refused to list', async () => {
		unlist(id);
		const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});
		expect(enlist(id)).toBe(false);
		refuse.mockRestore();
		await has('text of this device', null);
		expect(listed(id)).toBe(true);
		expect(refused((await take([plain()])).notes[0])).toBe('proof');
	});

	it('does not pass with nothing in IndexedDB and a stored save', async () => {
		const save = { note: id, seq: null, base: '', updates: [], sent: null, body: 'typed offline' };
		storeSave(`${id}-save`, save);
		expect(refused((await take([plain()])).notes[0])).toBe('proof');
		storeSave(`${id}-save`, { ...save, mark: 4 });
		const row = plain({ ended: await proof(device, 4) });
		expect(refused((await take([row])).notes[0])).toBeUndefined();
	});

	it('does not pass with an empty doc that has a mark', async () => {
		await has(null, 2);
		expect(refused((await take([plain()])).notes[0])).toBe('proof');
		const row = plain({ ended: await proof(device, 2) });
		expect(refused((await take([row])).notes[0])).toBeUndefined();
	});
});

describe('a plaintext row for a listed id with an image in the outbox', () => {
	beforeEach(async () => {
		await wipeImages();
		enlist(id);
	});

	it('does not pass with nothing else of the note, for a paste and for a line', async () => {
		const img = await image('rows-pasted');
		const line = await image('rows-line');
		await pasted(img.name, img.bytes, id, false);
		expect(refused((await take([plain()])).notes[0])).toBe('proof');
		expect(listed(id)).toBe(true);

		const item = (await readItem(img.name))!;
		await takeOut(img.name, id, seenOf(item));
		await lined([line.name], id);
		expect(refused((await take([plain()])).notes[0])).toBe('proof');
		expect(listed(id)).toBe(true);
	});

	it('passes once no item has the note', async () => {
		const img = await image('rows-taken-out');
		await pasted(img.name, img.bytes, id, false);
		await takeOut(img.name, id, seenOf((await readItem(img.name))!));

		expect(await take([plain()])).toEqual({ notes: [plain()], unreadable: [] });
		expect(listed(id)).toBe(false);
	});

	it('passes when an item only has another note', async () => {
		const img = await image('rows-another-note');
		await pasted(img.name, img.bytes, `${id}-another`, false);
		expect(await take([plain()])).toEqual({ notes: [plain()], unreadable: [] });
	});

	it('does not pass when the outbox cannot be read', async () => {
		await wipeImages();
		const real = IDBDatabase.prototype.transaction;
		const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
			this: IDBDatabase,
			...args: Parameters<IDBDatabase['transaction']>
		) {
			if (this.name === IMAGES_DB) throw new DOMException('broken', 'UnknownError');
			return real.apply(this, args);
		});
		try {
			expect(refused((await take([plain()])).notes[0])).toBe('proof');
		} finally {
			spy.mockRestore();
		}
		expect(listed(id)).toBe(true);
	});
});

describe('the image entries of an encrypted row', () => {
	it('are not decrypted by the read of a listing', async () => {
		const images = {
			'0123456789abcdef0123456789abcdef': 'c2VhbGVk',
			fedcba9876543210fedcba9876543210: 'bm90IGEgZmllbGQ='
		};
		const head = { title: 'Tides', titled: true, tags: [], body: '', images };
		const row = await encrypted(head);
		const decrypts = vi.spyOn(SubtleCrypto.prototype, 'decrypt');
		try {
			const { notes } = await take([row]);
			expect(notes[0]?.images).toEqual(images);
			// The head, and no entry.
			expect(decrypts).toHaveBeenCalledTimes(1);
		} finally {
			decrypts.mockRestore();
		}
	});
});
